import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { webcrypto } from 'node:crypto';
import { sqliteD1 } from './sqlite-d1-helper.mjs';
import { PREVIEW_SQL, applySql, approvalUseSql, receiptSql } from '../../../scripts/lib/stale-api-claim-release-core.mjs';
import { READ_RETRY_DELAY_MS, failureCode, parseArgs, run } from '../../../scripts/stale-api-claim-release.mjs';
import { admitAccountOperation, beginDeletionAdmission, assertDeletionOperationsFinished } from '../account-deletion-admission.js';
if (!globalThis.crypto) globalThis.crypto = webcrypto;

// Real SQLite with the real migrations: the trigger, CHECKs and guards are
// exercised exactly as D1 runs them.
const migration = name => readFileSync(new URL('../../../db/migrations/' + name, import.meta.url), 'utf8');
function setup(t) {
  const db = sqliteD1(); t.after(() => db.close());
  db.exec(migration('028_account_deletion_recovery.sql'));
  db.exec(migration('036_stale_api_claim_releases.sql'));
  return { db, env: { JOBHACKAI_DB: db } };
}
async function claim(db, id, auth, { kind = 'account', purpose = 'api', state = 'active', age = '-2 days' } = {}) {
  await db.prepare(`INSERT INTO account_operation_claims(id,auth_id,kind,purpose,state,created_at,updated_at)
    VALUES(?,?,?,?,?,datetime('now',?),datetime('now',?))`).bind(id, auth, kind, purpose, state, age, age).run();
}
async function voiceCall(db, auth, state) {
  await db.prepare(`INSERT INTO voice_provider_calls(id,auth_id,session_id,state,provider_call_id,provider_key_sha256)
    VALUES(?,?,?,?,?,?)`).bind('call-' + auth, auth, 'session-' + auth, state,
    state === 'creating' ? null : 'rtc_' + auth, 'a'.repeat(64)).run();
}
const stateOf = (db, id) => db.prepare('SELECT state FROM account_operation_claims WHERE id=?').bind(id).first('state');
const receipts = db => db.prepare('SELECT COUNT(*) AS n FROM account_operation_stale_releases').first('n');
const query = db => async (_env, sql) => (await db.prepare(sql).all()).results;
// A hand-written receipt for one claim, using its current values.
async function receiptFor(db, id, overrides = {}) {
  const c = await db.prepare('SELECT * FROM account_operation_claims WHERE id=?').bind(id).first();
  const row = { auth_id: c.auth_id, kind: c.kind, purpose: c.purpose, state_before: 'active',
    claim_created_at: c.created_at, updated_before: c.updated_at, min_age_hours: 24, ...overrides };
  return db.prepare(`INSERT INTO account_operation_stale_releases(id,operation_id,auth_id,kind,purpose,state_before,
    claim_created_at,updated_before,rule_version,min_age_hours,batch_ref,operator_ref)
    VALUES(?,?,?,?,?,?,?,?,'stale-api-v1',?,'manual','test')`).bind('receipt-' + id, id, row.auth_id, row.kind,
    row.purpose, row.state_before, row.claim_created_at, row.updated_before, row.min_age_hours).run();
}
async function fixtures(db) {
  await claim(db, 'old-alpha', 'alpha');                                   // releasable
  await claim(db, 'new-alpha', 'alpha', { age: '-1 hours' });              // too recent
  await claim(db, 'old-bravo', 'bravo'); await voiceCall(db, 'bravo', 'creating');  // open voice call
  await claim(db, 'old-charlie', 'charlie');
  await claim(db, 'bill-charlie', 'charlie', { kind: 'billing' });          // unfinished billing claim
  await claim(db, 'unc-delta', 'delta', { state: 'uncertain' });           // never in scope
  await claim(db, 'maint-echo', 'echo', { kind: 'maintenance', purpose: 'retention' });
  await claim(db, 'old-foxtrot', 'foxtrot');                               // releasable
  await claim(db, 'done-golf', 'golf', { state: 'finished' });
  await claim(db, 'old-hotel', 'hotel'); await voiceCall(db, 'hotel', 'closed');    // closed call: releasable
}

test('preview counts what is releasable and why the rest stays held, without writing', async t => {
  const { db } = setup(t); await fixtures(db);
  const [preview] = await query(db)(null, PREVIEW_SQL);
  assert.deepEqual(preview, { releasable_claims: 3, releasable_accounts: 3, held_too_recent: 1,
    held_open_voice_call: 1, held_unfinished_billing: 1, out_of_scope_unfinished: 3 });
  assert.equal(await receipts(db), 0);
  assert.equal(await stateOf(db, 'old-alpha'), 'active');
});
test('apply releases exactly the eligible claims, one receipt each, and is idempotent', async t => {
  const { db } = setup(t); await fixtures(db);
  await db.prepare(applySql({ batchRef: 'batch-1', operatorRef: 'test' })).run();
  for (const id of ['old-alpha', 'old-foxtrot', 'old-hotel']) assert.equal(await stateOf(db, id), 'finished', id);
  for (const [id, state] of [['new-alpha', 'active'], ['old-bravo', 'active'], ['old-charlie', 'active'],
    ['bill-charlie', 'active'], ['unc-delta', 'uncertain'], ['maint-echo', 'active']]) assert.equal(await stateOf(db, id), state, id);
  const [summary] = await query(db)(null, receiptSql('batch-1'));
  assert.equal(summary.released, 3); assert.equal(summary.accounts, 3);
  await db.prepare(applySql({ batchRef: 'batch-2', operatorRef: 'test' })).run();
  assert.equal(await receipts(db), 3);
  assert.equal((await query(db)(null, PREVIEW_SQL))[0].releasable_claims, 0);
});
test('the trigger refuses every ineligible claim and leaves no partial receipt', async t => {
  const { db } = setup(t); await fixtures(db);
  for (const id of ['new-alpha', 'old-bravo', 'old-charlie', 'unc-delta']) {
    await assert.rejects(receiptFor(db, id), /stale_release_conflict/, id);
  }
  await assert.rejects(receiptFor(db, 'maint-echo', { kind: 'account', purpose: 'api' }), /stale_release_conflict/);
  await assert.rejects(receiptFor(db, 'bill-charlie'), /CHECK constraint failed/);
  await assert.rejects(receiptFor(db, 'old-alpha', { min_age_hours: 1 }), /CHECK constraint failed/);
  assert.equal(await receipts(db), 0);
  assert.equal(await stateOf(db, 'new-alpha'), 'active'); assert.equal(await stateOf(db, 'unc-delta'), 'uncertain');
});
test('a claim that changed after the preview is never released by a stale receipt', async t => {
  const { db } = setup(t); await fixtures(db);
  const before = await db.prepare("SELECT updated_at FROM account_operation_claims WHERE id='old-alpha'").first('updated_at');
  await db.prepare("UPDATE account_operation_claims SET updated_at=datetime('now') WHERE id='old-alpha'").run();
  await assert.rejects(receiptFor(db, 'old-alpha', { updated_before: before }), /stale_release_conflict/);
  assert.equal(await receipts(db), 0); assert.equal(await stateOf(db, 'old-alpha'), 'active');
});
test('a released claim cannot be receipted twice', async t => {
  const { db } = setup(t); await fixtures(db);
  await receiptFor(db, 'old-alpha');
  assert.equal(await stateOf(db, 'old-alpha'), 'finished');
  await assert.rejects(db.prepare(`INSERT INTO account_operation_stale_releases(id,operation_id,auth_id,kind,purpose,
    state_before,claim_created_at,updated_before,rule_version,min_age_hours,batch_ref,operator_ref)
    SELECT 'second',id,auth_id,kind,purpose,'active',created_at,updated_at,'stale-api-v1',24,'b','t'
    FROM account_operation_claims WHERE id='old-alpha'`).run(), /UNIQUE constraint failed/);
  assert.equal(await receipts(db), 1);
});
test('a release unblocks deletion and exclusive maintenance for that account only', async t => {
  const { db, env } = setup(t); await fixtures(db);
  await beginDeletionAdmission(env, { origin: 'user_request', uid: 'foxtrot' });
  await assert.rejects(assertDeletionOperationsFinished(env, 'foxtrot'), /deletion_operations_pending/);
  await assert.rejects(admitAccountOperation(env, 'hotel', 'maintenance'), /account_operation_busy/);
  await db.prepare(applySql({ batchRef: 'batch-1', operatorRef: 'test' })).run();
  assert.ok(await assertDeletionOperationsFinished(env, 'foxtrot'));
  assert.equal((await admitAccountOperation(env, 'hotel', 'maintenance')).kind, 'maintenance');
  // alpha still has a recent active claim, so its maintenance stays blocked.
  await assert.rejects(admitAccountOperation(env, 'alpha', 'maintenance'), /account_operation_busy/);
});
// Records each statement the tool sends, then runs it on the real SQLite.
function recordingQuery(db) {
  const calls = [];
  return { calls, query: async (env, sql) => { calls.push({ env, sql }); return (await db.prepare(sql).all()).results; } };
}
const operatorRefs = async db => (await db.prepare(
  'SELECT DISTINCT operator_ref FROM account_operation_stale_releases ORDER BY operator_ref').all()).results.map(row => row.operator_ref);
const prodApply = (approval, { batch = 'prod-test-1', operator = 'test' } = {}) =>
  ['--env=prod', '--apply', `--batch=${batch}`, `--operator=${operator}`, ...(approval === undefined ? [] : [`--production-approval=${approval}`])];
const runbook = () => readFileSync(new URL('../../../../docs/account-operation-reconciliation.md', import.meta.url), 'utf8');
// A receipts check exactly as docs/account-operation-reconciliation.md gives
// it, with one run's batch filled in: the production check (operatorRef given,
// also filled in) or the check for any environment.
function documentedReceiptsCheck({ batch, operatorRef }) {
  const production = operatorRef !== undefined;
  const blocks = [...runbook().matchAll(/```sql\n([\s\S]*?)```/g)].map(match => match[1])
    .filter(sql => sql.includes('account_operation_stale_releases') && sql.includes('approval_not_recorded') === production);
  assert.equal(blocks.length, 1);
  const [batchPlaceholder, ...approval] = production ? ["'prod-YYYYMMDD-1'", "'NAME/approval:REFERENCE'"] : ["'qa-YYYYMMDD-1'"];
  for (const placeholder of [batchPlaceholder, ...approval]) assert.ok(blocks[0].includes(placeholder), placeholder);
  const sql = blocks[0].replace(batchPlaceholder, `'${batch}'`);
  return production ? sql.replace(approval[0], `'${operatorRef}'`) : sql;
}
// A command line of this tool exactly as the runbook prints it, as argv.
function documentedArgv(marker) {
  const lines = [...runbook().matchAll(/```sh\n([\s\S]*?)```/g)]
    .flatMap(match => match[1].replace(/\\\n\s*/g, ' ').split('\n'))
    .filter(line => line.startsWith('node app/scripts/stale-api-claim-release.mjs ') && line.includes(marker));
  assert.equal(lines.length, 1);
  return lines[0].trim().split(/\s+/).slice(2);
}
const aged = (db, id) => db.prepare(`UPDATE account_operation_claims SET created_at=datetime('now','-25 hours'),
  updated_at=datetime('now','-25 hours') WHERE id=?`).bind(id).run();

test('dev and QA preview and apply exactly as before, and refuse a production approval', async t => {
  for (const env of ['dev', 'qa']) {
    const { db } = setup(t); await fixtures(db);
    const preview = await run(parseArgs([`--env=${env}`]), { query: query(db) });
    assert.deepEqual(Object.keys(preview), ['environment', 'mode', 'before']);
    assert.equal(preview.mode, 'preview'); assert.equal(preview.before.releasable_claims, 3);
    assert.equal(await receipts(db), 0);
    const applied = await run(parseArgs([`--env=${env}`, '--apply', `--batch=${env}-test-1`, '--operator=test']), { query: query(db) });
    assert.deepEqual(Object.keys(applied), ['environment', 'mode', 'batch', 'before', 'receipts', 'after']);
    assert.equal(applied.environment, env); assert.equal(applied.batch, `${env}-test-1`);
    assert.equal(applied.receipts.released, 3); assert.equal(applied.after.releasable_claims, 0);
    // The receipts carry the operator reference unchanged.
    assert.deepEqual(await operatorRefs(db), ['test']);
    // A production approval never belongs to a dev or QA run.
    assert.throws(() => parseArgs([`--env=${env}`, '--apply', '--batch=b', '--operator=test', '--production-approval=issue-1']),
      /production_release_approval_unexpected/);
    assert.throws(() => parseArgs([`--env=${env}`, '--production-approval=issue-1']), /stale_release_apply_required/);
    await assert.rejects(run({ env, apply: true, batch: 'b', operator: 'test', productionApproval: 'issue-1' }, { query: query(db) }),
      /production_release_approval_unexpected/);
    assert.equal(await receipts(db), 3);
  }
  for (const argv of [[], ['--env=staging'], ['--env=qa', '--apply'], ['--env=qa', '--batch=x'], ['--env=qa', '--limit=5'],
    ['--env=qa', '--apply=yes'], ['--env=prod', '--production-approval='],
    ['--env=prod', '--apply', '--batch=b', '--operator=test', '--production-approval=a', '--production-approval=a']]) {
    assert.throws(() => parseArgs(argv), /stale_release_|reconciliation_environment_required/, argv.join(' '));
  }
  assert.throws(() => applySql({ batchRef: "x'; DROP TABLE users; --", operatorRef: 'test' }), /stale_release_reference_invalid/);
  assert.throws(() => applySql({ batchRef: 'b', operatorRef: 'test', limit: 501 }), /stale_release_limit_invalid/);
});
test('a production preview takes no approval reference and only reads', async t => {
  const { db } = setup(t); await fixtures(db);
  const { calls, query: recorded } = recordingQuery(db);
  const preview = await run(parseArgs(['--env=prod']), { query: recorded });
  assert.deepEqual(preview, { environment: 'prod', mode: 'preview', before: { releasable_claims: 3, releasable_accounts: 3,
    held_too_recent: 1, held_open_voice_call: 1, held_unfinished_billing: 1, out_of_scope_unfinished: 3 } });
  assert.deepEqual(calls, [{ env: 'prod', sql: PREVIEW_SQL }]);
  assert.equal(await receipts(db), 0); assert.equal(await stateOf(db, 'old-alpha'), 'active');
  // The approval belongs to an apply, like its batch and operator.
  assert.throws(() => parseArgs(['--env=prod', '--production-approval=issue-1']), /stale_release_apply_required/);
});
test('a production apply without a valid approval reference is refused before any read', async t => {
  const { db } = setup(t); await fixtures(db);
  const { calls, query: recorded } = recordingQuery(db);
  assert.throws(() => parseArgs(prodApply()), /^Error: production_release_approval_required$/);
  for (const productionApproval of [undefined, '', null]) {
    await assert.rejects(run({ env: 'prod', apply: true, batch: 'prod-1', operator: 'test', productionApproval }, { query: recorded }),
      /^Error: production_release_approval_required$/);
  }
  // Not a ledger or issue reference in the receipt reference format.
  for (const approval of ['issue 1', '#1', '-1', "x'; DROP TABLE users; --", 'a'.repeat(201)]) {
    assert.throws(() => parseArgs(prodApply(approval)), /^Error: production_release_approval_invalid$/, approval);
    await assert.rejects(run({ env: 'prod', apply: true, batch: 'prod-1', operator: 'test', productionApproval: approval }, { query: recorded }),
      /^Error: production_release_approval_invalid$/, approval);
  }
  // Valid alone, but too long to record together with the operator reference.
  assert.throws(() => parseArgs(prodApply('issue-1/' + 'a'.repeat(182))), /^Error: stale_release_reference_invalid$/);
  for (const operator of [undefined, 'two words']) {
    await assert.rejects(run({ env: 'prod', apply: true, batch: 'prod-1', operator, productionApproval: 'issue-1' }, { query: recorded }),
      /^Error: stale_release_reference_invalid$/, String(operator));
  }
  assert.deepEqual(calls, []);
  assert.equal(await receipts(db), 0); assert.equal(await stateOf(db, 'old-alpha'), 'active');
  // The command line prints these refusals by name, never as a generic failure.
  for (const code of ['production_release_approval_required', 'production_release_approval_invalid',
    'production_release_approval_unexpected', 'production_release_placeholder', 'production_release_approval_used',
    'stale_release_batch_used', 'stale_release_reference_invalid', 'reconciliation_database_request_failed']) {
    assert.equal(failureCode(Error(code)), code);
  }
  assert.equal(failureCode(Error('D1_ERROR: no such table')), 'stale_release_failed');
  assert.equal(failureCode(undefined), 'stale_release_failed');
});
test('a production apply with an approval releases through the injected query and records the approval on each receipt', async t => {
  const { db } = setup(t); await fixtures(db);
  const { calls, query: recorded } = recordingQuery(db);
  const applied = await run(parseArgs(prodApply('issue-1/comment-2')), { query: recorded });
  assert.deepEqual(Object.keys(applied), ['environment', 'mode', 'batch', 'approval', 'before', 'receipts', 'after']);
  assert.equal(applied.environment, 'prod'); assert.equal(applied.mode, 'apply');
  assert.equal(applied.batch, 'prod-test-1'); assert.equal(applied.approval, 'issue-1/comment-2');
  assert.equal(applied.before.releasable_claims, 3);
  assert.equal(applied.receipts.released, 3); assert.equal(applied.receipts.accounts, 3);
  assert.equal(applied.after.releasable_claims, 0);
  // Every statement went to production through the injected function: the
  // read of the batch's and the approval's receipts, the previews, one guarded
  // apply carrying the approval, and the receipt count.
  const operatorRef = 'test/approval:issue-1/comment-2';
  assert.deepEqual(calls.map(call => call.env), calls.map(() => 'prod'));
  assert.deepEqual(calls.map(call => call.sql), [approvalUseSql({ batchRef: 'prod-test-1', approval: 'issue-1/comment-2' }),
    PREVIEW_SQL, PREVIEW_SQL, applySql({ batchRef: 'prod-test-1', operatorRef }), PREVIEW_SQL, receiptSql('prod-test-1'), PREVIEW_SQL]);
  assert.deepEqual(await operatorRefs(db), [operatorRef]);
  for (const id of ['old-alpha', 'old-foxtrot', 'old-hotel']) assert.equal(await stateOf(db, id), 'finished', id);
  for (const id of ['new-alpha', 'old-bravo', 'old-charlie', 'bill-charlie']) assert.equal(await stateOf(db, id), 'active', id);
  // Counts and references only: no owner or claim identifier in the output.
  for (const identifier of ['alpha', 'foxtrot', 'hotel', 'old-']) assert.ok(!JSON.stringify(applied).includes(identifier), identifier);

  // The documented production receipts check passes for the run.
  const check = documentedReceiptsCheck({ batch: 'prod-test-1', operatorRef });
  assert.deepEqual((await query(db)(null, check))[0],
    { receipts: 3, not_finished: 0, under_24_hours: 0, owner_mismatch: 0, claim_removed: 0, removed_without_deletion: 0,
      approval_not_recorded: 0 });

  // Rerun after 24 hours: a claim too recent for the first run is released by
  // a new batch under the same approval, and nothing is released twice.
  await aged(db, 'new-alpha');
  const rerun = await run(parseArgs(prodApply('issue-1/comment-2', { batch: 'prod-test-2' })), { query: recorded });
  assert.equal(rerun.before.releasable_claims, 1); assert.equal(rerun.receipts.released, 1);
  assert.equal(rerun.after.releasable_claims, 0); assert.equal(await stateOf(db, 'new-alpha'), 'finished');
  assert.equal(await receipts(db), 4); assert.deepEqual(await operatorRefs(db), [operatorRef]);
  assert.deepEqual((await query(db)(null, documentedReceiptsCheck({ batch: 'prod-test-2', operatorRef })))[0],
    { receipts: 1, not_finished: 0, under_24_hours: 0, owner_mismatch: 0, claim_removed: 0, removed_without_deletion: 0,
      approval_not_recorded: 0 });

  // The same check notices a receipt in the batch that does not carry the approval.
  await db.prepare("UPDATE account_operation_stale_releases SET operator_ref='test' WHERE operation_id='old-alpha'").run();
  assert.equal((await query(db)(null, check))[0].approval_not_recorded, 1);
});
test('the runbook production command, pasted with its placeholders, is refused before any read', async t => {
  const { db } = setup(t); await fixtures(db);
  const { calls, query: recorded } = recordingQuery(db);
  const argv = documentedArgv('--production-approval=');
  assert.deepEqual(argv, ['--env=prod', '--apply', '--batch=prod-YYYYMMDD-1', '--operator=NAME', '--production-approval=REFERENCE']);
  assert.throws(() => parseArgs(argv), /^Error: production_release_placeholder$/);
  // Each placeholder is refused on its own, with every other value filled in.
  for (const [productionApproval, batch, operator] of [['REFERENCE', 'prod-1', 'test'], ['NNNN', 'prod-1', 'test'],
    ['issue-NNNN/comment-NNNN', 'prod-1', 'test'], ['issue-1/comment-NNNN', 'prod-1', 'test'],
    ['issue-1', 'prod-1', 'NAME'], ['issue-1', 'prod-YYYYMMDD-1', 'test']]) {
    const label = `${productionApproval} ${batch} ${operator}`;
    assert.throws(() => parseArgs(prodApply(productionApproval, { batch, operator })), /^Error: production_release_placeholder$/, label);
    await assert.rejects(run({ env: 'prod', apply: true, batch, operator, productionApproval }, { query: recorded }),
      /^Error: production_release_placeholder$/, label);
  }
  // An approval names a numbered issue or ledger entry; a word is not one.
  for (const approval of ['yes', 'ok', 'x', 'approved', 'issue', 'issue-', 'issue-0', 'issue-x', 'pr-1', 'issue-1/',
    'issue-1/a/b', 'issue-1/approval:issue-2', 'ledger-1:2']) {
    assert.throws(() => parseArgs(prodApply(approval)), /^Error: production_release_approval_invalid$/, approval);
    await assert.rejects(run({ env: 'prod', apply: true, batch: 'prod-1', operator: 'test', productionApproval: approval }, { query: recorded }),
      /^Error: production_release_approval_invalid$/, approval);
  }
  assert.deepEqual(calls, []);
  assert.equal(await receipts(db), 0); assert.equal(await stateOf(db, 'old-alpha'), 'active');
  for (const approval of ['issue-1', 'ledger-12', 'issue-1234/comment-5678']) {
    assert.equal(parseArgs(prodApply(approval, { batch: 'prod-20261210-1' })).productionApproval, approval);
  }
});
test('a production operator is one plain name, so each receipt records exactly one approval', async t => {
  const { db } = setup(t); await fixtures(db);
  const { calls, query: recorded } = recordingQuery(db);
  for (const operator of ['test/approval:issue-999', 'test/x', 'test:x']) {
    assert.throws(() => parseArgs(prodApply('issue-1', { operator })), /^Error: stale_release_reference_invalid$/, operator);
    await assert.rejects(run({ env: 'prod', apply: true, batch: 'prod-1', operator, productionApproval: 'issue-1' }, { query: recorded }),
      /^Error: stale_release_reference_invalid$/, operator);
  }
  assert.deepEqual(calls, []); assert.equal(await receipts(db), 0);
  // Dev and QA receipts carry no approval and keep any operator reference, as before.
  const applied = await run(parseArgs(['--env=qa', '--apply', '--batch=qa-test-1', '--operator=team/test']), { query: query(db) });
  assert.equal(applied.receipts.released, 3); assert.deepEqual(await operatorRefs(db), ['team/test']);
});
test('a malformed batch or operator is refused before any read, in every environment', async t => {
  const { db } = setup(t); await fixtures(db);
  const { calls, query: recorded } = recordingQuery(db);
  for (const [env, batch, operator, productionApproval] of [['prod', 'prod 1', 'test', 'issue-1'],
    ['prod', "x'; DROP TABLE users; --", 'test', 'issue-1'], ['qa', 'qa 1', 'test'], ['dev', 'dev-1', 'two words']]) {
    const argv = [`--env=${env}`, '--apply', `--batch=${batch}`, `--operator=${operator}`,
      ...(productionApproval ? [`--production-approval=${productionApproval}`] : [])];
    assert.throws(() => parseArgs(argv), /^Error: stale_release_reference_invalid$/, argv.join(' '));
    await assert.rejects(run({ env, apply: true, batch, operator, productionApproval }, { query: recorded }),
      /^Error: stale_release_reference_invalid$/, argv.join(' '));
  }
  assert.deepEqual(calls, []); assert.equal(await receipts(db), 0);
});
test('run refuses any target other than dev, QA and production before any read', async t => {
  const { db } = setup(t); await fixtures(db);
  const { calls, query: recorded } = recordingQuery(db);
  for (const args of [{ env: 'production', apply: true, batch: 'prod-1', operator: 'test' },
    { env: 'staging', apply: false }, { apply: false }]) {
    await assert.rejects(run(args, { query: recorded }), /^Error: reconciliation_environment_required$/, String(args.env));
  }
  assert.deepEqual(calls, []); assert.equal(await receipts(db), 0);
});
test('one production approval covers an apply and its rerun, each under a new batch', async t => {
  const { db } = setup(t); await fixtures(db);
  const { calls, query: recorded } = recordingQuery(db);
  const apply = (approval, batch) => run(parseArgs(prodApply(approval, { batch })), { query: recorded });
  const refused = async (approval, batch, code) => {
    calls.length = 0;
    await assert.rejects(apply(approval, batch), new RegExp(`^Error: ${code}$`), `${approval} ${batch}`);
    // One read of the receipts and nothing else: no preview and no write.
    assert.equal(calls.length, 1, `${approval} ${batch}`);
  };
  assert.equal((await apply('issue-1', 'prod-1')).receipts.released, 3);
  // A batch that already has receipts is never reused, under any approval.
  await aged(db, 'new-alpha');
  await refused('issue-1', 'prod-1', 'stale_release_batch_used');
  await refused('issue-2', 'prod-1', 'stale_release_batch_used');
  assert.equal(await stateOf(db, 'new-alpha'), 'active');
  // Other approvals count on their own, even one that shares a prefix with
  // issue-1 or ends with the same text.
  assert.equal((await apply('issue-11', 'prod-2')).receipts.released, 1);
  await claim(db, 'old-india', 'india');
  assert.equal((await apply('ledger-5/issue-1', 'prod-3')).receipts.released, 1);
  // So issue-1 still has its rerun, under a new batch.
  await claim(db, 'old-juliett', 'juliett');
  assert.equal((await apply('issue-1', 'prod-4')).receipts.released, 1);
  // Any further run needs a new approval, and the refusal writes nothing.
  await claim(db, 'old-kilo', 'kilo');
  await refused('issue-1', 'prod-5', 'production_release_approval_used');
  assert.equal(await stateOf(db, 'old-kilo'), 'active');
  assert.equal((await apply('issue-11', 'prod-5')).receipts.released, 1);
  assert.equal(await receipts(db), 7);
});
test('the documented receipts checks pass for a correct run after a released account completes deletion', async t => {
  for (const env of ['qa', 'prod']) {
    const { db } = setup(t); await fixtures(db);
    const batch = `${env}-test-1`;
    const operatorRef = env === 'prod' ? 'test/approval:issue-1' : undefined;
    await run(parseArgs(env === 'prod' ? prodApply('issue-1', { batch }) : [`--env=${env}`, '--apply', `--batch=${batch}`, '--operator=test']),
      { query: query(db) });
    const check = documentedReceiptsCheck({ batch, operatorRef });
    const clean = { receipts: 3, not_finished: 0, under_24_hours: 0, owner_mismatch: 0, claim_removed: 0, removed_without_deletion: 0,
      ...(operatorRef ? { approval_not_recorded: 0 } : {}) };
    assert.deepEqual((await query(db)(null, check))[0], clean, env);
    // Releasing foxtrot's claim lets its waiting deletion finish, which marks the
    // job complete and removes the finished claims, as finishDeletionRecovery does.
    await db.prepare(`INSERT INTO account_deletion_jobs(id,auth_id,phase,kv_keys_json,completed_at)
      VALUES('job-foxtrot','foxtrot','complete','[]',datetime('now'))`).run();
    await db.prepare("DELETE FROM account_operation_claims WHERE auth_id='foxtrot' AND state='finished'").run();
    assert.deepEqual((await query(db)(null, check))[0], { ...clean, claim_removed: 1 }, env);
    // A claim removed in any other way is reported.
    await db.prepare("DELETE FROM account_operation_claims WHERE id='old-hotel'").run();
    assert.deepEqual((await query(db)(null, check))[0], { ...clean, claim_removed: 2, removed_without_deletion: 1 }, env);
  }
});

// D1 has failed a read right after an apply write, then answered the same read
// normally. failAt picks which statements fail, by kind and index, and throws
// the single code d1Query reduces every failure to.
function flakyQuery(db, failAt) {
  const calls = [], waits = [];
  const kind = sql => sql === PREVIEW_SQL ? 'preview' : sql.includes('INSERT INTO') ? 'apply' : 'other';
  const query = async (env, sql) => {
    const call = { env, kind: kind(sql), sql };
    calls.push(call);
    const failed = failAt(call, calls.filter(c => c.kind === call.kind).length - 1, calls);
    if (failed === 'before') throw Error('reconciliation_database_request_failed');
    const rows = (await db.prepare(sql).all()).results;
    if (failed === 'after') throw Error('reconciliation_database_request_failed');
    return rows;
  };
  return { calls, waits, query, wait: async ms => { waits.push(ms); }, kinds: () => calls.map(c => c.kind) };
}
const afterApply = calls => calls.length > 1 && calls.at(-2).kind === 'apply';

test('a preview read that fails once right after an apply is retried after the injected delay and the run completes', async t => {
  for (const env of ['qa', 'prod']) {
    const { db } = setup(t); await fixtures(db);
    const flaky = flakyQuery(db, (call, _n, calls) => call.kind === 'preview' && afterApply(calls) ? 'before' : null);
    const argv = env === 'prod' ? prodApply('issue-1') : [`--env=${env}`, '--apply', '--batch=qa-test-1', '--operator=test'];
    const applied = await run(parseArgs(argv), { query: flaky.query, wait: flaky.wait });
    assert.equal(applied.receipts.released, 3, env); assert.equal(applied.after.releasable_claims, 0, env);
    assert.deepEqual(flaky.waits, [READ_RETRY_DELAY_MS], env);
    assert.equal(READ_RETRY_DELAY_MS, 10000);
    // The output names the retry, so the run stays auditable.
    assert.equal(applied.read_retries, 1, env);
    // One write, then the failed read and its single retry.
    assert.deepEqual(flaky.kinds(), [...(env === 'prod' ? ['other'] : []),
      'preview', 'preview', 'apply', 'preview', 'preview', 'other', 'preview'], env);
    assert.equal(await receipts(db), 3);
  }
  // Every read retries the same way: the receipts read and a dev preview.
  const { db } = setup(t); await fixtures(db);
  const flaky = flakyQuery(db, (call, n) => (call.kind === 'other' || call.kind === 'preview') && n === 0 ? 'before' : null);
  const applied = await run(parseArgs(['--env=dev', '--apply', '--batch=dev-test-1', '--operator=test']), { query: flaky.query, wait: flaky.wait });
  assert.equal(applied.receipts.released, 3); assert.deepEqual(flaky.waits, [10000, 10000]);
  assert.equal(applied.read_retries, 2);
});
test('a read that fails twice aborts the run with the existing error and nothing runs after it', async t => {
  const { db } = setup(t); await fixtures(db);
  const flaky = flakyQuery(db, (call, n) => call.kind === 'preview' && n >= 2 ? 'before' : null);
  await assert.rejects(run(parseArgs(['--env=qa', '--apply', '--batch=qa-test-1', '--operator=test']), { query: flaky.query, wait: flaky.wait }),
    error => { assert.equal(error.message, 'reconciliation_database_request_failed'); assert.equal(failureCode(error), error.message); return true; });
  assert.deepEqual(flaky.waits, [READ_RETRY_DELAY_MS]);
  assert.deepEqual(flaky.kinds(), ['preview', 'preview', 'apply', 'preview', 'preview']);
  // The write before the failed read stands; it is not repeated.
  assert.equal(await receipts(db), 3);
  // A preview run fails the same way after one retry.
  const preview = flakyQuery(db, () => 'before');
  await assert.rejects(run(parseArgs(['--env=prod']), { query: preview.query, wait: preview.wait }), /^Error: reconciliation_database_request_failed$/);
  assert.deepEqual(preview.kinds(), ['preview', 'preview']); assert.deepEqual(preview.waits, [READ_RETRY_DELAY_MS]);
});
test('a failed apply write is never retried, whether or not it reached the database', async t => {
  for (const when of ['before', 'after']) {
    const { db } = setup(t); await fixtures(db);
    const flaky = flakyQuery(db, call => call.kind === 'apply' ? when : null);
    await assert.rejects(run(parseArgs(['--env=qa', '--apply', '--batch=qa-test-1', '--operator=test']), { query: flaky.query, wait: flaky.wait }),
      /^Error: reconciliation_database_request_failed$/, when);
    assert.deepEqual(flaky.kinds(), ['preview', 'preview', 'apply'], when);
    assert.deepEqual(flaky.waits, [], when);
    assert.equal(await receipts(db), when === 'after' ? 3 : 0, when);
  }
});

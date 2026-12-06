import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { webcrypto } from 'node:crypto';
import { sqliteD1 } from './sqlite-d1-helper.mjs';
import { PREVIEW_SQL, applySql, receiptSql } from '../../../scripts/lib/stale-api-claim-release-core.mjs';
import { parseArgs, run } from '../../../scripts/stale-api-claim-release.mjs';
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
test('the operator tool previews read only, applies in QA and holds production', async t => {
  const { db } = setup(t); await fixtures(db);
  const preview = await run(parseArgs(['--env=qa']), { query: query(db) });
  assert.equal(preview.mode, 'preview'); assert.equal(preview.before.releasable_claims, 3);
  assert.equal(await receipts(db), 0);
  const applied = await run(parseArgs(['--env=qa', '--apply', '--batch=qa-test-1', '--operator=test']), { query: query(db) });
  assert.equal(applied.receipts.released, 3); assert.equal(applied.after.releasable_claims, 0);
  assert.throws(() => parseArgs(['--env=prod', '--apply', '--batch=prod-1', '--operator=test']), /production_release_held/);
  await assert.rejects(run({ env: 'prod', apply: true, batch: 'prod-1', operator: 'test' }, { query: query(db) }), /production_release_held/);
  assert.equal((await run(parseArgs(['--env=prod']), { query: query(db) })).mode, 'preview');
  for (const argv of [[], ['--env=staging'], ['--env=qa', '--apply'], ['--env=qa', '--batch=x'], ['--env=qa', '--limit=5']]) {
    assert.throws(() => parseArgs(argv), /stale_release_|reconciliation_environment_required/, argv.join(' '));
  }
  assert.throws(() => applySql({ batchRef: "x'; DROP TABLE users; --", operatorRef: 'test' }), /stale_release_reference_invalid/);
  assert.throws(() => applySql({ batchRef: 'b', operatorRef: 'test', limit: 501 }), /stale_release_limit_invalid/);
});

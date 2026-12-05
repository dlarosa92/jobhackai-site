// Identity reconciliation by Firebase UID: the dry run only reads, reports
// registration, app records, app requests and interviews separately, and an
// apply fills only reviewed blank emails. It never creates a record or writes
// activity, terms, credits or interviews. Real SQLite; no live services.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, rmSync, statSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sqliteD1 } from './sqlite-d1-helper.mjs';
import { emailFillSql, normalizeFirebaseUsers } from '../../../scripts/lib/identity-reconcile-core.mjs';
import { parseArgs, run } from '../../../scripts/identity-reconcile.mjs';

const now = Date.parse('2026-12-05T12:00:00Z');
const ms = iso => String(Date.parse(iso)); // export files give epoch milliseconds as strings
const dbFile = name => readFileSync(new URL('../../../db/' + name, import.meta.url), 'utf8');

const firebaseExport = {
  users: [
    { localId: 'matched-uid', email: 'matched@example.test', emailVerified: true, createdAt: ms('2026-10-01T10:00:00Z'), lastSignedInAt: ms('2026-10-02T10:00:00Z'),
      passwordHash: 'SECRET-HASH', salt: 'SECRET-SALT', providerUserInfo: [{ providerId: 'password' }] },
    { localId: 'blank-uid', email: 'Specialist@Example.test', emailVerified: true, createdAt: ms('2026-11-11T14:59:40Z'),
      providerUserInfo: [{ providerId: 'google.com' }] },
    { localId: 'empty-uid', email: "o'brien@example.test", createdAt: ms('2026-11-29T07:59:33Z'), providerUserInfo: [{ providerId: 'password' }] },
    { localId: 'protected-uid', email: 'protected@example.test', createdAt: ms('2026-02-01T00:00:00Z') },
    { localId: 'admitted-uid', email: 'admitted@example.test', createdAt: ms('2026-02-01T00:00:00Z') },
    { localId: 'differs-uid', email: 'new@example.test', createdAt: ms('2026-02-01T00:00:00Z') },
    { localId: 'phone-uid', phoneNumber: '+15555550100', createdAt: ms('2026-02-01T00:00:00Z'), providerUserInfo: [{ providerId: 'phone' }] },
    { localId: 'firebase-only-uid', email: 'registrant@example.test', emailVerified: true, createdAt: ms('2026-11-20T09:39:14Z'),
      lastSignedInAt: ms('2026-11-20T09:39:14Z'), providerUserInfo: [{ providerId: 'google.com' }] }
  ]
};

function setup(t) {
  const db = sqliteD1(); t.after(() => db.close());
  db.exec(dbFile('schema.sql'));
  db.exec(dbFile('migrations/019_add_terms_acceptance.sql'));
  db.exec(dbFile('migrations/028_account_deletion_recovery.sql'));
  db.exec(`
    INSERT INTO users (id, auth_id, email, created_at, updated_at, last_login_at, last_activity_at, terms_accepted_at, terms_version, voice_sessions_remaining) VALUES
      (1, 'matched-uid', 'matched@example.test', '2026-10-01 10:00:00', '2026-10-01 10:00:00', '2026-10-02 10:00:00', NULL, '2026-10-01 10:00:00', '1.0', 0),
      (2, 'blank-uid', NULL, '2026-11-11 15:00:00', '2026-11-11 15:00:00', NULL, '2026-11-12 09:00:00', '2026-11-11 15:00:00', '1.0', 60),
      (3, 'empty-uid', '', '2026-11-29 08:00:00', '2026-11-29 08:00:00', NULL, NULL, NULL, NULL, 0),
      (4, 'protected-uid', NULL, '2026-02-01 00:00:00', '2026-02-01 00:00:00', NULL, NULL, NULL, NULL, 0),
      (5, 'admitted-uid', '  ', '2026-02-01 00:00:00', '2026-02-01 00:00:00', NULL, NULL, NULL, NULL, 0),
      (6, 'orphan-uid', NULL, '2026-02-02 00:00:00', '2026-02-02 00:00:00', NULL, NULL, NULL, NULL, 0),
      (7, 'differs-uid', 'old@example.test', '2026-02-03 00:00:00', '2026-02-03 00:00:00', NULL, NULL, NULL, NULL, 0),
      (8, 'phone-uid', NULL, '2026-02-04 00:00:00', '2026-02-04 00:00:00', NULL, NULL, NULL, NULL, 0);
    INSERT INTO deleted_auth_ids (auth_id) VALUES ('protected-uid');
    INSERT INTO account_deletion_admissions (id, auth_id, origin) VALUES ('job-1', 'admitted-uid', 'user_request');
    INSERT INTO account_operation_claims (id, auth_id, kind, purpose, state, created_at) VALUES
      ('c1', 'blank-uid', 'account', 'api', 'finished', '2026-11-11 14:59:51'),
      ('c2', 'blank-uid', 'account', 'api', 'finished', '2026-11-12 09:00:00'),
      ('c3', 'blank-uid', 'billing', 'webhook', 'finished', '2026-11-13 09:00:00'),
      ('c4', 'firebase-only-uid', 'account', 'api', 'finished', '2026-11-20 09:39:15'),
      ('c5', 'firebase-only-uid', 'account', 'api', 'finished', '2026-11-20 09:39:15');
    INSERT INTO voice_sessions (id, user_id, status, created_at) VALUES
      ('v1', 2, 'completed', '2026-11-13 10:00:00'), ('v2', 2, 'abandoned', '2026-11-14 10:00:00');
    INSERT INTO mock_interview_sessions (user_id, role, seniority, interview_style, overall_score, relevance_score, structure_score,
      clarity_score, insight_score, grammar_score, situation_pct, action_pct, outcome_pct, qa_pairs_json, feedback_json, created_at)
      VALUES (1, 'Engineer', 'Mid', 'mixed', 80, 25, 20, 15, 12, 8, 5, 10, 85, '[]', '{}', '2026-10-05 10:00:00');`);
  const dir = mkdtempSync(join(tmpdir(), 'identity-reconcile-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const exportPath = join(dir, 'firebase-users.json');
  writeFileSync(exportPath, JSON.stringify(firebaseExport));
  const sent = [];
  const query = async (environment, sql) => {
    assert.equal(environment, 'qa');
    sent.push(sql);
    return (await db.prepare(sql).all()).results;
  };
  const snapshot = async () => (await db.prepare(`SELECT * FROM users ORDER BY id`).all()).results;
  return { db, dir, exportPath, sent, query, snapshot, path: name => join(dir, name), args: report => ({ env: 'qa', firebaseExport: exportPath, report: join(dir, report) }) };
}

const readJson = path => JSON.parse(readFileSync(path, 'utf8'));
const byUid = report => Object.fromEntries(report.accounts.map(entry => [entry.uid, entry]));

test('the dry run reads only, separates each source and lists only safe email fills', async t => {
  const f = setup(t);
  const before = await f.snapshot();
  const result = await run(f.args('dry-run.json'), { query: f.query, now: () => now });
  assert.equal(result.mode, 'dry_run');
  assert.deepEqual(await f.snapshot(), before, 'the dry run changes nothing');
  assert.ok(f.sent.every(sql => /^\s*(SELECT|PRAGMA)\b/i.test(sql)), 'only SELECT and PRAGMA statements are sent');
  assert.equal(statSync(result.report).mode & 0o777, 0o600);
  const text = readFileSync(result.report, 'utf8');
  assert.ok(!text.includes('SECRET-HASH') && !text.includes('SECRET-SALT'), 'password hashes never leave the export');

  const report = readJson(result.report);
  const accounts = byUid(report);
  assert.deepEqual(report.candidates, [
    { uid: 'blank-uid', appRecordId: 2, email: 'Specialist@Example.test' },
    { uid: 'empty-uid', appRecordId: 3, email: "o'brien@example.test" }
  ]);
  assert.deepEqual(accounts['firebase-only-uid'].flags, ['firebase_only']);
  assert.equal(accounts['firebase-only-uid'].action, 'none', 'a Firebase only account is reported, never created');
  assert.deepEqual(accounts['firebase-only-uid'].appRequests, { count: 2, firstRecordedAt: '2026-11-20 09:39:15', lastRecordedAt: '2026-11-20 09:39:15' });
  assert.equal(accounts['firebase-only-uid'].registration.registeredAt, '2026-11-20T09:39:14.000Z');
  assert.equal(accounts['protected-uid'].action, 'owner_review');
  assert.deepEqual(accounts['protected-uid'].deletionProtection, ['tombstone']);
  assert.deepEqual(accounts['admitted-uid'].deletionProtection, ['deletion_requested']);
  assert.equal(accounts['orphan-uid'].action, 'owner_review');
  assert.ok(accounts['orphan-uid'].flags.includes('app_record_only'));
  assert.equal(accounts['differs-uid'].action, 'owner_review');
  assert.ok(accounts['differs-uid'].flags.includes('email_differs'));
  assert.deepEqual(accounts['phone-uid'].flags, ['blank_email', 'no_firebase_email', 'terms_missing']);
  assert.equal(accounts['phone-uid'].action, 'none');
  assert.deepEqual(accounts['blank-uid'].appRequests.count, 2, 'webhook claims are not app requests');
  assert.deepEqual(accounts['blank-uid'].interviews, { voiceSessions: 2, mockInterviews: 0, firstAt: '2026-11-13 10:00:00', lastAt: '2026-11-14 10:00:00' });
  assert.equal(accounts['matched-uid'].interviews.mockInterviews, 1);
  assert.equal(accounts['matched-uid'].action, 'none');

  assert.deepEqual(report.summary.registration, { firebaseAccounts: 8, withEmail: 7, emailVerified: 3, disabled: 0 });
  assert.deepEqual(report.summary.signIn, { signedInAtLeastOnce: 2 });
  assert.deepEqual(report.summary.appRecords, { total: 8, withEmail: 2, blankEmail: 6, termsRecorded: 2, termsMissing: 6 });
  assert.deepEqual(report.summary.appRequests, { accountsWithRecordedRequests: 2 });
  assert.deepEqual(report.summary.interviews, { accountsWithVoiceSessions: 1, accountsWithMockInterviews: 1 });
  assert.deepEqual(report.summary.reconciliation, { matched: 7, firebaseOnly: 1, appRecordOnly: 1, fillableBlankEmails: 2,
    blankEmailWithoutFirebaseEmail: 1, blankEmailDeletionProtected: 2, emailDiffers: 1 });
  assert.deepEqual(result.summary, report.summary, 'the console summary carries counts only');
});

test('a reviewed apply fills only blank emails and writes nothing else', async t => {
  const f = setup(t);
  const review = (await run(f.args('dry-run.json'), { query: f.query, now: () => now })).report;
  const before = await f.snapshot();
  const plan = await run({ ...f.args('plan.json'), review }, { query: f.query, now: () => now });
  assert.deepEqual(plan, { mode: 'plan', apply: 2, skipped: 0, report: f.path('plan.json') });
  assert.deepEqual(await f.snapshot(), before, 'a plan writes nothing');

  f.sent.length = 0;
  const applied = await run({ ...f.args('applied.json'), review, apply: true }, { query: f.query, now: () => now });
  assert.deepEqual(applied, { mode: 'applied', filled: 2, apply: 2, skipped: 0, report: f.path('applied.json') });
  assert.equal(f.sent.filter(sql => !/^\s*(SELECT|PRAGMA)\b/i.test(sql)).length, 1, 'one guarded UPDATE');
  const after = await f.snapshot();
  assert.equal(after.length, before.length, 'no record is created or deleted');
  for (const [index, row] of after.entries()) {
    const original = before[index];
    const filled = { 2: 'Specialist@Example.test', 3: "o'brien@example.test" }[row.id];
    assert.equal(row.email, filled ?? original.email);
    for (const column of Object.keys(row).filter(key => !['email', 'updated_at'].includes(key))) {
      assert.deepEqual(row[column], original[column], `${column} is unchanged`);
    }
    if (!filled) assert.equal(row.updated_at, original.updated_at);
  }
  assert.deepEqual(readJson(f.path('applied.json')).results, [
    { uid: 'blank-uid', result: 'filled' }, { uid: 'empty-uid', result: 'filled' }
  ]);
});

test('a review can only narrow an apply, and drift since the review is skipped', async t => {
  const f = setup(t);
  const reviewPath = (await run(f.args('dry-run.json'), { query: f.query, now: () => now })).report;
  const review = readJson(reviewPath);
  // Widening attempts: a Firebase only account, a protected record, a record
  // with an email, and a changed email for a real candidate.
  review.candidates.push({ uid: 'firebase-only-uid', appRecordId: 9, email: 'registrant@example.test' },
    { uid: 'protected-uid', appRecordId: 4, email: 'protected@example.test' },
    { uid: 'differs-uid', appRecordId: 7, email: 'new@example.test' });
  review.candidates[1].email = 'attacker@example.test';
  writeFileSync(f.path('edited.json'), JSON.stringify(review));
  // The app fills one record itself after the review.
  await f.db.prepare("UPDATE users SET email = 'Specialist@Example.test' WHERE auth_id = 'blank-uid'").run();
  const before = await f.snapshot();
  const applied = await run({ ...f.args('applied.json'), review: f.path('edited.json'), apply: true }, { query: f.query, now: () => now });
  assert.equal(applied.filled, 0);
  assert.equal(applied.skipped, 5);
  assert.deepEqual(await f.snapshot(), before, 'nothing outside the live candidate set is written');
  assert.equal(await f.db.prepare("SELECT COUNT(*) AS n FROM users WHERE auth_id = 'firebase-only-uid'").first('n'), 0);
});

test('the write itself refuses records protected or filled after the plan was made', async t => {
  const f = setup(t);
  const sql = emailFillSql([{ uid: 'blank-uid', email: 'Specialist@Example.test' }, { uid: 'empty-uid', email: 'empty@example.test' }]);
  await f.db.prepare("INSERT INTO account_deletion_admissions (id, auth_id, origin) VALUES ('job-2', 'blank-uid', 'user_request')").run();
  await f.db.prepare("UPDATE users SET email = 'self@example.test' WHERE auth_id = 'empty-uid'").run();
  assert.deepEqual((await f.db.prepare(sql).all()).results, []);
  assert.equal(await f.db.prepare("SELECT email FROM users WHERE auth_id = 'blank-uid'").first('email'), null);
  assert.equal(await f.db.prepare("SELECT email FROM users WHERE auth_id = 'empty-uid'").first('email'), 'self@example.test');
});

test('a review from another export or environment is refused before any write', async t => {
  const f = setup(t);
  const review = (await run(f.args('dry-run.json'), { query: f.query, now: () => now })).report;
  const before = await f.snapshot();
  writeFileSync(f.exportPath, JSON.stringify({ users: firebaseExport.users.slice(0, 3) }));
  await assert.rejects(run({ ...f.args('changed.json'), review, apply: true }, { query: f.query, now: () => now }), /reconciliation_export_changed/);
  writeFileSync(f.exportPath, JSON.stringify(firebaseExport));
  const other = readJson(review); other.environment = 'dev';
  writeFileSync(f.path('other.json'), JSON.stringify(other));
  await assert.rejects(run({ ...f.args('other-env.json'), review: f.path('other.json'), apply: true }, { query: f.query, now: () => now }), /reconciliation_target_mismatch/);
  assert.deepEqual(await f.snapshot(), before);
  assert.equal(existsSync(f.path('changed.json')), false, 'an unused report reservation is released');
});

test('reports never overwrite a file, and invalid exports are refused', async t => {
  const f = setup(t);
  writeFileSync(f.path('taken.json'), 'earlier evidence');
  await assert.rejects(run(f.args('taken.json'), { query: () => assert.fail('must not query') }), /EEXIST/);
  assert.equal(readFileSync(f.path('taken.json'), 'utf8'), 'earlier evidence');
  for (const bad of ['not json', '{"users":{}}', JSON.stringify({ users: [{ localId: 'a' }, { localId: 'a' }] }),
    JSON.stringify({ users: [{ localId: 'a', email: 'x\u0000@example.test' }] }), JSON.stringify({ users: [{ localId: '' }] })]) {
    writeFileSync(f.exportPath, bad);
    await assert.rejects(run(f.args('bad.json'), { query: f.query }), /reconciliation_firebase_export_invalid/);
    assert.equal(existsSync(f.path('bad.json')), false);
  }
});

test('Admin SDK user records are accepted as well as CLI exports', () => {
  const accounts = normalizeFirebaseUsers([{ uid: 'sdk-uid', email: 'Person@Example.test', emailVerified: false,
    metadata: { creationTime: 'Fri, 20 Nov 2026 09:39:15 GMT', lastSignInTime: null }, providerData: [{ providerId: 'google.com' }] }]);
  assert.deepEqual(accounts.get('sdk-uid'), { uid: 'sdk-uid', email: 'Person@Example.test', emailVerified: false, disabled: false,
    providers: ['google.com'], registeredAt: '2026-11-20T09:39:15.000Z', lastSignInAt: null });
});

test('arguments name the target, export and report explicitly, and apply needs a review', () => {
  const base = ['--env=qa', '--firebase-export=users.json', '--report=out.json'];
  assert.deepEqual(parseArgs(base), { apply: false, env: 'qa', firebaseExport: 'users.json', report: 'out.json' });
  assert.equal(parseArgs([...base, '--review=r.json', '--apply']).apply, true);
  for (const args of [base.slice(1), [base[0], base[2]], base.slice(0, 2), [...base, '--apply'], [...base, '--apply', '--apply', '--review=r'],
    ['--env=staging', ...base.slice(1)], [...base, '--env=dev'], [...base, '--unknown=1'], [...base, '--review']]) {
    assert.throws(() => parseArgs(args), /reconciliation_/);
  }
});

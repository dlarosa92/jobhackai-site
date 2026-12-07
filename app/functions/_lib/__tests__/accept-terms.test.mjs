// /api/accept-terms records the acceptance with one UPDATE ... RETURNING on the
// record the API middleware created. Real SQLite with the production schema;
// only Firebase token verification is stubbed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { sqliteD1 } from './sqlite-d1-helper.mjs';
import { ensureUserIdentity } from '../db.js';
import { beginDeletionAdmission } from '../account-deletion-admission.js';

const dbFile = name => readFileSync(new URL('../../../db/' + name, import.meta.url), 'utf8');
const VERSIONS = { termsVersion: '1.0', privacyVersion: '2025-12-16' };
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

function setup(t, { terms = true } = {}) {
  const db = sqliteD1(); t.after(() => db.close());
  db.exec(dbFile('schema.sql'));
  if (terms) db.exec(dbFile('migrations/019_add_terms_acceptance.sql'));
  db.exec(dbFile('migrations/028_account_deletion_recovery.sql'));
  // Every statement the handler prepares, in order.
  const statements = [];
  const recorded = { prepare: sql => { statements.push(sql); return db.prepare(sql); } };
  return {
    db, statements, env: { JOBHACKAI_DB: recorded, FIREBASE_PROJECT_ID: 'fixture' },
    user: uid => db.prepare('SELECT * FROM users WHERE auth_id = ?').bind(uid).first(),
    count: () => db.prepare('SELECT COUNT(*) AS n FROM users').first('n')
  };
}

// The real module with only token verification stubbed: the identity for a
// bearer token comes from globalThis.__acceptTermsTokens.
async function loadEndpoint(relativePath) {
  const url = new URL(relativePath, import.meta.url);
  const stub = 'export const getBearer=r=>(r.headers.get("Authorization")||"").replace(/^Bearer /,"")||null;' +
    'export const verifyFirebaseIdToken=async t=>{const f=globalThis.__acceptTermsTokens?.[t];if(!f)throw Error("invalid token");return f;};';
  const source = readFileSync(url, 'utf8').replace(/from '([^']+)'/g, (_, path) => path.endsWith('/firebase-auth.js')
    ? `from 'data:text/javascript,${encodeURIComponent(stub).replace(/'/g, '%27')}'`
    : `from '${new URL(path, url).href}'`);
  return (await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'))).onRequest;
}
const acceptTerms = () => loadEndpoint('../../api/accept-terms.js');

function termsRequest({ token = 'valid', body = VERSIONS } = {}) {
  return new Request('https://qa.jobhackai.io/api/accept-terms', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    body: JSON.stringify(body)
  });
}

function signIn(uid, email = uid + '@example.test') {
  globalThis.__acceptTermsTokens = { valid: { uid, payload: { email } } };
}

test('one UPDATE records the acceptance at the server receive time with every column it wrote before', async t => {
  const f = setup(t); const accept = await acceptTerms();
  await ensureUserIdentity(f.env, 'owner', 'old@example.test');
  f.db.exec("UPDATE users SET deletion_warning_sent_at = '2026-01-01 00:00:00', updated_at = '2000-01-01 00:00:00' WHERE auth_id = 'owner'");
  signIn('owner', 'new@example.test');
  f.statements.length = 0;
  const before = new Date().toISOString();
  const response = await accept({ request: termsRequest(), env: f.env });
  const after = new Date().toISOString();
  assert.equal(response.status, 200);
  const { ok, acceptedAt } = await response.json();
  assert.equal(ok, true);
  assert.equal(f.statements.length, 1, 'one statement');
  assert.match(f.statements[0], /^UPDATE users\b[\s\S]*\bWHERE auth_id = \?[\s\S]*RETURNING terms_accepted_at$/);
  const row = await f.user('owner');
  assert.ok(acceptedAt >= before && acceptedAt <= after, 'the time this server received it');
  assert.equal(row.terms_accepted_at, acceptedAt);
  assert.equal(row.privacy_accepted_at, acceptedAt);
  assert.equal(row.terms_version, '1.0');
  assert.equal(row.privacy_version, '2025-12-16');
  assert.equal(row.email, 'new@example.test', 'the token email, as before');
  assert.notEqual(row.last_login_at, null, 'a verified request is activity, as before');
  assert.equal(row.deletion_warning_sent_at, null);
  assert.notEqual(row.updated_at, '2000-01-01 00:00:00');

  // Refused before any statement without a token.
  f.statements.length = 0;
  const anonymous = await accept({ request: termsRequest({ token: null }), env: f.env });
  assert.equal(anonymous.status, 401);
  assert.deepEqual(f.statements, []);
});

test('a repeated acceptance keeps the first time; a new version is recorded anew', async t => {
  const f = setup(t); const accept = await acceptTerms();
  await ensureUserIdentity(f.env, 'owner', 'owner@example.test');
  signIn('owner');
  const first = (await (await accept({ request: termsRequest(), env: f.env })).json()).acceptedAt;
  await pause(5);
  f.statements.length = 0;
  const repeated = await accept({ request: termsRequest(), env: f.env });
  assert.equal(repeated.status, 200);
  assert.equal((await repeated.json()).acceptedAt, first);
  assert.equal(f.statements.length, 1);
  let row = await f.user('owner');
  assert.equal(row.terms_accepted_at, first);
  assert.equal(row.privacy_accepted_at, first);

  await pause(5);
  const updated = await accept({ request: termsRequest({ body: { termsVersion: '2.0', privacyVersion: '2025-12-16' } }), env: f.env });
  const second = (await updated.json()).acceptedAt;
  assert.ok(second > first);
  row = await f.user('owner');
  assert.equal(row.terms_version, '2.0');
  assert.equal(row.terms_accepted_at, second);
  assert.equal(row.privacy_accepted_at, first, 'an unchanged privacy version keeps its time');
});

test('anything that cannot be recorded is a 503', async t => {
  const accept = await acceptTerms();
  signIn('owner');
  const noDatabase = await accept({ request: termsRequest(), env: { FIREBASE_PROJECT_ID: 'fixture' } });
  assert.equal(noDatabase.status, 503);
  assert.equal((await noDatabase.json()).ok, false);

  const noColumns = setup(t, { terms: false });
  await ensureUserIdentity(noColumns.env, 'owner', 'owner@example.test');
  const missingMigration = await accept({ request: termsRequest(), env: noColumns.env });
  assert.equal(missingMigration.status, 503);

  // Any other database failure.
  const f = setup(t);
  await ensureUserIdentity(f.env, 'owner', 'owner@example.test');
  const failing = { prepare: sql => {
    const statement = f.db.prepare(sql);
    if (!/terms_version = \?/.test(sql)) return statement;
    const fail = async () => { throw new Error('D1_ERROR: storage unavailable'); };
    return { ...statement, bind: () => ({ first: fail, run: fail, all: fail }) };
  } };
  const dbError = await accept({ request: termsRequest(), env: { JOBHACKAI_DB: failing, FIREBASE_PROJECT_ID: 'fixture' } });
  assert.equal(dbError.status, 503);
  assert.deepEqual(await dbError.json(), { ok: false, error: 'Terms acceptance could not be recorded' });
  assert.equal((await f.user('owner')).terms_accepted_at, null);
});

test('a first acceptance is recorded on the record the middleware creates; the handler alone never creates one', async t => {
  const f = setup(t);
  const [middleware, accept] = await Promise.all([loadEndpoint('../../api/_middleware.js'), acceptTerms()]);
  signIn('new-account', 'new@example.test');
  const request = termsRequest();
  const response = await middleware({ env: f.env, data: {}, waitUntil() {}, request, next: () => accept({ request, env: f.env }) });
  assert.equal(response.status, 200);
  const row = await f.user('new-account');
  assert.equal(row.email, 'new@example.test');
  assert.equal(row.terms_version, '1.0');
  assert.equal(row.terms_accepted_at, (await response.json()).acceptedAt);

  // Without the middleware's record (its sync failed) nothing is recorded or
  // created here, and the client keeps the acceptance for the next page.
  signIn('no-record');
  const noRecord = await accept({ request: termsRequest(), env: f.env });
  assert.equal(noRecord.status, 503);
  assert.equal((await noRecord.json()).ok, false);
  assert.equal(await f.user('no-record'), null);
  assert.equal(await f.count(), 1);
});

test('accounts being or already deleted are never recorded, even with a leftover record', async t => {
  const f = setup(t);
  const [middleware, accept] = await Promise.all([loadEndpoint('../../api/_middleware.js'), acceptTerms()]);

  // A pending deletion: the middleware refuses before the handler runs.
  await ensureUserIdentity(f.env, 'leaving', 'leaving@example.test');
  await beginDeletionAdmission(f.env, { origin: 'user_request', uid: 'leaving' });
  signIn('leaving');
  let ran = false;
  const request = termsRequest();
  const refused = await middleware({ env: f.env, data: {}, waitUntil() {}, request, next: () => { ran = true; return accept({ request, env: f.env }); } });
  assert.equal(refused.status, 409);
  assert.equal(ran, false);

  // The handler's own fence: a tombstone, a completed deletion, or a pending
  // one, with a user record still present.
  f.db.exec("INSERT INTO users (auth_id, email) VALUES ('tombstoned', 't@example.test'), ('completed', 'c@example.test')");
  f.db.exec("INSERT INTO deleted_auth_ids (auth_id) VALUES ('tombstoned')");
  await beginDeletionAdmission(f.env, { origin: 'user_request', uid: 'completed' });
  f.db.exec("UPDATE account_deletion_admissions SET state = 'complete', email = NULL WHERE auth_id = 'completed'");
  for (const uid of ['tombstoned', 'completed', 'leaving']) {
    signIn(uid, 'changed@example.test');
    const response = await accept({ request: termsRequest(), env: f.env });
    assert.equal(response.status, 503, uid);
    const row = await f.user(uid);
    assert.equal(row.terms_accepted_at, null, uid);
    assert.equal(row.terms_version, null, uid);
    assert.equal(row.last_login_at, null, uid);
    assert.notEqual(row.email, 'changed@example.test', uid);
  }
});

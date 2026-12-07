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
    count: () => db.prepare('SELECT COUNT(*) AS n FROM users').first('n'),
    claim: uid => db.prepare('SELECT state FROM account_operation_claims WHERE auth_id = ? ORDER BY rowid DESC LIMIT 1').bind(uid).first('state')
  };
}

// The real module with only token verification stubbed: the identity for a
// bearer token comes from globalThis.__acceptTermsTokens.
async function loadEndpoint(relativePath, rewrite = source => source) {
  const url = new URL(relativePath, import.meta.url);
  const stub = 'export const getBearer=r=>(r.headers.get("Authorization")||"").replace(/^Bearer /,"")||null;' +
    'export const verifyFirebaseIdToken=async t=>{const f=globalThis.__acceptTermsTokens?.[t];if(!f)throw Error("invalid token");return f;};';
  const source = rewrite(readFileSync(url, 'utf8')).replace(/from '([^']+)'/g, (_, path) => path.endsWith('/firebase-auth.js')
    ? `from 'data:text/javascript,${encodeURIComponent(stub).replace(/'/g, '%27')}'`
    : `from '${new URL(path, url).href}'`);
  return (await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'))).onRequest;
}
const acceptTerms = () => loadEndpoint('../../api/accept-terms.js');
// The endpoint as it will be once later versions have been published.
const KNOWN_LISTS = /const TERMS_VERSIONS = \[[^\]]*\];\nconst PRIVACY_VERSIONS = \[[^\]]*\];/;
const acceptTermsKnowing = (terms, privacy) => loadEndpoint('../../api/accept-terms.js', source => {
  assert.match(source, KNOWN_LISTS);
  return source.replace(KNOWN_LISTS, `const TERMS_VERSIONS = ${JSON.stringify(terms)};\nconst PRIVACY_VERSIONS = ${JSON.stringify(privacy)};`);
});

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
  const f = setup(t); const accept = await acceptTermsKnowing(['1.0', '2.0'], ['2025-12-16']);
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

test('a thrown database error or a missing binding is a 503', async t => {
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
    if (!/SET terms_accepted_at\b/.test(sql)) return statement;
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
  assert.equal(noRecord.status, 409);
  assert.deepEqual(await noRecord.json(), { ok: false, error: 'terms_not_recorded' });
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
    assert.equal(response.status, 409, uid);
    assert.deepEqual(await response.json(), { ok: false, error: 'terms_not_recorded' }, uid);
    const row = await f.user(uid);
    assert.equal(row.terms_accepted_at, null, uid);
    assert.equal(row.terms_version, null, uid);
    assert.equal(row.last_login_at, null, uid);
    assert.notEqual(row.email, 'changed@example.test', uid);
  }
});

// The middleware settles the account operation claim as uncertain for any 5xx,
// and uncertain claims hold account deletion until an operator reconciles
// them. Nothing recorded, for certain, must not leave one.
test('nothing recorded for certain is a 409 and settles the account operation claim as finished', async t => {
  const f = setup(t);
  const [middleware, accept] = await Promise.all([loadEndpoint('../../api/_middleware.js'), acceptTerms()]);
  const through = (env, uid) => {
    signIn(uid);
    const request = termsRequest();
    return middleware({ env, data: {}, waitUntil() {}, request, next: () => accept({ request, env }) });
  };

  // The middleware could not create the record (a passing storage failure), so
  // the handler's UPDATE finds no row.
  const creationFails = { prepare: sql => {
    if (/^\s*INSERT INTO users\b/.test(sql)) throw new Error('D1_ERROR: storage unavailable');
    return f.db.prepare(sql);
  }, batch: statements => f.db.batch(statements) };
  const env = { JOBHACKAI_DB: creationFails, FIREBASE_PROJECT_ID: 'fixture' };
  const missing = await through(env, 'no-record');
  assert.equal(missing.status, 409);
  assert.deepEqual(await missing.json(), { ok: false, error: 'terms_not_recorded' });
  assert.equal(await f.user('no-record'), null);
  assert.equal(await f.claim('no-record'), 'finished');

  // A tombstoned account with a leftover record is admitted, and the handler's
  // fence refuses it.
  f.db.exec("INSERT INTO users (auth_id, email) VALUES ('tombstoned', 't@example.test')");
  f.db.exec("INSERT INTO deleted_auth_ids (auth_id) VALUES ('tombstoned')");
  const fenced = await through(f.env, 'tombstoned');
  assert.equal(fenced.status, 409);
  assert.equal((await f.user('tombstoned')).terms_accepted_at, null);
  assert.equal(await f.claim('tombstoned'), 'finished');

  // A thrown database error keeps the 503: its outcome is not known.
  const updateFails = { prepare: sql => {
    if (/SET terms_accepted_at\b/.test(sql)) throw new Error('D1_ERROR: storage unavailable');
    return f.db.prepare(sql);
  }, batch: statements => f.db.batch(statements) };
  const thrown = await through({ JOBHACKAI_DB: updateFails, FIREBASE_PROJECT_ID: 'fixture' }, 'thrown');
  assert.equal(thrown.status, 503);
  assert.equal(await f.claim('thrown'), 'uncertain');
});

test('a body that is not a JSON object is a 400 and writes nothing', async t => {
  const f = setup(t); const accept = await acceptTerms();
  await ensureUserIdentity(f.env, 'owner', 'owner@example.test');
  signIn('owner');
  for (const raw of ['{not json', '', 'null', '"text"', '[1]', '7']) {
    f.statements.length = 0;
    const request = new Request('https://qa.jobhackai.io/api/accept-terms', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid' }, body: raw
    });
    const response = await accept({ request, env: f.env });
    assert.equal(response.status, 400, JSON.stringify(raw));
    assert.deepEqual(await response.json(), { ok: false, error: 'invalid_request' });
    assert.equal(f.statements.length, 0, 'no statement');
  }
  assert.equal((await f.user('owner')).terms_accepted_at, null);
  // An empty object still records with the current versions, as before.
  const response = await accept({ request: termsRequest({ body: {} }), env: f.env });
  assert.equal(response.status, 200);
  assert.equal((await f.user('owner')).terms_version, '1.0');
});

// Requests can arrive late or out of order (a retry from another page or tab).
// One for versions older than those on record changes nothing about consent.
test('an older version never replaces a newer one on record', async t => {
  const f = setup(t); const accept = await acceptTermsKnowing(['1.0', '2.0'], ['2025-12-16', '2026-06-01']);
  await ensureUserIdentity(f.env, 'owner', 'owner@example.test');
  signIn('owner');
  const newest = { termsVersion: '2.0', privacyVersion: '2026-06-01' };
  const recordedAt = (await (await accept({ request: termsRequest({ body: newest }), env: f.env })).json()).acceptedAt;
  await pause(5);
  f.db.exec("UPDATE users SET last_login_at = NULL WHERE auth_id = 'owner'");
  f.statements.length = 0;
  const late = await accept({ request: termsRequest(), env: f.env });
  assert.equal(late.status, 200);
  assert.deepEqual(await late.json(), { ok: true, message: 'Terms acceptance recorded', acceptedAt: recordedAt });
  assert.equal(f.statements.length, 1, 'still one statement');
  let row = await f.user('owner');
  assert.deepEqual([row.terms_version, row.terms_accepted_at, row.privacy_version, row.privacy_accepted_at], ['2.0', recordedAt, '2026-06-01', recordedAt]);
  assert.notEqual(row.last_login_at, null, 'the request is still activity');

  // Each document on its own: older Terms with the newest Privacy version.
  await pause(5);
  await accept({ request: termsRequest({ body: { termsVersion: '1.0', privacyVersion: '2026-06-01' } }), env: f.env });
  row = await f.user('owner');
  assert.deepEqual([row.terms_version, row.terms_accepted_at, row.privacy_version, row.privacy_accepted_at], ['2.0', recordedAt, '2026-06-01', recordedAt]);

  // A newer version than the one on record is recorded anew, as before.
  f.db.exec("UPDATE users SET terms_version = '1.0', privacy_version = '2025-12-16' WHERE auth_id = 'owner'");
  const anew = (await (await accept({ request: termsRequest({ body: newest }), env: f.env })).json()).acceptedAt;
  assert.ok(anew > recordedAt);
  row = await f.user('owner');
  assert.deepEqual([row.terms_version, row.terms_accepted_at, row.privacy_version, row.privacy_accepted_at], ['2.0', anew, '2026-06-01', anew]);
});

test('each document is judged by its own version: older Terms are kept while a newer Privacy version is recorded', async t => {
  const f = setup(t); const accept = await acceptTermsKnowing(['1.0', '2.0'], ['2025-12-16', '2026-06-01']);
  await ensureUserIdentity(f.env, 'owner', 'owner@example.test');
  signIn('owner');
  const first = (await (await accept({ request: termsRequest({ body: { termsVersion: '2.0', privacyVersion: '2025-12-16' } }), env: f.env })).json()).acceptedAt;
  await pause(5);
  const mixed = await accept({ request: termsRequest({ body: { termsVersion: '1.0', privacyVersion: '2026-06-01' } }), env: f.env });
  assert.equal(mixed.status, 200);
  let row = await f.user('owner');
  assert.deepEqual([row.terms_version, row.terms_accepted_at], ['2.0', first], 'the newer Terms on record are kept');
  assert.equal(row.privacy_version, '2026-06-01');
  assert.ok(row.privacy_accepted_at > first, 'the newer Privacy version is recorded anew');
  const privacyAt = row.privacy_accepted_at;

  // And the other way round.
  await pause(5);
  f.db.exec("UPDATE users SET terms_version = '1.0' WHERE auth_id = 'owner'");
  await accept({ request: termsRequest({ body: { termsVersion: '2.0', privacyVersion: '2025-12-16' } }), env: f.env });
  row = await f.user('owner');
  assert.equal(row.terms_version, '2.0');
  assert.ok(row.terms_accepted_at > privacyAt, 'the newer Terms are recorded anew');
  assert.deepEqual([row.privacy_version, row.privacy_accepted_at], ['2026-06-01', privacyAt], 'the newer Privacy version on record is kept');
});

// Versions are the documents this site has published, not free text. Refusing
// anything else is certain, so it must not leave an uncertain claim behind.
test('a version that is not text, or that was never published, is a 400, writes nothing and settles its claim', async t => {
  const f = setup(t);
  const [middleware, accept] = await Promise.all([loadEndpoint('../../api/_middleware.js'), acceptTerms()]);
  await ensureUserIdentity(f.env, 'owner', 'owner@example.test');
  signIn('owner');
  for (const body of [{ termsVersion: {} }, { termsVersion: 7 }, { termsVersion: ['1.0'] }, { termsVersion: '9.9' }, { termsVersion: '1.0 ' },
    { privacyVersion: { $gt: '' } }, { privacyVersion: true }, { termsVersion: '1.0', privacyVersion: '1999-01-01' }, { termsVersion: 'x'.repeat(5000) }]) {
    const request = termsRequest({ body });
    f.statements.length = 0;
    const response = await middleware({ env: f.env, data: {}, waitUntil() {}, request, next: () => accept({ request, env: f.env }) });
    assert.equal(response.status, 400, JSON.stringify(body).slice(0, 60));
    assert.deepEqual(await response.json(), { ok: false, error: 'invalid_request' });
    assert.deepEqual(f.statements.filter(sql => /^\s*UPDATE users\b/.test(sql)), [], 'the record is not touched');
    assert.equal(await f.claim('owner'), 'finished');
  }
  assert.equal((await f.user('owner')).terms_accepted_at, null);
  // A version left out, or empty, still means the current one, as before.
  for (const body of [{ termsVersion: '' }, { privacyVersion: null }, { termsVersion: '1.0' }]) {
    assert.equal((await accept({ request: termsRequest({ body }), env: f.env })).status, 200, JSON.stringify(body));
  }
  const row = await f.user('owner');
  assert.deepEqual([row.terms_version, row.privacy_version], ['1.0', '2025-12-16']);
});

// A new version has to be added in both places at once, or every acceptance
// of it would be refused.
test('the versions the pages send are the newest ones this endpoint knows', () => {
  const read = name => readFileSync(new URL('../../../../' + name, import.meta.url), 'utf8');
  const page = read('js/terms-acceptance.js');
  const endpoint = read('app/functions/api/accept-terms.js');
  const list = name => JSON.parse(endpoint.match(new RegExp(`const ${name} = (\\[[^\\]]*\\]);`))[1].replace(/'/g, '"'));
  const constant = name => page.match(new RegExp(`export const ${name} = '([^']+)';`))[1];
  assert.equal(list('TERMS_VERSIONS').at(-1), constant('TERMS_VERSION'));
  assert.equal(list('PRIVACY_VERSIONS').at(-1), constant('PRIVACY_VERSION'));
  for (const name of ['TERMS_VERSIONS', 'PRIVACY_VERSIONS']) assert.equal(new Set(list(name)).size, list(name).length, 'no version listed twice');
});

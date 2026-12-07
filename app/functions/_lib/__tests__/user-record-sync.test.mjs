// The D1 user record is created at the first verified request, with the email
// exactly as Firebase records it, and creating or repairing it never records
// activity. Real SQLite with the production users schema; no live services.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { sqliteD1 } from './sqlite-d1-helper.mjs';
import { ensureUserIdentity, getOrCreateUserByAuthId } from '../db.js';
import { beginDeletionAdmission } from '../account-deletion-admission.js';

const dbFile = name => readFileSync(new URL('../../../db/' + name, import.meta.url), 'utf8');

function setup(t, { users = true } = {}) {
  const db = sqliteD1(); t.after(() => db.close());
  if (users) {
    db.exec(dbFile('schema.sql'));
    db.exec(dbFile('migrations/019_add_terms_acceptance.sql'));
  }
  db.exec(dbFile('migrations/028_account_deletion_recovery.sql'));
  return {
    db, env: { JOBHACKAI_DB: db, FIREBASE_PROJECT_ID: 'fixture' },
    user: uid => db.prepare('SELECT * FROM users WHERE auth_id = ?').bind(uid).first(),
    count: () => db.prepare('SELECT COUNT(*) AS n FROM users').first('n'),
    claim: uid => db.prepare('SELECT state FROM account_operation_claims WHERE auth_id = ? ORDER BY rowid DESC LIMIT 1').bind(uid).first('state')
  };
}

// Load a real endpoint module with only Firebase token verification stubbed.
// The stub reads the identity for a bearer token from globalThis.__recordSyncTokens.
async function loadEndpoint(relativePath) {
  const url = new URL(relativePath, import.meta.url);
  const stub = 'export const getBearer=r=>(r.headers.get("Authorization")||"").replace(/^Bearer /,"")||null;' +
    'export const verifyFirebaseIdToken=async t=>{const f=globalThis.__recordSyncTokens?.[t];if(!f)throw Error("invalid token");return f;};';
  const source = readFileSync(url, 'utf8').replace(/from '([^']+)'/g, (_, path) => path.endsWith('/firebase-auth.js')
    ? `from 'data:text/javascript,${encodeURIComponent(stub).replace(/'/g, '%27')}'`
    : `from '${new URL(path, url).href}'`);
  return (await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'))).onRequest;
}
const middleware = () => loadEndpoint('../../api/_middleware.js');

function context(f, path, { token = 'valid', method = 'GET', next } = {}) {
  return {
    env: f.env, data: {}, waitUntil() {},
    request: new Request('https://qa.jobhackai.io' + path, { method, headers: token ? { Authorization: 'Bearer ' + token } : {} }),
    next: next || (async () => new Response('handled'))
  };
}

function captureSyncLogs(t) {
  const lines = [], original = { log: console.log, warn: console.warn };
  console.log = (...args) => lines.push(args.join(' '));
  console.warn = (...args) => lines.push(args.join(' '));
  t.after(() => Object.assign(console, original));
  return () => lines.filter(line => line.startsWith('[USER-SYNC]'));
}

test('the record is created with the Firebase email exactly as recorded and no activity', async t => {
  const f = setup(t);
  assert.deepEqual(await ensureUserIdentity(f.env, 'google-uid', 'New.Person@Example.test'), { outcome: 'created' });
  const row = await f.user('google-uid');
  assert.equal(row.email, 'New.Person@Example.test');
  for (const column of ['last_login_at', 'last_activity_at', 'deletion_warning_sent_at', 'terms_accepted_at',
    'terms_version', 'privacy_accepted_at', 'privacy_version']) assert.equal(row[column], null, column);
  assert.equal(row.voice_sessions_remaining, 0);
  assert.equal(row.free_session_used, 0);
  assert.equal(row.plan, 'free');
  assert.deepEqual(await ensureUserIdentity(f.env, 'google-uid', 'New.Person@Example.test'), { outcome: 'present' });
  assert.equal(await f.count(), 1);
});

test('a blank email is filled without touching activity, consent, credits or creation time', async t => {
  for (const blank of [null, '', '  ']) {
    const f = setup(t);
    await f.db.prepare(`INSERT INTO users (auth_id, email, created_at, updated_at, last_login_at, last_activity_at,
      terms_accepted_at, terms_version, privacy_accepted_at, privacy_version, voice_sessions_remaining,
      free_session_used, has_seen_welcome_modal)
      VALUES ('specialist', ?, '2026-11-11 15:02:11', '2026-11-12 09:00:00', '2026-11-20 10:00:00',
      '2026-11-20 10:05:00', '2026-11-11T15:02:11.000Z', '1.0', '2026-11-11T15:02:11.000Z', '2025-12-16', 60, 1, 1)`)
      .bind(blank).run();
    const { email: _beforeEmail, updated_at: _beforeUpdated, ...before } = await f.user('specialist');
    assert.deepEqual(await ensureUserIdentity(f.env, 'specialist', 'specialist@example.test'), { outcome: 'email_filled' });
    const { email, updated_at: _afterUpdated, ...after } = await f.user('specialist');
    assert.equal(email, 'specialist@example.test');
    assert.deepEqual(after, before, `blank ${JSON.stringify(blank)}`);
  }
});

test('an existing email is never replaced, and a token without email changes nothing', async t => {
  const f = setup(t);
  f.db.exec("INSERT INTO users (auth_id, email) VALUES ('changed', 'first@example.test'), ('blank', NULL)");
  assert.deepEqual(await ensureUserIdentity(f.env, 'changed', 'second@example.test'), { outcome: 'present' });
  assert.equal((await f.user('changed')).email, 'first@example.test');
  assert.deepEqual(await ensureUserIdentity(f.env, 'blank', null), { outcome: 'present' });
  assert.equal((await f.user('blank')).email, null);
  assert.deepEqual(await ensureUserIdentity(f.env, 'no-email', null), { outcome: 'created' });
  assert.equal((await f.user('no-email')).email, null);
});

test('deletion intent, tombstones and completed receipts block creation and email repair', async t => {
  const f = setup(t);
  await beginDeletionAdmission(f.env, { origin: 'user_request', uid: 'pending' });
  await beginDeletionAdmission(f.env, { origin: 'user_request', uid: 'complete' });
  f.db.exec("UPDATE account_deletion_admissions SET state='complete', email=NULL WHERE auth_id='complete'");
  f.db.exec("INSERT INTO deleted_auth_ids (auth_id) VALUES ('deleted'), ('tombstoned-row')");
  f.db.exec("INSERT INTO users (auth_id, email) VALUES ('tombstoned-row', NULL)");
  for (const uid of ['pending', 'complete', 'deleted']) {
    assert.deepEqual(await ensureUserIdentity(f.env, uid, uid + '@example.test'), { outcome: 'blocked_by_deletion' }, uid);
    assert.equal(await f.user(uid), null, uid);
  }
  assert.deepEqual(await ensureUserIdentity(f.env, 'tombstoned-row', 'late@example.test'), { outcome: 'blocked_by_deletion' });
  assert.equal((await f.user('tombstoned-row')).email, null);
  for (const table of ['account_deletion_admissions', 'deleted_auth_ids']) {
    const g = setup(t); g.db.exec(`DROP TABLE ${table}`);
    await assert.rejects(ensureUserIdentity(g.env, 'owner', 'owner@example.test'), /no such table/);
    assert.equal(await g.count(), 0, table);
  }
});

test('concurrent first requests create one record and none of them fails', async t => {
  const f = setup(t);
  const results = await Promise.all([
    ensureUserIdentity(f.env, 'racer', 'racer@example.test'),
    ensureUserIdentity(f.env, 'racer', 'racer@example.test'),
    getOrCreateUserByAuthId(f.env, 'racer', null),
    getOrCreateUserByAuthId(f.env, 'racer', 'racer@example.test', { updateActivity: false })
  ]);
  assert.equal(await f.count(), 1);
  assert.equal((await f.user('racer')).email, 'racer@example.test');
  for (const result of results.slice(0, 2)) assert.ok(['created', 'email_filled', 'present'].includes(result.outcome));
  for (const result of results.slice(2)) assert.equal(result.auth_id, 'racer');
});

test('getOrCreateUserByAuthId recovers when another request creates the record after its read', async t => {
  for (const [uid, firstEmail, laterEmail] of [['racer', 'racer@example.test', 'racer@example.test'], ['racer-2', null, 'second@example.test']]) {
    const f = setup(t);
    const prepare = f.db.prepare.bind(f.db);
    let injected = false;
    // The other request (here: the middleware of a parallel request) commits
    // the row after this call saw no row and immediately before its INSERT.
    f.env.JOBHACKAI_DB = { ...f.db, prepare(sql) {
      const statement = prepare(sql);
      if (!sql.startsWith('INSERT INTO users')) return statement;
      return { ...statement, bind(...args) {
        const bound = statement.bind(...args);
        return { ...bound, async first() {
          if (!injected) { injected = true; await ensureUserIdentity({ JOBHACKAI_DB: f.db }, uid, firstEmail); }
          return bound.first();
        } };
      } };
    } };
    const user = await getOrCreateUserByAuthId(f.env, uid, laterEmail);
    assert.equal(injected, true);
    assert.equal(user.auth_id, uid);
    assert.equal(user.email, laterEmail);
    assert.equal(await f.count(), 1);
    const row = await f.user(uid);
    assert.equal(row.email, laterEmail);
    assert.notEqual(row.last_login_at, null, 'a user initiated request still records its sign in');
  }
});

test('background creation records no sign in; user initiated creation still does', async t => {
  const f = setup(t);
  await getOrCreateUserByAuthId(f.env, 'webhook-owner', 'paid@example.test', { updateActivity: false });
  assert.equal((await f.user('webhook-owner')).last_login_at, null);
  await getOrCreateUserByAuthId(f.env, 'signed-in', 'user@example.test');
  assert.notEqual((await f.user('signed-in')).last_login_at, null);
});

test('the first verified request creates the record with the token email before its handler runs', async t => {
  const f = setup(t); const logs = captureSyncLogs(t); const onRequest = await middleware();
  globalThis.__recordSyncTokens = {
    valid: { uid: 'google-uid', payload: { email: 'New.Person@Example.test', email_verified: true } },
    unverified: { uid: 'email-uid', payload: { email: 'registrant@example.test', email_verified: false } }
  };
  let seenByHandler;
  const response = await onRequest(context(f, '/api/plan/me', {
    next: async () => { seenByHandler = await f.user('google-uid'); return new Response('plan'); }
  }));
  assert.equal(response.status, 200);
  assert.equal(seenByHandler?.email, 'New.Person@Example.test');
  const row = await f.user('google-uid');
  assert.equal(row.last_login_at, null);
  assert.equal(row.terms_accepted_at, null);
  assert.equal(await f.claim('google-uid'), 'finished');
  assert.deepEqual(logs(), ['[USER-SYNC] {"outcome":"created","path":"/api/plan/me"}']);

  await onRequest(context(f, '/api/cookie-consent'));
  assert.equal(await f.count(), 1);
  assert.equal(logs().length, 1, 'an existing complete record is read, not written');

  await onRequest(context(f, '/api/cookie-consent', { token: 'unverified' }));
  assert.equal((await f.user('email-uid')).email, 'registrant@example.test');
});

test('a record sync failure is logged without identity and never blocks the request', async t => {
  const f = setup(t, { users: false }); const logs = captureSyncLogs(t); const onRequest = await middleware();
  globalThis.__recordSyncTokens = { valid: { uid: 'private-uid', payload: { email: 'private@example.test' } } };
  let ran = false;
  const response = await onRequest(context(f, '/api/plan/me', { next: async () => { ran = true; return new Response('plan'); } }));
  assert.equal(response.status, 200);
  assert.equal(ran, true);
  assert.equal(await f.claim('private-uid'), 'finished');
  assert.deepEqual(logs(), ['[USER-SYNC] {"outcome":"failed","reason":"schema_missing","path":"/api/plan/me"}']);
  assert.ok(!logs().join(' ').includes('private'));
});

test('deletion intent still refuses the request before any record is created; anonymous requests create none', async t => {
  const f = setup(t); const onRequest = await middleware();
  globalThis.__recordSyncTokens = { valid: { uid: 'leaving', payload: { email: 'leaving@example.test' } } };
  await beginDeletionAdmission(f.env, { origin: 'user_request', uid: 'leaving' });
  let ran = false;
  const refused = await onRequest(context(f, '/api/plan/me', { next: async () => { ran = true; return new Response('plan'); } }));
  assert.equal(refused.status, 409);
  assert.equal(ran, false);
  assert.equal(await f.count(), 0);
  for (const [token, method] of [[null, 'GET'], ['valid', 'OPTIONS']]) {
    const response = await onRequest(context(f, '/api/cookie-consent', { token, method }));
    assert.equal(response.status, 200);
  }
  assert.equal(await f.count(), 0);
});

function termsRequest(body = { termsVersion: '1.0', privacyVersion: '2025-12-16' }) {
  return new Request('https://qa.jobhackai.io/api/accept-terms', {
    method: 'POST', headers: { Authorization: 'Bearer valid', 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  });
}

// /api/accept-terms only updates the record; the middleware creates it first
// (app/functions/_lib/__tests__/accept-terms.test.mjs covers the handler alone).
async function acceptThroughMiddleware(env) {
  const [onRequest, accept] = await Promise.all([middleware(), loadEndpoint('../../api/accept-terms.js')]);
  const request = termsRequest();
  return onRequest({ env, data: {}, waitUntil() {}, request, next: () => accept({ request, env }) });
}

test('terms acceptance stores the Firebase email and keeps the first acceptance time', async t => {
  const f = setup(t);
  globalThis.__recordSyncTokens = { valid: { uid: 'email-uid', payload: { email: 'registrant@example.test', email_verified: false } } };
  const first = await acceptThroughMiddleware(f.env);
  assert.equal(first.status, 200);
  const { ok, acceptedAt } = await first.json();
  assert.equal(ok, true);
  const row = await f.user('email-uid');
  assert.equal(row.email, 'registrant@example.test');
  assert.equal(row.terms_accepted_at, acceptedAt);
  assert.equal(row.terms_version, '1.0');
  assert.equal(row.privacy_version, '2025-12-16');
  const repeated = await acceptThroughMiddleware(f.env);
  assert.equal((await repeated.json()).acceptedAt, acceptedAt, 'a repeated confirmation never rewrites consent history');
});

test('terms acceptance reports failure when nothing could be stored', async t => {
  const accept = await loadEndpoint('../../api/accept-terms.js');
  globalThis.__recordSyncTokens = { valid: { uid: 'email-uid', payload: { email: 'registrant@example.test' } } };
  const noDatabase = await accept({ request: termsRequest(), env: { FIREBASE_PROJECT_ID: 'fixture' } });
  assert.equal(noDatabase.status, 503);
  assert.equal((await noDatabase.json()).ok, false);

  // A database without migration 019 (every environment has it now): the
  // middleware still creates the row, but the terms acceptance is not stored,
  // so the client must keep it pending.
  const db = sqliteD1(); t.after(() => db.close());
  db.exec(dbFile('schema.sql'));
  db.exec(dbFile('migrations/028_account_deletion_recovery.sql'));
  const noTermsColumns = await acceptThroughMiddleware({ JOBHACKAI_DB: db, FIREBASE_PROJECT_ID: 'fixture' });
  assert.equal(noTermsColumns.status, 503);
  assert.equal((await noTermsColumns.json()).ok, false);
  assert.equal(await db.prepare("SELECT email FROM users WHERE auth_id = 'email-uid'").first('email'), 'registrant@example.test');
});

test('checkout as the first request sends no welcome email, for new or known users', async t => {
  const f = setup(t); captureSyncLogs(t);
  const onRequest = await middleware();
  const checkout = await loadEndpoint('../../api/stripe-checkout.js');
  globalThis.__recordSyncTokens = {
    buyer: { uid: 'buyer-uid', payload: { email: 'Buyer@Example.test', email_verified: true } },
    known: { uid: 'known-uid', payload: { email: 'known@example.test', email_verified: true } }
  };
  const emails = [];
  const originalFetch = globalThis.fetch; t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url === 'https://api.resend.com/emails') { emails.push(JSON.parse(init.body)); return Response.json({ id: 'email-fixture' }); }
    if (url.startsWith('https://api.stripe.com/v1/customers?')) return Response.json({ data: [], has_more: false });
    if (url === 'https://api.stripe.com/v1/customers') return Response.json({ id: 'cus_fixture' });
    if (url.startsWith('https://api.stripe.com/v1/subscriptions?')) return Response.json({ data: [], has_more: false });
    if (url === 'https://api.stripe.com/v1/checkout/sessions') return Response.json({ id: 'cs_fixture', url: 'https://checkout.stripe.com/c/fixture' });
    throw Error('unexpected request ' + url);
  };
  // The welcome email belongs to the middleware (welcome-email.test.mjs) and
  // is switched off here: whatever checkout does, it must not email anyone.
  const env = { ...f.env, ENVIRONMENT: 'qa', STRIPE_SECRET_KEY: 'sk_test_fixture', STRIPE_PRICE_MONTHLY: 'price_fixture',
    RESEND_API_KEY: 're_fixture', FRONTEND_URL: 'https://qa.jobhackai.io' };
  const buy = async token => {
    const waits = [];
    const ctx = { env, data: {}, waitUntil: promise => waits.push(promise),
      request: new Request('https://qa.jobhackai.io/api/stripe-checkout', { method: 'POST',
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: JSON.stringify({ plan: 'monthly' }) }) };
    ctx.next = () => checkout(ctx);
    const response = await onRequest(ctx);
    for (let done = 0; done < waits.length;) await Promise.allSettled(waits.slice(done, done = waits.length));
    return response;
  };
  await f.db.prepare("INSERT INTO users (auth_id, email) VALUES ('known-uid', 'known@example.test')").run();
  const first = await buy('buyer');
  assert.equal(first.status, 200, await first.clone().text());
  assert.equal((await f.user('buyer-uid')).email, 'Buyer@Example.test', 'checkout still ensures the record');
  await buy('buyer');
  await buy('known');
  assert.deepEqual(emails, []);
});

// Welcome email: one per account in each environment's database, once its
// address is verified, and none for an account that existed before migration
// 037. Each test is one environment: one database, as dev, QA and production
// each have. Real SQLite with the users schema and migrations 019, 028 and
// 037, the actual API middleware and checkout handler, and intercepted fetch:
// no email, Firebase or Stripe request leaves the machine.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash, generateKeyPairSync, webcrypto } from 'node:crypto';
import { sqliteD1 } from './sqlite-d1-helper.mjs';
import { assertDeletionOperationsFinished, beginDeletionAdmission } from '../account-deletion-admission.js';
import { ensureUserIdentity } from '../db.js';
import { sendEmail } from '../email.js';
import { isWelcomeEmailEligible, sendWelcomeEmail, welcomeEmailEnabled } from '../welcome-email.js';
import { isTokenAddressVerified } from '../token-address.js';
if (!globalThis.crypto) globalThis.crypto = webcrypto;

const dbFile = name => readFileSync(new URL('../../../db/' + name, import.meta.url), 'utf8');
// The operator applies D1 migrations one statement at a time; so do the tests.
const MIGRATION_037 = dbFile('migrations/037_welcome_email_marker.sql')
  .replace(/^\s*--.*$/gm, '').split(';').map(statement => statement.trim()).filter(Boolean);
const CUTOFF = '2026-12-01T00:00:00.000Z';
const CREATED_NEW = String(Date.parse('2026-12-05T09:30:00Z'));
const CREATED_BEFORE = String(Date.parse('2026-10-14T08:00:00Z'));
const privateKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
const serviceAccount = project => JSON.stringify({
  project_id: project, client_email: `fixture@${project}.iam.gserviceaccount.com`, private_key: privateKey
});
const lookupUrl = project => `https://identitytoolkit.googleapis.com/v1/projects/${project}/accounts:lookup`;
const FRONTENDS = { dev: 'https://dev.jobhackai.io', qa: 'https://qa.jobhackai.io', prod: 'https://app.jobhackai.io' };
// The Idempotency-Key a welcome email for this Firebase account must carry,
// computed independently of the module under test.
const welcomeKey = (project, uid) => `welcome/${project}/${createHash('sha256').update(uid).digest('hex')}`;
const realFetch = globalThis.fetch;
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const isClaim = text => text.startsWith('UPDATE users SET welcome_email_sent_at = ? WHERE auth_id = ?');

// stage: how much of migration 037 has been applied ('none', 'column' for the
// ALTER and the backfill, 'table' adds the empty cutoff table, 'all').
// environment and project: one fixture is one environment's database, with
// the Firebase project it verifies tokens against. The newest fixture owns
// fetch; activate() hands it back to an earlier one.
function setup(t, { stage = 'all', environment = 'qa', project = 'fixture' } = {}) {
  const raw = sqliteD1(); t.after(() => raw.close());
  raw.exec(dbFile('schema.sql'));
  raw.exec(dbFile('migrations/019_add_terms_acceptance.sql'));
  raw.exec(dbFile('migrations/028_account_deletion_recovery.sql'));
  const applied = { none: 0, column: 2, table: 3, all: MIGRATION_037.length }[stage];
  for (const statement of MIGRATION_037.slice(0, applied)) raw.exec(statement);
  // The migration records the moment it ran; pin it for the fixtures.
  if (stage === 'all') raw.exec(`UPDATE welcome_email_cutoff SET existing_before = '${CUTOFF}'`);

  const f = {
    db: raw, sql: [], hooks: {}, calls: [], emails: [], created: {}, stripe: null,
    lookup: uid => Response.json({ users: [{ localId: uid, createdAt: f.created[uid] ?? CREATED_NEW }] }),
    resend: () => Response.json({ id: 'email-fixture' }),
    user: uid => raw.prepare('SELECT * FROM users WHERE auth_id = ?').bind(uid).first(),
    marker: uid => raw.prepare('SELECT welcome_email_sent_at AS marker FROM users WHERE auth_id = ?').bind(uid).first('marker'),
    count: () => raw.prepare('SELECT COUNT(*) AS n FROM users').first('n'),
    claim: uid => raw.prepare('SELECT state FROM account_operation_claims WHERE auth_id = ? ORDER BY rowid DESC LIMIT 1')
      .bind(uid).first('state'),
    async during(run) { const start = f.sql.length; await run(); return f.sql.slice(start); }
  };
  // Records every statement, and lets a test act right before a claim runs.
  const database = { ...raw, prepare(text) {
    const normalized = text.replace(/\s+/g, ' ').trim();
    f.sql.push(normalized);
    const statement = raw.prepare(text);
    if (!isClaim(normalized)) return statement;
    const held = bound => ({ ...bound, bind: (...args) => held(bound.bind(...args)),
      async all() { await f.hooks.claim?.(); return bound.all(); },
      async first(column) { await f.hooks.claim?.(); return bound.first(column); },
      async run() { await f.hooks.claim?.(); return bound.run(); } });
    return held(statement);
  } };
  f.env = {
    JOBHACKAI_DB: database, FIREBASE_PROJECT_ID: project, FIREBASE_SERVICE_ACCOUNT_JSON: serviceAccount(project),
    ENVIRONMENT: environment, FRONTEND_URL: FRONTENDS[environment], RESEND_API_KEY: 're_fixture', WELCOME_EMAIL_ENABLED: 'true'
  };
  t.after(() => { globalThis.fetch = realFetch; });
  f.activate = () => { globalThis.fetch = f.fetch; };
  f.fetch = async (input, init = {}) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url === 'https://oauth2.googleapis.com/token') {
      f.calls.push('oauth');
      return Response.json({ access_token: 'fixture-access-token', token_type: 'Bearer', expires_in: 3600 });
    }
    if (url === lookupUrl(project)) {
      f.calls.push('lookup');
      if (new Headers(init.headers).get('Authorization') !== 'Bearer fixture-access-token') return new Response('', { status: 401 });
      return f.lookup(JSON.parse(init.body).localId[0]);
    }
    if (url === 'https://api.resend.com/emails') {
      const email = { headers: new Headers(init.headers), body: JSON.parse(init.body), signal: init.signal };
      f.calls.push('resend'); f.emails.push(email);
      return f.resend(email);
    }
    const reply = f.stripe?.(url);
    if (reply) return reply;
    throw Error('unexpected request');
  };
  f.activate();
  return f;
}

// Loads a real endpoint with only Firebase token verification stubbed. Every
// load gets its own welcome module instance, as a fresh isolate would.
let isolates = 0;
const tokenStub = 'export const getBearer=r=>(r.headers.get("Authorization")||"").replace(/^Bearer /,"")||null;' +
  'export const verifyFirebaseIdToken=async t=>{const f=globalThis.__welcomeTokens?.[t];if(!f)throw Error("invalid token");return f;};';
async function loadEndpoint(relativePath) {
  const url = new URL(relativePath, import.meta.url), isolate = ++isolates;
  const source = readFileSync(url, 'utf8').replace(/from '([^']+)'/g, (_, path) => {
    if (path.endsWith('/firebase-auth.js')) return `from 'data:text/javascript,${encodeURIComponent(tokenStub).replace(/'/g, '%27')}'`;
    const target = new URL(path, url);
    if (path.endsWith('/welcome-email.js')) target.search = '?isolate=' + isolate;
    return `from '${target.href}'`;
  });
  return (await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'))).onRequest;
}
const middleware = () => loadEndpoint('../../api/_middleware.js');

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

// One request through the middleware, then every task it left for waitUntil
// (background work and the operation settlement). responded runs as soon as
// the HTTP response exists, before that work is awaited.
async function call(onRequest, env, token, { path = '/api/plan/me', method = 'GET', body, next, responded } = {}) {
  const waits = [];
  const headers = { Authorization: 'Bearer ' + token };
  if (body) headers['Content-Type'] = 'application/json';
  const context = {
    env, data: {}, waitUntil: promise => { waits.push(promise); },
    request: new Request('https://qa.jobhackai.io' + path, { method, headers, body: body ? JSON.stringify(body) : undefined })
  };
  context.next = next ? () => next(context) : async () => new Response('handled');
  const response = await onRequest(context);
  responded?.(response);
  for (let done = 0; done < waits.length;) await Promise.allSettled(waits.slice(done, done = waits.length));
  return response;
}

function captureLogs(t) {
  const lines = [], original = { log: console.log, info: console.info, warn: console.warn, error: console.error };
  for (const level of Object.keys(original)) {
    console[level] = (...args) => lines.push(args.map(arg => typeof arg === 'string' ? arg : JSON.stringify(arg)).join(' '));
  }
  t.after(() => Object.assign(console, original));
  return {
    all: () => [...lines],
    welcome: () => lines.filter(line => line.startsWith('[WELCOME-EMAIL]')),
    clear: () => { lines.length = 0; }
  };
}

// No log line may carry a UID or an address of the test's accounts.
function assertNoIdentity(lines) {
  const secrets = Object.values(globalThis.__welcomeTokens ?? {}).flatMap(({ uid, payload }) => [uid, payload.email]);
  for (const line of lines) {
    for (const secret of secrets) assert.ok(!line.includes(secret), 'a log line carries a UID or an address');
    if (line.startsWith('[WELCOME-EMAIL]')) assert.ok(!line.includes('@'));
  }
}

function recordTimeouts(t) {
  const original = AbortSignal.timeout, values = [];
  AbortSignal.timeout = ms => { values.push(ms); return original.call(AbortSignal, ms); };
  t.after(() => { AbortSignal.timeout = original; });
  return values;
}

const verified = (uid, email, provider = 'google.com') => ({ uid, payload: { email, email_verified: true, firebase: { sign_in_provider: provider } } });

test('eligibility: a verified address, or a LinkedIn sign in whose token has no verification claim', () => {
  const linkedin = { sign_in_provider: 'oidc.linkedin.com' };
  assert.equal(isWelcomeEmailEligible({ email: 'person@example.test', email_verified: true }), true);
  assert.equal(isWelcomeEmailEligible({ email: 'person@example.test', email_verified: false }), false);
  assert.equal(isWelcomeEmailEligible({ email: 'person@example.test', email_verified: 'true' }), false);
  assert.equal(isWelcomeEmailEligible({ email: 'person@example.test' }), false);
  assert.equal(isWelcomeEmailEligible({ email: 'person@example.test', firebase: { sign_in_provider: 'password' } }), false);
  assert.equal(isWelcomeEmailEligible({ email: 'person@example.test', firebase: linkedin }), true);
  assert.equal(isWelcomeEmailEligible({ email: 'person@example.test', email_verified: null, firebase: linkedin }), true);
  assert.equal(isWelcomeEmailEligible({ email: 'person@example.test', email_verified: false, firebase: linkedin }), false);
  assert.equal(isWelcomeEmailEligible({ email_verified: true }), false);
  assert.equal(isWelcomeEmailEligible({ email: 'not an address', email_verified: true }), false);
  for (const payload of [null, undefined, 'token', []]) assert.equal(isWelcomeEmailEligible(payload), false);
});

// The deletion request (api/user/delete.js) reads the same rule to decide
// whether its completion notice may go to the address: one rule, two uses.
test('the shared address rule: a present claim decides, an absent one counts only for LinkedIn', () => {
  const linkedin = { sign_in_provider: 'oidc.linkedin.com' };
  for (const [payload, expected] of [
    [{ email_verified: true }, true],
    [{ email_verified: false }, false],
    [{ email_verified: 'true' }, false],
    [{}, false],
    [{ firebase: { sign_in_provider: 'password' } }, false],
    [{ firebase: { sign_in_provider: 'google.com' } }, false],
    [{ firebase: linkedin }, true],
    [{ email_verified: null, firebase: linkedin }, true],
    [{ email_verified: false, firebase: linkedin }, false],
    [null, false], [undefined, false], ['token', false]
  ]) {
    assert.equal(isTokenAddressVerified(payload), expected, JSON.stringify(payload));
    // The welcome email adds only the address check to the same rule.
    if (payload && typeof payload === 'object') {
      assert.equal(isWelcomeEmailEligible({ ...payload, email: 'person@example.test' }), expected, JSON.stringify(payload));
    }
  }
});

test('the kill switch is off unless WELCOME_EMAIL_ENABLED is exactly "true"', () => {
  assert.equal(welcomeEmailEnabled({ WELCOME_EMAIL_ENABLED: 'true' }), true);
  for (const value of [undefined, '', 'false', 'TRUE', ' true', '1', true]) {
    assert.equal(welcomeEmailEnabled({ WELCOME_EMAIL_ENABLED: value }), false, String(value));
  }
  assert.equal(welcomeEmailEnabled(undefined), false);
});

test('migration 037 marks every existing record and records the cutoff; its backfill can run again', async t => {
  const db = sqliteD1(); t.after(() => db.close());
  db.exec(dbFile('schema.sql'));
  db.exec(dbFile('migrations/019_add_terms_acceptance.sql'));
  db.exec(dbFile('migrations/028_account_deletion_recovery.sql'));
  db.exec("INSERT INTO users (auth_id, email) VALUES ('existing-uid', 'existing@example.test'), ('blank-uid', NULL)");
  assert.equal(MIGRATION_037[0], 'ALTER TABLE users ADD COLUMN welcome_email_sent_at TEXT');
  assert.match(MIGRATION_037[1], /^UPDATE users SET welcome_email_sent_at ?= ?'backfill-037' WHERE welcome_email_sent_at IS NULL$/);
  const started = Date.now();
  for (const statement of MIGRATION_037) db.exec(statement);
  const markers = async () => (await db.prepare('SELECT auth_id, welcome_email_sent_at AS marker FROM users ORDER BY id').all()).results;
  const cutoff = async () => Date.parse(await db.prepare('SELECT existing_before FROM welcome_email_cutoff WHERE id = 1').first('existing_before'));
  assert.deepEqual(await markers(), [{ auth_id: 'existing-uid', marker: 'backfill-037' }, { auth_id: 'blank-uid', marker: 'backfill-037' }]);
  const first = await cutoff();
  assert.ok(first >= started - 2000 && first <= Date.now() + 2000, 'the cutoff is the moment the backfill ran');

  // Records created afterwards start due. Running everything after the ALTER
  // again marks them too, moves the cutoff forward and keeps a sent marker.
  db.exec("INSERT INTO users (auth_id, email) VALUES ('later-uid', 'later@example.test'), ('sent-uid', 'sent@example.test')");
  db.exec("UPDATE users SET welcome_email_sent_at = '2026-12-05T10:00:00.000Z' WHERE auth_id = 'sent-uid'");
  assert.equal((await markers())[2].marker, null);
  for (const statement of MIGRATION_037.slice(1)) db.exec(statement);
  assert.deepEqual((await markers()).map(row => row.marker), ['backfill-037', 'backfill-037', 'backfill-037', '2026-12-05T10:00:00.000Z']);
  assert.ok(await cutoff() >= first);
  assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM welcome_email_cutoff').first('n'), 1);
});

test('the identity read carries the welcome marker only when asked, and survives a missing column', async t => {
  const old = setup(t, { stage: 'none' });
  assert.deepEqual(await ensureUserIdentity(old.env, 'first-uid', 'first@example.test'), { outcome: 'created' });
  assert.deepEqual(await ensureUserIdentity(old.env, 'first-uid', 'first@example.test', { welcomeEmail: true }),
    { outcome: 'present', welcomeEmail: 'unknown' });
  assert.deepEqual(await ensureUserIdentity(old.env, 'second-uid', 'second@example.test', { welcomeEmail: true }),
    { outcome: 'created', welcomeEmail: 'unknown' });
  assert.equal(await old.count(), 2);

  const f = setup(t);
  assert.deepEqual(await ensureUserIdentity(f.env, 'new-uid', 'new@example.test', { welcomeEmail: true }), { outcome: 'created', welcomeEmail: 'due' });
  assert.deepEqual(await ensureUserIdentity(f.env, 'new-uid', 'new@example.test', { welcomeEmail: true }), { outcome: 'present', welcomeEmail: 'due' });
  f.db.exec(`INSERT INTO users (auth_id, email, welcome_email_sent_at) VALUES
    ('welcomed-uid', 'welcomed@example.test', '2026-12-05T10:00:00.000Z'), ('blank-uid', NULL, 'backfill-037')`);
  assert.deepEqual(await ensureUserIdentity(f.env, 'welcomed-uid', 'welcomed@example.test', { welcomeEmail: true }),
    { outcome: 'present', welcomeEmail: 'done' });
  assert.deepEqual(await ensureUserIdentity(f.env, 'blank-uid', 'blank@example.test', { welcomeEmail: true }),
    { outcome: 'email_filled', welcomeEmail: 'done' });
  assert.deepEqual(await ensureUserIdentity(f.env, 'welcomed-uid', 'welcomed@example.test'), { outcome: 'present' });
  f.db.exec("INSERT INTO deleted_auth_ids (auth_id) VALUES ('gone-uid')");
  assert.deepEqual(await ensureUserIdentity(f.env, 'gone-uid', 'gone@example.test', { welcomeEmail: true }), { outcome: 'blocked_by_deletion' });

  // Any other failure still reaches the caller.
  const g = setup(t); g.db.exec('DROP TABLE deleted_auth_ids');
  await assert.rejects(ensureUserIdentity(g.env, 'owner-uid', 'owner@example.test', { welcomeEmail: true }), /no such table/);
});

test('an email signup is welcomed once, at its first verified request, and never again in that environment', async t => {
  const f = setup(t); const logs = captureLogs(t); const timeouts = recordTimeouts(t); const onRequest = await middleware();
  globalThis.__welcomeTokens = {
    unverified: { uid: 'email-signup-uid', payload: { email: 'registrant@example.test', email_verified: false, firebase: { sign_in_provider: 'password' } } },
    verified: verified('email-signup-uid', 'registrant@example.test', 'password')
  };
  const before = await f.during(async () => {
    await call(onRequest, f.env, 'unverified');
    await call(onRequest, f.env, 'unverified', { path: '/api/cookie-consent' });
  });
  assert.equal((await f.user('email-signup-uid')).email, 'registrant@example.test', 'the record exists before verification');
  assert.deepEqual(f.calls, []);
  assert.equal(await f.marker('email-signup-uid'), null);
  assert.ok(!before.some(text => text.includes('welcome_email')), 'an unverified request neither reads nor claims the marker');

  const response = await call(onRequest, f.env, 'verified');
  assert.equal(response.status, 200);
  assert.deepEqual(f.calls, ['oauth', 'lookup', 'resend']);
  const [email] = f.emails;
  assert.equal(email.headers.get('Idempotency-Key'), welcomeKey('fixture', 'email-signup-uid'));
  assert.equal(email.headers.get('Authorization'), 'Bearer re_fixture');
  assert.deepEqual(email.body.to, ['registrant@example.test']);
  assert.equal(email.body.from, 'JobHackAI <noreply@jobhackai.io>');
  assert.equal(email.body.subject, 'Welcome to JobHackAI');
  assert.match(email.body.html, /href="https:\/\/qa\.jobhackai\.io\/login"/);
  assert.ok(email.signal instanceof AbortSignal);
  assert.deepEqual(timeouts, [4000, 4000, 10000], 'token exchange, lookup and send stay inside the background budget');
  assert.match(await f.marker('email-signup-uid'), TIMESTAMP);
  assert.equal(await f.claim('email-signup-uid'), 'finished');

  // A welcomed account costs no query that the switch adds, and gets nothing more.
  const on = await f.during(() => call(onRequest, f.env, 'verified'));
  const off = await f.during(() => call(onRequest, { ...f.env, WELCOME_EMAIL_ENABLED: 'false' }, 'verified'));
  await call(onRequest, f.env, 'verified', { path: '/api/cookie-consent' });
  assert.equal(on.length, off.length);
  assert.ok(!on.some(text => text.includes('welcome_email_cutoff') || text.startsWith('UPDATE users SET welcome_email_sent_at')));
  assert.equal(f.emails.length, 1);
  assert.deepEqual(logs.welcome(), ['[WELCOME-EMAIL] {"outcome":"sent","status":200}']);
  assertNoIdentity(logs.all());
});

test('concurrent first requests of a Google signup send one welcome email', async t => {
  const f = setup(t); const logs = captureLogs(t); const onRequest = await middleware();
  globalThis.__welcomeTokens = { google: verified('google-uid', 'New.Person@Example.test') };
  // Hold each claim until both requests reach it: both read the account as due.
  let arrivals = 0, bothArrived;
  const ready = new Promise(resolve => { bothArrived = resolve; });
  f.hooks.claim = async () => {
    if (++arrivals === 2) bothArrived();
    await Promise.race([ready, new Promise(resolve => setTimeout(resolve, 5000).unref())]);
  };
  const responses = await Promise.all([
    call(onRequest, f.env, 'google'),
    call(onRequest, f.env, 'google', { path: '/api/cookie-consent' })
  ]);
  assert.deepEqual(responses.map(response => response.status), [200, 200]);
  assert.equal(arrivals, 2, 'both requests attempted the claim');
  assert.equal(await f.count(), 1);
  assert.deepEqual(f.emails.map(email => email.body.to), [['New.Person@Example.test']]);
  assert.match(await f.marker('google-uid'), TIMESTAMP);
  assert.deepEqual(logs.welcome().sort(), ['[WELCOME-EMAIL] {"outcome":"not_claimed"}', '[WELCOME-EMAIL] {"outcome":"sent","status":200}']);
  assertNoIdentity(logs.all());
});

test('a LinkedIn sign in is welcomed without the verification claim; a false claim never is', async t => {
  const f = setup(t); const logs = captureLogs(t); const onRequest = await middleware();
  globalThis.__welcomeTokens = {
    linkedin: { uid: 'linkedin-uid', payload: { email: 'member@example.test', firebase: { sign_in_provider: 'oidc.linkedin.com' } } },
    refused: { uid: 'linkedin-false-uid', payload: { email: 'member.two@example.test', email_verified: false, firebase: { sign_in_provider: 'oidc.linkedin.com' } } },
    password: { uid: 'password-uid', payload: { email: 'password@example.test', firebase: { sign_in_provider: 'password' } } }
  };
  for (const token of ['linkedin', 'refused', 'password', 'linkedin']) await call(onRequest, f.env, token);
  assert.deepEqual(f.emails.map(email => email.body.to), [['member@example.test']]);
  assert.match(await f.marker('linkedin-uid'), TIMESTAMP);
  assert.equal(await f.marker('linkedin-false-uid'), null);
  assert.equal(await f.marker('password-uid'), null);
  assertNoIdentity(logs.all());
});

test('with the switch off nothing is read or sent; turning it on welcomes due accounts unless the backfill ran again', async t => {
  const f = setup(t); const logs = captureLogs(t); const onRequest = await middleware();
  globalThis.__welcomeTokens = { first: verified('switch-uid', 'switch@example.test'), second: verified('later-uid', 'later@example.test') };
  const off = { ...f.env }; delete off.WELCOME_EMAIL_ENABLED;
  const seen = await f.during(() => call(onRequest, off, 'first'));
  assert.equal(await f.count(), 1);
  assert.ok(!seen.some(text => text.includes('welcome_email')), 'with the switch off the marker is not even read');
  // The sender itself checks the switch too: nothing read, claimed or logged.
  const direct = await f.during(async () => {
    assert.equal(await sendWelcomeEmail(off, { uid: 'switch-uid', email: 'switch@example.test' }), 'disabled');
  });
  assert.deepEqual(direct, []);
  assert.deepEqual(f.calls, []);
  assert.equal(await f.marker('switch-uid'), null);
  assert.deepEqual(logs.welcome(), []);

  // The next deployment with the switch on welcomes the account created meanwhile...
  await call(onRequest, f.env, 'first');
  assert.equal(f.emails.length, 1);
  // ...unless the operator ran the backfill again before turning it on.
  await call(onRequest, off, 'second');
  for (const statement of MIGRATION_037.slice(1)) f.db.exec(statement);
  await call(onRequest, f.env, 'second');
  assert.equal(f.emails.length, 1);
  assert.equal(await f.marker('later-uid'), 'backfill-037');
  assertNoIdentity(logs.all());
});

test('a request Resend rejects (400 or 422) is marked rejected and never retried', async t => {
  const f = setup(t); const logs = captureLogs(t); const onRequest = await middleware();
  globalThis.__welcomeTokens = { first: verified('rejected-400-uid', 'first@example.test'), second: verified('rejected-422-uid', 'second@example.test') };
  for (const [token, status] of [['first', 400], ['second', 422]]) {
    // The provider body names the address: it must never reach a log.
    f.resend = email => Response.json({ statusCode: status, name: 'validation_error', message: `Invalid to field: ${email.body.to[0]}` }, { status });
    await call(onRequest, f.env, token);
    await call(onRequest, f.env, token);
  }
  assert.equal(f.emails.length, 2, 'one attempt each');
  assert.equal(await f.marker('rejected-400-uid'), 'rejected');
  assert.equal(await f.marker('rejected-422-uid'), 'rejected');
  assert.deepEqual(logs.welcome(), [
    '[WELCOME-EMAIL] {"outcome":"rejected","status":400,"marker":"rejected"}',
    '[WELCOME-EMAIL] {"outcome":"rejected","status":422,"marker":"rejected"}'
  ]);
  assertNoIdentity(logs.all());
});

test('a refused API key (401 or 403) releases the claim and pauses the isolate; a later attempt sends once', async t => {
  const f = setup(t); const logs = captureLogs(t);
  globalThis.__welcomeTokens = { google: verified('refused-uid', 'refused@example.test') };
  for (const status of [401, 403]) {
    const onRequest = await middleware();
    f.resend = () => Response.json({ statusCode: status, message: 'The API key is invalid' }, { status });
    await call(onRequest, f.env, 'google');
    assert.equal(await f.marker('refused-uid'), null, 'released: nothing was sent');
    const attempts = f.emails.length;
    await call(onRequest, f.env, 'google');
    assert.equal(f.emails.length, attempts, 'this isolate pauses after a refused key');
  }
  f.resend = () => Response.json({ id: 'email-fixture' });
  await call(await middleware(), f.env, 'google');
  assert.equal(f.emails.length, 3);
  assert.equal(new Set(f.emails.map(email => email.headers.get('Idempotency-Key'))).size, 1, 'every attempt carries the same key');
  assert.match(await f.marker('refused-uid'), TIMESTAMP);
  assert.deepEqual(logs.welcome(), [
    '[WELCOME-EMAIL] {"outcome":"refused","status":401,"marker":"released"}',
    '[WELCOME-EMAIL] {"outcome":"refused","status":403,"marker":"released"}',
    '[WELCOME-EMAIL] {"outcome":"sent","status":200}'
  ]);
  assertNoIdentity(logs.all());
});

test('an ambiguous delivery keeps the claim: no second email, and deletion is never held', async t => {
  const f = setup(t); const logs = captureLogs(t); const onRequest = await middleware();
  const cases = [
    ['timeout', () => { throw new DOMException('The operation was aborted due to timeout', 'TimeoutError'); }],
    ['network', () => { throw new TypeError('fetch failed'); }],
    ['conflict', () => Response.json({ message: 'concurrent idempotent request' }, { status: 409 })],
    ['limited', () => Response.json({ message: 'too many requests' }, { status: 429 })],
    ['server', () => new Response('upstream failure', { status: 500 })],
    ['unavailable', () => new Response('maintenance', { status: 503 })],
    ['receipt', () => Response.json({})]
  ];
  globalThis.__welcomeTokens = Object.fromEntries(cases.map(([name]) => [name, verified(`${name}-uid`, `${name}@example.test`)]));
  for (const [name, reply] of cases) {
    f.resend = reply;
    await call(onRequest, f.env, name);
    await call(onRequest, f.env, name);
    assert.match(String(await f.marker(`${name}-uid`)), TIMESTAMP, name);
    assert.equal(await f.claim(`${name}-uid`), 'finished', name);
  }
  assert.equal(f.emails.length, cases.length, 'one attempt per account');
  assert.deepEqual(logs.welcome(), [
    '{"outcome":"ambiguous","reason":"timeout"}',
    '{"outcome":"ambiguous","reason":"network"}',
    '{"outcome":"ambiguous","status":409}',
    '{"outcome":"ambiguous","status":429}',
    '{"outcome":"ambiguous","status":500}',
    '{"outcome":"ambiguous","status":503}',
    '{"outcome":"ambiguous","status":200,"reason":"no_receipt"}'
  ].map(line => '[WELCOME-EMAIL] ' + line));
  assertNoIdentity(logs.all());
});

test('before migration 037 is complete nothing is sent and the identity sync still works', async t => {
  const logs = captureLogs(t);
  globalThis.__welcomeTokens = { google: verified('early-uid', 'early@example.test') };
  for (const stage of ['none', 'column', 'table']) {
    logs.clear();
    const f = setup(t, { stage }); const onRequest = await middleware();
    await call(onRequest, f.env, 'google');
    await call(onRequest, f.env, 'google', { path: '/api/cookie-consent' });
    assert.equal((await f.user('early-uid')).email, 'early@example.test', stage);
    assert.equal(await f.count(), 1, stage);
    assert.deepEqual(f.calls, [], stage);
    assert.equal(await f.claim('early-uid'), 'finished', stage);
    if (stage !== 'none') assert.equal(await f.marker('early-uid'), null, stage);
    assert.deepEqual(logs.all().filter(line => line.startsWith('[USER-SYNC]')), ['[USER-SYNC] {"outcome":"created","path":"/api/plan/me"}'], stage);
    assert.deepEqual(logs.welcome(), ['[WELCOME-EMAIL] {"outcome":"schema_outdated"}'], stage);
    assertNoIdentity(logs.all());
  }
});

test('a tombstoned account, a deletion begun mid request and a changed address get nothing', async t => {
  const f = setup(t); const logs = captureLogs(t); const onRequest = await middleware();
  globalThis.__welcomeTokens = {
    tombstoned: verified('tombstoned-uid', 'tombstoned@example.test'),
    changed: verified('changed-uid', 'new.address@example.test'),
    leaving: verified('leaving-uid', 'leaving@example.test')
  };
  f.db.exec("INSERT INTO users (auth_id, email) VALUES ('tombstoned-uid', 'tombstoned@example.test'), ('changed-uid', 'old.address@example.test')");
  f.db.exec("INSERT INTO deleted_auth_ids (auth_id) VALUES ('tombstoned-uid')");
  await call(onRequest, f.env, 'tombstoned');
  await call(onRequest, f.env, 'changed');
  // Deletion intent arrives after this request was admitted, right before its claim.
  f.hooks.claim = () => beginDeletionAdmission({ JOBHACKAI_DB: f.db }, { origin: 'user_request', uid: 'leaving-uid' });
  await call(onRequest, f.env, 'leaving');
  assert.deepEqual(f.calls, []);
  for (const uid of ['tombstoned-uid', 'changed-uid', 'leaving-uid']) assert.equal(await f.marker(uid), null, uid);
  assert.equal(await f.claim('leaving-uid'), 'finished', 'the admitted request settles, so deletion can proceed');
  assert.deepEqual(logs.welcome(), Array(3).fill('[WELCOME-EMAIL] {"outcome":"not_claimed"}'));
  assertNoIdentity(logs.all());
});

test('account deletion waits for a welcome email that is still being sent', async t => {
  const f = setup(t); const logs = captureLogs(t); const onRequest = await middleware();
  const deletion = { JOBHACKAI_DB: f.db };
  globalThis.__welcomeTokens = { google: verified('in-flight-uid', 'in.flight@example.test') };
  // Resend has the request and has not answered yet.
  const reached = deferred(), answer = deferred();
  f.resend = () => { reached.resolve(); return answer.promise; };
  let response = null;
  const request = call(onRequest, f.env, 'google', { responded: value => { response = value; } });
  try {
    await Promise.race([reached.promise, request]);
    assert.equal(f.emails.length, 1, 'the send reached Resend');
    assert.equal(response?.status, 200, 'the HTTP response does not wait for the send');
    assert.match(await f.marker('in-flight-uid'), TIMESTAMP);
    assert.equal(await f.claim('in-flight-uid'), 'active', 'the send holds the request\'s operation claim');
    await beginDeletionAdmission(deletion, { origin: 'user_request', uid: 'in-flight-uid' });
    await assert.rejects(assertDeletionOperationsFinished(deletion, 'in-flight-uid'), /deletion_operations_pending/);
  } finally {
    // Even after a failed assertion, finish the send inside this test.
    answer.resolve(Response.json({ id: 'email-fixture' }));
    await request;
  }
  assert.equal(await f.claim('in-flight-uid'), 'finished');
  assert.ok(await assertDeletionOperationsFinished(deletion, 'in-flight-uid'), 'deletion proceeds once the send has settled');
  assert.equal(f.emails.length, 1);
  assert.deepEqual(logs.welcome(), ['[WELCOME-EMAIL] {"outcome":"sent","status":200}']);
  assertNoIdentity(logs.all());
});

test('a deletion requested while the Firebase lookup runs sends nothing', async t => {
  const f = setup(t); const logs = captureLogs(t); const onRequest = await middleware();
  const deletion = { JOBHACKAI_DB: f.db };
  globalThis.__welcomeTokens = {
    leaving: verified('leaving-later-uid', 'leaving.later@example.test'),
    tombstoned: verified('tombstoned-later-uid', 'tombstoned.later@example.test')
  };
  // The claim is taken; then, while Firebase is looked up, the account owner
  // asks for deletion, or an older deletion path leaves only a tombstone.
  f.lookup = async uid => {
    if (uid === 'leaving-later-uid') await beginDeletionAdmission(deletion, { origin: 'user_request', uid });
    else f.db.exec(`INSERT INTO deleted_auth_ids (auth_id) VALUES ('${uid}')`);
    return Response.json({ users: [{ localId: uid, createdAt: CREATED_NEW }] });
  };
  await call(onRequest, f.env, 'leaving');
  await call(onRequest, f.env, 'tombstoned');
  assert.ok(!f.calls.includes('resend'), 'nothing reaches Resend');
  assert.deepEqual(f.emails, []);
  for (const uid of ['leaving-later-uid', 'tombstoned-later-uid']) {
    assert.match(await f.marker(uid), TIMESTAMP, 'the claim is kept, never released');
    assert.equal(await f.claim(uid), 'finished', uid);
  }
  assert.ok(await assertDeletionOperationsFinished(deletion, 'leaving-later-uid'), 'the deletion proceeds');
  assert.deepEqual(logs.welcome(), Array(2).fill('[WELCOME-EMAIL] {"outcome":"withdrawn"}'));
  assertNoIdentity(logs.all());
});

test('a recheck that fails on a database error sends nothing and keeps the claim', async t => {
  const f = setup(t); const logs = captureLogs(t); const onRequest = await middleware();
  globalThis.__welcomeTokens = { google: verified('recheck-uid', 'recheck@example.test') };
  // D1 fails after the claim, while Firebase is looked up.
  f.lookup = uid => {
    f.db.exec("CREATE TRIGGER deny_user_writes BEFORE UPDATE ON users BEGIN SELECT RAISE(ABORT, 'private storage outage'); END;");
    return Response.json({ users: [{ localId: uid, createdAt: CREATED_NEW }] });
  };
  await call(onRequest, f.env, 'google');
  assert.ok(!f.calls.includes('resend'), 'nothing reaches Resend');
  const claimed = await f.marker('recheck-uid');
  assert.match(claimed, TIMESTAMP, 'the claim is kept');
  assert.equal(await f.claim('recheck-uid'), 'finished');
  // Once D1 recovers, the kept claim still rules out a send.
  f.db.exec('DROP TRIGGER deny_user_writes');
  await call(onRequest, f.env, 'google');
  assert.deepEqual(f.emails, []);
  assert.equal(await f.marker('recheck-uid'), claimed);
  assert.deepEqual(logs.welcome(), ['[WELCOME-EMAIL] {"outcome":"recheck_failed"}']);
  assert.ok(!logs.all().some(line => line.includes('private storage outage')), 'no database detail is logged');
  assertNoIdentity(logs.all());
});

test("a throwing handler's error response does not wait for queued work", async t => {
  const f = setup(t); const logs = captureLogs(t); const onRequest = await middleware();
  const deletion = { JOBHACKAI_DB: f.db };
  globalThis.__welcomeTokens = { google: verified('throw-uid', 'throw@example.test') };
  // Resend has the request and has not answered yet.
  const reached = deferred(), answer = deferred();
  f.resend = () => { reached.resolve(); return answer.promise; };
  let response = null;
  const request = call(onRequest, f.env, 'google', {
    next: async () => { throw Error('private handler failure'); },
    responded: value => { response = value; }
  });
  try {
    await reached.promise;
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(response?.status, 503, 'the error response is out while the send is still pending');
    assert.ok(!(await response.text()).includes('private handler failure'));
    assert.equal(await f.claim('throw-uid'), 'active', 'the send still holds the operation claim');
    await beginDeletionAdmission(deletion, { origin: 'user_request', uid: 'throw-uid' });
    await assert.rejects(assertDeletionOperationsFinished(deletion, 'throw-uid'), /deletion_operations_pending/);
  } finally {
    answer.resolve(Response.json({ id: 'email-fixture' }));
    await request;
  }
  // The handler failed, so the claim settles uncertain, only after the send.
  assert.equal(await f.claim('throw-uid'), 'uncertain');
  assert.equal(f.emails.length, 1);
  assert.deepEqual(logs.welcome(), ['[WELCOME-EMAIL] {"outcome":"sent","status":200}']);
  assertNoIdentity(logs.all());
});

test('an account created in Firebase before migration 037 is never welcomed, even when its record is new', async t => {
  const f = setup(t); const logs = captureLogs(t); const onRequest = await middleware();
  globalThis.__welcomeTokens = { returning: verified('firebase-only-uid', 'returning@example.test') };
  f.created['firebase-only-uid'] = CREATED_BEFORE;
  await call(onRequest, f.env, 'returning');
  await call(onRequest, f.env, 'returning');
  assert.deepEqual(f.calls, ['oauth', 'lookup']);
  assert.equal(await f.marker('firebase-only-uid'), 'existing');
  assert.deepEqual(logs.welcome(), ['[WELCOME-EMAIL] {"outcome":"existing","marker":"existing"}']);
  assertNoIdentity(logs.all());
});

test('an inconclusive Firebase lookup sends nothing and leaves the account due', async t => {
  const f = setup(t); const logs = captureLogs(t);
  globalThis.__welcomeTokens = { google: verified('lookup-uid', 'lookup@example.test') };
  // Firebase unreachable: released, and this isolate pauses.
  let onRequest = await middleware();
  f.lookup = () => new Response('unavailable', { status: 503 });
  await call(onRequest, f.env, 'google');
  await call(onRequest, f.env, 'google');
  assert.deepEqual(f.calls, ['oauth', 'lookup']);
  assert.equal(await f.marker('lookup-uid'), null);
  // No such Firebase account: released without a pause.
  onRequest = await middleware();
  f.lookup = () => Response.json({});
  await call(onRequest, f.env, 'google');
  assert.equal(await f.marker('lookup-uid'), null);
  f.lookup = uid => Response.json({ users: [{ localId: uid, createdAt: CREATED_NEW }] });
  await call(onRequest, f.env, 'google');
  assert.equal(f.emails.length, 1);
  assert.deepEqual(logs.welcome(), [
    '[WELCOME-EMAIL] {"outcome":"lookup_failed","reason":"unavailable","marker":"released"}',
    '[WELCOME-EMAIL] {"outcome":"lookup_failed","reason":"not_found","marker":"released"}',
    '[WELCOME-EMAIL] {"outcome":"sent","status":200}'
  ]);
  assertNoIdentity(logs.all());
});

test('a Firebase account without a valid creation time is never treated as new', async t => {
  const f = setup(t); const logs = captureLogs(t);
  globalThis.__welcomeTokens = { google: verified('created-at-uid', 'created.at@example.test') };
  // No creation time, or one that is not whole epoch milliseconds, cannot
  // show the account is newer than the cutoff: the lookup failed.
  const answers = [
    uid => Response.json({ users: [{ localId: uid }] }),
    uid => Response.json({ users: [{ localId: uid, createdAt: '12.5' }] }),
    uid => Response.json({ users: [{ localId: uid, createdAt: null }] })
  ];
  for (const answer of answers) {
    const onRequest = await middleware();
    f.lookup = answer;
    f.calls.length = 0;
    await call(onRequest, f.env, 'google');
    await call(onRequest, f.env, 'google');
    assert.deepEqual(f.calls, ['oauth', 'lookup'], 'no send, and this isolate pauses as for an unreachable Firebase');
    assert.equal(await f.marker('created-at-uid'), null, 'released: the account stays due');
    assert.equal(await f.claim('created-at-uid'), 'finished');
  }
  assert.deepEqual(f.emails, []);
  // A later lookup with a valid creation time sends once.
  f.lookup = uid => Response.json({ users: [{ localId: uid, createdAt: CREATED_NEW }] });
  await call(await middleware(), f.env, 'google');
  assert.equal(f.emails.length, 1);
  assert.deepEqual(logs.welcome(), [
    ...Array(answers.length).fill('[WELCOME-EMAIL] {"outcome":"lookup_failed","reason":"invalid_response","marker":"released"}'),
    '[WELCOME-EMAIL] {"outcome":"sent","status":200}'
  ]);
  assertNoIdentity(logs.all());
});

test('an environment that is not fully configured claims and sends nothing', async t => {
  const f = setup(t); const logs = captureLogs(t);
  globalThis.__welcomeTokens = { google: verified('config-uid', 'config@example.test') };
  const broken = [
    { FRONTEND_URL: 'https://app.jobhackai.io' },
    { ENVIRONMENT: 'staging' },
    { RESEND_API_KEY: '' },
    { FIREBASE_SERVICE_ACCOUNT_JSON: undefined },
    { FIREBASE_SERVICE_ACCOUNT_JSON: 'not a service account' }
  ];
  for (const change of broken) {
    const onRequest = await middleware();
    await call(onRequest, { ...f.env, ...change }, 'google');
    await call(onRequest, { ...f.env, ...change }, 'google');
  }
  assert.deepEqual(f.calls, []);
  assert.equal(await f.marker('config-uid'), null);
  assert.deepEqual(logs.welcome(), Array(broken.length).fill('[WELCOME-EMAIL] {"outcome":"config_invalid"}'));
  assertNoIdentity(logs.all());
});

// Resend remembers an Idempotency-Key for 24 hours. Dev and QA payloads differ
// (each links its own frontend), so a repeated key is refused with 409.
function resendWithMemory() {
  const accepted = new Map();
  const reply = email => {
    const key = email.headers.get('Idempotency-Key');
    if (accepted.has(key)) {
      return Response.json({ name: 'invalid_idempotent_request', message: 'Same idempotency key used with a different request payload' }, { status: 409 });
    }
    accepted.set(key, email.body.to);
    return Response.json({ id: 'email-fixture' });
  };
  return { accepted, reply };
}

test('dev and QA send one Idempotency-Key for one Firebase account, though their records differ', async t => {
  const logs = captureLogs(t);
  globalThis.__welcomeTokens = { shared: verified('shared-uid', 'shared@example.test') };
  const dev = setup(t, { environment: 'dev' });
  // Another account came first in dev, so the two records get different ids.
  dev.db.exec("INSERT INTO users (auth_id, email, welcome_email_sent_at) VALUES ('earlier-uid', 'earlier@example.test', 'backfill-037')");
  await call(await middleware(), dev.env, 'shared');
  const qa = setup(t, { environment: 'qa' });
  await call(await middleware(), qa.env, 'shared');
  assert.notEqual((await dev.user('shared-uid')).id, (await qa.user('shared-uid')).id);
  const keys = [dev, qa].map(f => f.emails.map(email => email.headers.get('Idempotency-Key')));
  assert.deepEqual(keys, [[welcomeKey('fixture', 'shared-uid')], [welcomeKey('fixture', 'shared-uid')]]);
  // Each environment still links only its own frontend.
  assert.match(dev.emails[0].body.html, /href="https:\/\/dev\.jobhackai\.io\/login"/);
  assert.match(qa.emails[0].body.html, /href="https:\/\/qa\.jobhackai\.io\/login"/);
  assertNoIdentity(logs.all());
});

test('another Firebase project gives another key', async t => {
  const logs = captureLogs(t);
  globalThis.__welcomeTokens = { account: verified('same-uid', 'same@example.test') };
  const keys = [];
  // Same environment, same UID, same users.id: only the project differs.
  for (const project of ['fixture', 'fixture-other']) {
    const f = setup(t, { project });
    await call(await middleware(), f.env, 'account');
    assert.equal((await f.user('same-uid')).id, 1, project);
    keys.push(f.emails[0]?.headers.get('Idempotency-Key'));
  }
  assert.notEqual(keys[0], keys[1]);
  assert.deepEqual(keys, [welcomeKey('fixture', 'same-uid'), welcomeKey('fixture-other', 'same-uid')]);
  assertNoIdentity(logs.all());
});

test('the key carries neither the UID, the address nor users.id', async t => {
  const f = setup(t); const logs = captureLogs(t);
  globalThis.__welcomeTokens = { google: verified('private-uid-7f3a', 'private.person@example.test') };
  await call(await middleware(), f.env, 'google');
  const key = f.emails[0].headers.get('Idempotency-Key');
  const { id } = await f.user('private-uid-7f3a');
  assert.match(key, /^welcome\/fixture\/[0-9a-f]{64}$/);
  assert.equal(key, welcomeKey('fixture', 'private-uid-7f3a'));
  for (const value of ['private-uid-7f3a', 'private.person@example.test', 'private.person']) assert.ok(!key.includes(value), value);
  assert.ok(!key.split('/').includes(String(id)), 'users.id is not part of the key');
  assertNoIdentity(logs.all());
});

test('within 24 hours the second environment gets a 409: its claim is kept and nothing more is sent', async t => {
  const logs = captureLogs(t);
  globalThis.__welcomeTokens = { shared: verified('both-environments-uid', 'both@example.test') };
  const resend = resendWithMemory();
  const dev = setup(t, { environment: 'dev' }); dev.resend = resend.reply;
  await call(await middleware(), dev.env, 'shared');
  const qa = setup(t, { environment: 'qa' }); qa.resend = resend.reply;
  const onRequest = await middleware();
  await call(onRequest, qa.env, 'shared');
  await call(onRequest, qa.env, 'shared');
  assert.equal(resend.accepted.size, 1, 'one welcome email across dev and QA');
  assert.equal(qa.emails.length, 1, 'QA tried once and never again');
  assert.equal(qa.emails[0].headers.get('Idempotency-Key'), dev.emails[0].headers.get('Idempotency-Key'));
  assert.match(await qa.marker('both-environments-uid'), TIMESTAMP, 'the 409 keeps the claim');
  assert.equal(await qa.claim('both-environments-uid'), 'finished');
  assert.deepEqual(logs.welcome(), [
    '[WELCOME-EMAIL] {"outcome":"sent","status":200}',
    '[WELCOME-EMAIL] {"outcome":"ambiguous","status":409}'
  ]);
  assertNoIdentity(logs.all());
});

test('a missing Firebase project id sends nothing and leaves the account due', async t => {
  const f = setup(t); const logs = captureLogs(t);
  globalThis.__welcomeTokens = { google: verified('no-project-uid', 'no.project@example.test') };
  const missing = [undefined, '', '  '];
  for (const value of missing) {
    const onRequest = await middleware();
    const env = { ...f.env, FIREBASE_PROJECT_ID: value };
    await call(onRequest, env, 'google');
    await call(onRequest, env, 'google');
    assert.equal(await f.marker('no-project-uid'), null, String(value));
    assert.equal(await f.claim('no-project-uid'), 'finished', String(value));
  }
  // The sender itself refuses too, before it claims anything.
  assert.equal(await sendWelcomeEmail({ ...f.env, FIREBASE_PROJECT_ID: '' }, { uid: 'no-project-uid', email: 'no.project@example.test' }), 'config_invalid');
  assert.equal(await f.marker('no-project-uid'), null);
  assert.deepEqual(f.calls, []);
  assert.deepEqual(logs.welcome(), Array(missing.length + 1).fill('[WELCOME-EMAIL] {"outcome":"config_invalid","reason":"project_id_missing"}'));
  assertNoIdentity(logs.all());
});

test('checkout sends no welcome email of its own', async t => {
  const f = setup(t); const logs = captureLogs(t);
  const onRequest = await middleware();
  const checkout = await loadEndpoint('../../api/stripe-checkout.js');
  globalThis.__welcomeTokens = {
    buyer: verified('buyer-uid', 'Buyer@Example.test'),
    pending: { uid: 'pending-buyer-uid', payload: { email: 'pending@example.test', email_verified: false, firebase: { sign_in_provider: 'password' } } }
  };
  f.stripe = url => {
    if (url.startsWith('https://api.stripe.com/v1/customers?')) return Response.json({ data: [], has_more: false });
    if (url === 'https://api.stripe.com/v1/customers') return Response.json({ id: 'cus_fixture' });
    if (url.startsWith('https://api.stripe.com/v1/subscriptions?')) return Response.json({ data: [], has_more: false });
    if (url === 'https://api.stripe.com/v1/checkout/sessions') return Response.json({ id: 'cs_fixture', url: 'https://checkout.stripe.com/c/fixture' });
    return null;
  };
  const env = { ...f.env, STRIPE_SECRET_KEY: 'sk_test_fixture', STRIPE_PRICE_MONTHLY: 'price_fixture' };
  const buy = async (environment, token) => {
    const response = await call(onRequest, environment, token,
      { path: '/api/stripe-checkout', method: 'POST', body: { plan: 'monthly' }, next: context => checkout(context) });
    assert.equal(response.status, 200, await response.clone().text());
  };
  // A first request that is a checkout: unverified, or with the switch off.
  await buy(env, 'pending');
  await buy({ ...env, WELCOME_EMAIL_ENABLED: 'false' }, 'buyer');
  assert.deepEqual(f.emails, []);
  // With the switch on, the verified buyer is welcomed once, by the middleware.
  await buy(env, 'buyer');
  await buy(env, 'buyer');
  assert.deepEqual(f.emails.map(email => email.body.to), [['Buyer@Example.test']]);
  assert.equal(f.emails[0].headers.get('Idempotency-Key'), welcomeKey('fixture', 'buyer-uid'));
  assert.deepEqual(logs.welcome(), ['[WELCOME-EMAIL] {"outcome":"sent","status":200}']);
  // Only the lines this path owns: the billing helpers keep their own logging.
  assertNoIdentity(logs.all().filter(line => /^\[(WELCOME-EMAIL|EMAIL|USER-SYNC)\]/.test(line)));
});

test('the shared email sender never logs the recipient address', async t => {
  const logs = captureLogs(t);
  const original = globalThis.fetch; t.after(() => { globalThis.fetch = original; });
  const replies = [
    () => Response.json({ id: 'email-fixture' }),
    () => Response.json({ statusCode: 403, message: 'You can only send testing emails to your own email address (owner@example.test).' }, { status: 403 }),
    () => new Response('rejected recipient@example.test', { status: 500 }),
    () => { throw new TypeError('connection to recipient@example.test failed'); }
  ];
  const results = [];
  for (const reply of replies) {
    globalThis.fetch = async () => reply();
    results.push(await sendEmail({ RESEND_API_KEY: 're_fixture' }, { to: 'recipient@example.test', subject: 'Fixture subject', html: '<p>fixture</p>' }));
  }
  assert.deepEqual(results.map(result => result.ok), [true, false, false, false]);
  for (const text of [...logs.all(), ...results.map(result => String(result.error ?? ''))]) {
    assert.ok(!text.includes('@example.test'), 'no address in a log line or a returned error');
  }
  assert.ok(logs.all().some(line => line.includes('Fixture subject') && line.includes('email-fixture')), 'still logs what was sent');
  assert.ok(results.slice(1).every(result => result.error), 'failures still carry their reason');
});

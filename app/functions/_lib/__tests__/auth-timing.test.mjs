import test from 'node:test';
import assert from 'node:assert/strict';
import { markSignInConfirmed, markSessionFound, markNavigation } from '../../../../js/auth-timing.js';

function tab({ broken = false } = {}) {
  const values = new Map();
  global.sessionStorage = broken
    ? { getItem() { throw new Error('storage unavailable'); }, setItem() { throw new Error('storage unavailable'); } }
    : { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value) };
  return () => JSON.parse(values.get('jha:auth-timing') ?? 'null');
}

test('a confirmed sign in records its flow, then only its first navigation, without the query string', () => {
  const mark = tab();
  markNavigation('/dashboard.html');
  assert.equal(mark(), null, 'a navigation with no sign in records nothing');
  markSignInConfirmed('email-login');
  assert.equal(mark().path, 'email-login');
  assert.equal(mark().navigateAt, null);
  markNavigation('/verify-email.html?email=private%40example.com');
  const first = mark();
  assert.equal(first.to, '/verify-email.html');
  assert.equal(JSON.stringify(first).includes('private'), false);
  assert.ok(first.navigateAt >= first.confirmedAt);
  markNavigation('/dashboard.html');
  assert.deepEqual(mark(), first);
  delete global.sessionStorage;
});

test('a session found on load never replaces a sign in still on its way to navigation', () => {
  const mark = tab();
  markSignInConfirmed('google-redirect');
  markSessionFound('already-signed-in');
  assert.equal(mark().path, 'google-redirect');
  markNavigation('/dashboard.html');
  markSessionFound('already-signed-in'); // A later visit to the login page.
  assert.equal(mark().path, 'already-signed-in');
  assert.equal(mark().navigateAt, null);
  delete global.sessionStorage;
});

test('a tab that cannot store the marks is left alone', () => {
  tab({ broken: true });
  markSignInConfirmed('email-login');
  markSessionFound('already-signed-in');
  markNavigation('/dashboard.html');
  delete global.sessionStorage;
});

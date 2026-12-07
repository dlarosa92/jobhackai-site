import test from 'node:test';
import assert from 'node:assert/strict';
import { markSignInConfirmed, markSessionFound, markNavigation } from '../../../../js/auth-timing.js';

function tab({ broken = false } = {}) {
  const values = new Map();
  global.sessionStorage = broken
    ? { getItem() { throw new Error('storage unavailable'); }, setItem() { throw new Error('storage unavailable'); } }
    : { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value) };
  const mark = () => JSON.parse(values.get('jha:auth-timing') ?? 'null');
  // The tab loads another page: what is stored now was written before it.
  mark.nextPageLoad = () => {
    const stored = mark();
    const shift = stored.confirmedAt - performance.timeOrigin + 60000;
    values.set('jha:auth-timing', JSON.stringify({ ...stored, confirmedAt: stored.confirmedAt - shift,
      navigateAt: stored.navigateAt == null ? null : stored.navigateAt - shift }));
  };
  return mark;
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
  mark.nextPageLoad(); // A later visit to the login page.
  markSessionFound('already-signed-in');
  assert.equal(mark().path, 'already-signed-in');
  assert.equal(mark().navigateAt, null);
  delete global.sessionStorage;
});

test('an auth notification that arrives after the page started to navigate leaves the sign in mark alone', () => {
  const mark = tab();
  markSignInConfirmed('email-login');
  markNavigation('/dashboard.html');
  const navigated = mark();
  // js/firebase-auth.js notifies the login page again once its plan lookup
  // answers; the page is already leaving.
  markSessionFound('already-signed-in');
  markNavigation('/dashboard.html');
  assert.deepEqual(mark(), navigated);
  delete global.sessionStorage;
});

test('a sign in that never navigated does not stretch the timing of a later visit', () => {
  const mark = tab();
  markSignInConfirmed('email-login'); // Confirmed, then the page stayed (a failed checkout, a closed tab).
  mark.nextPageLoad();
  markSessionFound('already-signed-in');
  markNavigation('/dashboard.html');
  const later = mark();
  assert.equal(later.path, 'already-signed-in');
  assert.ok(later.confirmedAt >= performance.timeOrigin, 'measured from this page load');
  assert.ok(later.navigateAt - later.confirmedAt < 1000);
  delete global.sessionStorage;
});

test('a tab that cannot store the marks is left alone', () => {
  tab({ broken: true });
  markSignInConfirmed('email-login');
  markSessionFound('already-signed-in');
  markNavigation('/dashboard.html');
  delete global.sessionStorage;
});

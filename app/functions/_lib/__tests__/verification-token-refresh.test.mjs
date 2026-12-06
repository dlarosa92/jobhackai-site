// After the verification link is applied, the cached Firebase ID token still
// says email_verified false until it expires. The action page must force one
// refresh before the next page's API requests, or the server cannot see the
// verified address the welcome email waits for. Runs the actual page script
// with Firebase and the DOM stubbed; no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

// The harness supplies every import.
const source = readFileSync(new URL('../../../../js/auth-action.js', import.meta.url), 'utf8').replace(/^import[^;]*;/gm, '');

function element() {
  const handlers = {};
  return { style: {}, textContent: '', disabled: false, value: '', handlers,
    addEventListener(type, handler) { handlers[type] = handler; }, setAttribute() {} };
}

function harness({ refresh = 'resolve', applyFails = false, plan = null } = {}) {
  const events = [];
  let now = 0, nextTimer = 1, timers = [], ready;
  const elements = new Map();
  const getElementById = id => { if (!elements.has(id)) elements.set(id, element()); return elements.get(id); };
  const values = new Map(plan ? [['selectedPlan', JSON.stringify({ planId: plan })]] : []);
  const storage = { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, String(value)), removeItem: key => values.delete(key) };
  const user = {
    email: 'registrant@example.test', emailVerified: true,
    reload: async () => { events.push('reload'); },
    getIdToken: force => {
      events.push(`getIdToken:${force === true}`);
      if (refresh === 'hang') return new Promise(() => {});
      if (refresh === 'reject') return Promise.reject(new Error('token endpoint unavailable'));
      return Promise.resolve('fixture-token');
    }
  };
  const auth = { currentUser: user, authStateReady: async () => { events.push('authStateReady'); } };
  const location = { search: '?mode=verifyEmail&oobCode=fixture-code', origin: 'https://qa.jobhackai.io', replace: url => events.push(`navigate:${url}`) };
  Object.defineProperty(location, 'href', { get: () => 'https://qa.jobhackai.io/auth/action' + location.search, set: url => events.push(`navigate:${url}`) });
  const context = {
    URLSearchParams, JSON, Date, Promise, Error,
    console: { log() {}, warn() {}, error() {} },
    document: { getElementById, addEventListener: (type, handler) => { if (type === 'DOMContentLoaded') ready = handler; } },
    window: { location, opener: null },
    localStorage: storage, sessionStorage: storage,
    BroadcastChannel: class { postMessage() {} close() {} },
    setTimeout: (callback, ms = 0) => { timers.push({ id: nextTimer, at: now + ms, callback }); return nextTimer++; },
    clearTimeout: id => { timers = timers.filter(timer => timer.id !== id); },
    fetch: async (url, init) => {
      events.push(`fetch:${url}:${init?.headers?.Authorization ?? ''}`);
      return { json: async () => ({ ok: true, url: 'https://checkout.stripe.com/c/fixture' }) };
    },
    initializeApp: () => ({}), getAuth: () => auth,
    applyActionCode: async () => {
      events.push('applyActionCode');
      if (applyFails) throw Object.assign(new Error('already used'), { code: 'auth/invalid-action-code' });
    },
    checkActionCode: async () => ({ data: { email: 'registrant@example.test' } }),
    verifyPasswordResetCode: async () => '', confirmPasswordReset: async () => {},
    firebaseConfig: {},
    authManager: { waitForAuthReady: async () => {}, getCurrentUser: () => user },
    createVerificationToolReturn: () => ({ destination: () => '/dashboard.html', carryTo: url => url })
  };
  context.window.JHA = undefined;
  vm.createContext(context);
  vm.runInContext(source, context);

  const settle = async () => { for (let i = 0; i < 50; i++) await new Promise(resolve => setImmediate(resolve)); };
  // Runs every timer due within `ms`, in order, letting promises settle between them.
  async function advance(ms) {
    const end = now + ms;
    for (;;) {
      await settle();
      const due = timers.filter(timer => timer.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      timers = timers.filter(timer => timer !== due);
      now = due.at;
      due.callback();
    }
    now = end;
    await settle();
  }
  return {
    events, element: getElementById, advance,
    start: async () => { ready(); await settle(); },
    navigations: () => events.filter(event => event.startsWith('navigate:'))
  };
}

function assertRefreshedBeforeNavigation(events, destination = 'navigate:/dashboard.html') {
  const refreshed = events.indexOf('getIdToken:true');
  const navigated = events.indexOf(destination);
  assert.ok(refreshed >= 0, 'the ID token was force refreshed');
  assert.ok(navigated > refreshed, 'navigation waited for the refreshed token');
}

test('a free plan verification refreshes the ID token before leaving the action page', async () => {
  const page = harness();
  await page.start();
  assert.deepEqual(page.events.slice(0, 2), ['applyActionCode', 'reload']);
  assert.ok(page.events.includes('getIdToken:true'), 'the refresh starts as soon as the link is applied');
  assert.deepEqual(page.navigations(), [], 'the page still shows its confirmation first');
  await page.advance(1200);
  assert.deepEqual(page.navigations(), ['navigate:/dashboard.html'], 'no added delay once the refresh is done');
  assertRefreshedBeforeNavigation(page.events);
  assert.equal(page.events.filter(event => event === 'getIdToken:true').length, 1);
});

test('the recovered verification path refreshes the token too', async () => {
  const page = harness({ applyFails: true });
  await page.start();
  await page.advance(1200);
  assert.deepEqual(page.navigations(), ['navigate:/dashboard.html']);
  assertRefreshedBeforeNavigation(page.events);
});

test('a slow refresh delays navigation by at most a moment and a failed one not at all', async () => {
  const slow = harness({ refresh: 'hang' });
  await slow.start();
  await slow.advance(1200);
  assert.deepEqual(slow.navigations(), [], 'waits briefly for the refreshed token');
  await slow.advance(1500);
  assert.deepEqual(slow.navigations(), ['navigate:/dashboard.html'], 'never blocks the user');

  const failed = harness({ refresh: 'reject' });
  await failed.start();
  await failed.advance(1200);
  assert.deepEqual(failed.navigations(), ['navigate:/dashboard.html']);
});

test('the dashboard button also leaves with the refreshed token', async () => {
  const page = harness();
  await page.start();
  await page.element('goToDashboardBtn').handlers.click({ preventDefault() {} });
  await page.advance(0);
  assert.deepEqual(page.navigations(), ['navigate:/dashboard.html']);
  assertRefreshedBeforeNavigation(page.events);
});

test('a paid plan already refreshes before checkout and is not slowed', async () => {
  const page = harness({ plan: 'monthly' });
  await page.start();
  await page.advance(1200);
  const checkout = page.events.findIndex(event => event.startsWith('fetch:/api/stripe-checkout:Bearer fixture-token'));
  assert.ok(checkout > page.events.indexOf('getIdToken:true'), 'checkout carries a refreshed token');
  assert.deepEqual(page.navigations(), ['navigate:https://checkout.stripe.com/c/fixture']);
});

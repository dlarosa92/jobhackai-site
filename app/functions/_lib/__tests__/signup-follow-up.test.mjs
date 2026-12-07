import test from 'node:test';
import assert from 'node:assert/strict';
import { holdSignupFollowUp, claimSignupFollowUp, runClaimedSignupFollowUp } from '../../../../js/signup-follow-up.js';

const KEY = 'jha:signup-follow-up';
function store({ writable = true, removable = true } = {}) {
  const values = new Map();
  return { values,
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => { if (!writable) throw new Error('storage full'); values.set(key, value); },
    removeItem: key => { if (!removable) throw new Error('storage locked'); values.delete(key); } };
}
function device({ local = store(), session = store() } = {}) {
  global.window = { ...(local ? { localStorage: local } : {}), ...(session ? { sessionStorage: session } : {}) };
  return { local, session };
}
const user = { uid: 'new-account', email: 'private@example.com' };

test('the note is kept on the device without the address, and the verify page takes it once', t => {
  t.after(() => { delete global.window; });
  const { local, session } = device();
  assert.equal(holdSignupFollowUp(user, { displayName: 'Private Name' }), true);
  assert.equal(local.values.size, 1);
  assert.equal(session.values.size, 0);
  assert.equal(local.values.get(KEY).includes('private@example.com'), false);
  assert.deepEqual(claimSignupFollowUp(user), { displayName: 'Private Name' });
  assert.equal(local.values.size, 0);
  // A reload, or a second tab: nothing left to do.
  assert.equal(claimSignupFollowUp(user), null);
});

test('a device without local storage keeps the note in the tab; one with no storage reports that it cannot', t => {
  t.after(() => { delete global.window; });
  const tabOnly = device({ local: store({ writable: false }) });
  assert.equal(holdSignupFollowUp(user, { displayName: 'A B' }), true);
  assert.equal(tabOnly.session.values.size, 1);
  assert.deepEqual(claimSignupFollowUp(user), { displayName: 'A B' });
  assert.equal(tabOnly.session.values.size, 0);

  device({ local: store({ writable: false }), session: store({ writable: false }) });
  assert.equal(holdSignupFollowUp(user, { displayName: 'A B' }), false, 'signUp then does the work itself');
  device({ local: null, session: null });
  assert.equal(holdSignupFollowUp(user, { displayName: 'A B' }), false);
  assert.equal(claimSignupFollowUp(user), null);
  assert.equal(holdSignupFollowUp(null, {}), false);
  assert.equal(claimSignupFollowUp(null), null);
});

test('a note for another account, an old, future or broken one is dropped and sends nothing', t => {
  t.after(() => { delete global.window; });
  const { local } = device();
  for (const value of [
    JSON.stringify({ uid: 'someone-else', displayName: 'X', at: Date.now() }),
    JSON.stringify({ uid: 'new-account', displayName: 'X', at: Date.now() - 25 * 60 * 60 * 1000 }),
    JSON.stringify({ uid: 'new-account', displayName: 'X', at: Date.now() + 60 * 1000 }),
    JSON.stringify({ uid: 'new-account', displayName: 'X' }),
    'not json'
  ]) {
    local.values.set(KEY, value);
    assert.equal(claimSignupFollowUp(user), null, value);
    assert.equal(local.values.size, 0, value);
  }
  local.values.set(KEY, JSON.stringify({ uid: 'new-account', displayName: { not: 'text' }, at: Date.now() }));
  assert.deepEqual(claimSignupFollowUp(user), { displayName: '' });
  holdSignupFollowUp(user, { displayName: 'x'.repeat(500) });
  assert.equal(claimSignupFollowUp(user).displayName.length, 200);
});

test('a note that cannot be removed is never used: it could send again on every load', t => {
  t.after(() => { delete global.window; });
  const local = store({ removable: false });
  device({ local });
  local.values.set(KEY, JSON.stringify({ uid: 'new-account', displayName: 'X', at: Date.now() }));
  assert.equal(claimSignupFollowUp(user), null);
});

test('the verify page takes the note before any work starts, so two loads send one email', async t => {
  t.after(() => { delete global.window; });
  const { local } = device();
  holdSignupFollowUp(user, { displayName: 'New Person' });
  const steps = [];
  let finish;
  const complete = (account, note) => {
    steps.push(['complete', account.uid, note.displayName, local.values.size]);
    return new Promise(resolve => { finish = resolve; });
  };
  const ui = label => ({ onStart: () => steps.push([label, 'start']), onDone: sent => steps.push([label, 'done', sent]) });
  const first = runClaimedSignupFollowUp(user, complete, ui('first'));
  // Still sending when the page is reloaded or a second tab opens.
  assert.equal(await runClaimedSignupFollowUp(user, complete, ui('second')), null);
  assert.deepEqual(steps, [['first', 'start'], ['complete', 'new-account', 'New Person', 0]]);
  finish(true);
  assert.equal(await first, true);
  assert.deepEqual(steps.slice(2), [['first', 'done', true]]);
});

test('a send that fails or throws reports false, once, and is not retried automatically', async t => {
  t.after(() => { delete global.window; });
  device();
  for (const complete of [async () => false, async () => { throw new Error('offline'); }, async () => 'yes']) {
    holdSignupFollowUp(user, { displayName: '' });
    const done = [];
    assert.equal(await runClaimedSignupFollowUp(user, complete, { onDone: sent => done.push(sent) }), false);
    assert.deepEqual(done, [false]);
    assert.equal(await runClaimedSignupFollowUp(user, complete, { onDone: sent => done.push(sent) }), null);
  }
  // A page whose status area throws still sends the email.
  holdSignupFollowUp(user, { displayName: '' });
  assert.equal(await runClaimedSignupFollowUp(user, async () => true, { onStart() { throw new Error('ui'); }, onDone() { throw new Error('ui'); } }), true);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { holdSignupFollowUp, claimSignupFollowUp, runClaimedSignupFollowUp } from '../../../../js/signup-follow-up.js';

const KEY = 'jha:signup-follow-up';
function store({ writable = true, removable = true } = {}) {
  const values = new Map();
  const state = { writable, removable };
  return { values, state,
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => { if (!state.writable) throw new Error('storage full'); values.set(key, value); },
    removeItem: key => { if (!state.removable) throw new Error('storage locked'); values.delete(key); } };
}
// A device: what stays after the tab closes (local) and the tab itself (session).
function device({ local = store(), session = store() } = {}) {
  global.window = { ...(local ? { localStorage: local } : {}), ...(session ? { sessionStorage: session } : {}) };
  return { local, session };
}
const user = { uid: 'new-account', email: 'private@example.com' };
const stored = session => JSON.parse(session.values.get(KEY));

test('the note stays in the tab, never on the device, and holds no address', t => {
  t.after(() => { delete global.window; });
  const { local, session } = device();
  assert.equal(holdSignupFollowUp(user, { displayName: 'Private Name' }), true);
  assert.equal(local.values.size, 0, 'a name is never left on the device');
  assert.equal(session.values.size, 1);
  assert.equal(session.values.get(KEY).includes('private@example.com'), false);
  assert.deepEqual(claimSignupFollowUp(user), { displayName: 'Private Name', interrupted: false });
});

test('a tab that cannot keep the note reports it, so signUp does the work itself', t => {
  t.after(() => { delete global.window; });
  device({ session: store({ writable: false }) });
  assert.equal(holdSignupFollowUp(user, { displayName: 'A B' }), false);
  assert.equal(claimSignupFollowUp(user), null);
  device({ session: null });
  assert.equal(holdSignupFollowUp(user, { displayName: 'A B' }), false, 'device storage is not a substitute');
  assert.equal(claimSignupFollowUp(user), null);
  device();
  assert.equal(holdSignupFollowUp(null, {}), false);
  assert.equal(claimSignupFollowUp(null), null);
});

test('a note for another account, an old, future or broken one is dropped and sends nothing', async t => {
  t.after(() => { delete global.window; });
  const now = Date.now();
  for (const raw of [
    JSON.stringify({ uid: 'someone-else', displayName: 'X', at: now }),
    JSON.stringify({ uid: user.uid, displayName: 'X', at: now - 25 * 60 * 60 * 1000 }),
    JSON.stringify({ uid: user.uid, displayName: 'X', at: now + 60 * 1000 }),
    JSON.stringify({ uid: user.uid, displayName: 'X' }),
    'not json'
  ]) {
    const { session } = device();
    session.values.set(KEY, raw);
    const calls = [];
    assert.equal(await runClaimedSignupFollowUp(user, async () => { calls.push('complete'); return true; },
      { onStart: () => calls.push('start'), onDone: () => calls.push('done'), onInterrupted: () => calls.push('interrupted') }), null);
    assert.deepEqual(calls, []);
    assert.equal(session.values.size, 0);
  }
});

test('the note is marked as started before the work and removed after it; a reload while it runs sends nothing more', async t => {
  t.after(() => { delete global.window; });
  const { session } = device();
  holdSignupFollowUp(user, { displayName: 'New Person' });
  const events = [];
  let finish;
  const first = runClaimedSignupFollowUp(user, (account, note) => {
    events.push(['complete', account.uid, note.displayName, note.nameOnly, typeof stored(session).startedAt]);
    return new Promise(resolve => { finish = resolve; });
  }, { onStart: () => events.push(['start']), onDone: outcome => events.push(['done', outcome]) });
  await Promise.resolve();
  assert.deepEqual(events, [['start'], ['complete', 'new-account', 'New Person', false, 'number']]);

  // The page is reloaded (or left with Back) before the email request ends.
  const reload = [];
  assert.equal(await runClaimedSignupFollowUp(user, async (account, note) => { reload.push(['complete', note.displayName, note.nameOnly]); return true; },
    { onStart: () => reload.push(['start']), onDone: () => reload.push(['done']), onInterrupted: () => reload.push(['interrupted']) }), 'interrupted');
  assert.deepEqual(reload, [['interrupted'], ['complete', 'New Person', true]], 'the name is set again; no second email');
  assert.equal(session.values.size, 0);
  // A further reload has nothing to go on.
  assert.equal(await runClaimedSignupFollowUp(user, async () => { throw new Error('must not run'); }), null);

  finish(true);
  assert.equal(await first, true);
  assert.deepEqual(events.at(-1), ['done', true]);
});

test('the page hears what happened: sent, not sent, or no answer in time', async t => {
  t.after(() => { delete global.window; });
  for (const [reported, outcome] of [[true, true], [false, false], ['unknown', 'unknown'], [undefined, false], ['yes', false]]) {
    const { session } = device();
    holdSignupFollowUp(user, { displayName: 'A B' });
    const seen = [];
    assert.equal(await runClaimedSignupFollowUp(user, async () => reported, { onDone: value => seen.push(value) }), outcome);
    assert.deepEqual(seen, [outcome]);
    assert.equal(session.values.size, 0, 'finished work leaves no note');
  }
  const { session } = device();
  holdSignupFollowUp(user, { displayName: 'A B' });
  const seen = [];
  assert.equal(await runClaimedSignupFollowUp(user, async () => { throw new Error('offline'); },
    { onStart: () => { throw new Error('page code'); }, onDone: value => { seen.push(value); throw new Error('page code'); } }), false);
  assert.deepEqual(seen, [false]);
  assert.equal(session.values.size, 0);
});

test('a note that can be neither marked nor removed is never acted on', async t => {
  t.after(() => { delete global.window; });
  const { session } = device();
  holdSignupFollowUp(user, { displayName: 'A B' });
  session.state.writable = false;
  session.state.removable = false;
  let ran = false;
  assert.equal(await runClaimedSignupFollowUp(user, async () => { ran = true; return true; }), null);
  assert.equal(ran, false, 'it would send again on every reload');

  // It can still be removed: the work runs once, and a reload finds nothing.
  session.state.removable = true;
  assert.deepEqual(claimSignupFollowUp(user), { displayName: 'A B', interrupted: false });
  assert.equal(session.values.size, 0);
});

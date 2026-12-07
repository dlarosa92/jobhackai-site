// What a new email account still needs once the login page has left: its
// display name and its verification email. The login page only notes that
// here (in the tab, no network); the verify email page, which opens next in
// the same tab, claims the note and does the work.
//
// The note holds the name, so it stays in the tab's session storage and
// never on the device. It is marked as started before any work begins and
// removed when the work ends: a reload in between finds a started note,
// sends nothing more, and tells the person the email may not have gone out.
// So an account gets at most one automatic email.
const KEY = 'jha:signup-follow-up';
const TTL_MS = 24 * 60 * 60 * 1000;

function tab() {
  try { return window.sessionStorage || null; } catch (_) { return null; }
}

// Returns false when the tab cannot keep the note: the caller then does the
// work itself, as before.
export function holdSignupFollowUp(user, { displayName = '' } = {}) {
  if (!user?.uid) return false;
  try {
    tab().setItem(KEY, JSON.stringify({ uid: user.uid, displayName: String(displayName || '').slice(0, 200), at: Date.now() }));
    return true;
  } catch (_) { return false; }
}

// Take the note for this account. Returns null when there is none (a note
// for another account, an old or a broken one is dropped), else
// { displayName, interrupted }. `interrupted`: an earlier load of the page
// started the work and did not finish it; that note is gone now.
export function claimSignupFollowUp(user) {
  const store = tab();
  if (!user?.uid || !store) return null;
  let raw = null;
  try { raw = store.getItem(KEY); } catch (_) { return null; }
  if (!raw) return null;
  let note = null;
  try { note = JSON.parse(raw); } catch (_) {}
  const usable = !!note && note.uid === user.uid && Number.isSafeInteger(note.at)
    && note.at <= Date.now() && Date.now() - note.at <= TTL_MS;
  const displayName = usable && typeof note.displayName === 'string' ? note.displayName : '';
  if (!usable || note.startedAt) {
    // Never act on a note that cannot be taken away.
    try { store.removeItem(KEY); } catch (_) { return null; }
    return usable ? { displayName, interrupted: true } : null;
  }
  try { store.setItem(KEY, JSON.stringify({ ...note, startedAt: Date.now() })); } catch (_) {
    try { store.removeItem(KEY); } catch (_) { return null; }
  }
  return { displayName, interrupted: false };
}

function finishSignupFollowUp() {
  try { tab().removeItem(KEY); } catch (_) {}
}

// For the verify email page. `complete(user, { displayName, nameOnly })`
// does the work and resolves to true (email sent), false (not sent) or
// 'unknown' (no answer in time: it may still arrive).
// Resolves to null when there was no note, 'interrupted' when an earlier load
// started and did not finish (the name is set again, no email is sent), else
// to what `complete` reported.
export async function runClaimedSignupFollowUp(user, complete, { onStart, onDone, onInterrupted } = {}) {
  const note = claimSignupFollowUp(user);
  if (!note) return null;
  if (note.interrupted) {
    try { onInterrupted?.(); } catch (_) {}
    try { await complete(user, { displayName: note.displayName, nameOnly: true }); } catch (_) {}
    return 'interrupted';
  }
  try { onStart?.(); } catch (_) {}
  let outcome = false;
  try {
    const reported = await complete(user, { displayName: note.displayName, nameOnly: false });
    outcome = reported === true || reported === 'unknown' ? reported : false;
  } catch (_) {}
  finishSignupFollowUp();
  try { onDone?.(outcome); } catch (_) {}
  return outcome;
}

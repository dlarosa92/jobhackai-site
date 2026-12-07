// What a new email account still needs once the login page has left: its
// display name and its verification email. The login page only notes that
// here (on the device, no network); the verify email page claims the note
// and does the work, so a reload or a second tab never sends a second email.
//
// The note stays on the device, not only in the tab: someone who closes the
// tab before the verify page opens gets the email the next time they sign in.
const KEY = 'jha:signup-follow-up';
const TTL_MS = 24 * 60 * 60 * 1000;

function stores() {
  const found = [];
  for (const name of ['localStorage', 'sessionStorage']) {
    try { if (window[name]) found.push(window[name]); } catch (_) {}
  }
  return found;
}

// Returns false when the device cannot keep the note: the caller then does
// the work itself, as before.
export function holdSignupFollowUp(user, { displayName = '' } = {}) {
  if (!user?.uid) return false;
  const note = JSON.stringify({ uid: user.uid, displayName: String(displayName || '').slice(0, 200), at: Date.now() });
  for (const store of stores()) {
    try { store.setItem(KEY, note); return true; } catch (_) {}
  }
  return false;
}

// Take the note for this account, once. A note for another account, an old
// one or a broken one is dropped.
export function claimSignupFollowUp(user) {
  if (!user?.uid) return null;
  let claimed = null;
  for (const store of stores()) {
    let raw = null;
    try { raw = store.getItem(KEY); } catch (_) { continue; }
    if (!raw) continue;
    try { store.removeItem(KEY); } catch (_) { continue; } // Never use a note that cannot be taken.
    let note = null;
    try { note = JSON.parse(raw); } catch (_) {}
    if (!note || note.uid !== user.uid || !Number.isSafeInteger(note.at)
      || note.at > Date.now() || Date.now() - note.at > TTL_MS) continue;
    claimed = claimed || { displayName: typeof note.displayName === 'string' ? note.displayName : '' };
  }
  return claimed;
}

// For the verify email page. The note is taken before any work starts, so
// whatever happens next this account gets at most one automatic email.
// `complete(user, note)` resolves to whether the email was sent. Resolves to
// null when there was no note, else to whether the email was sent.
export async function runClaimedSignupFollowUp(user, complete, { onStart, onDone } = {}) {
  const note = claimSignupFollowUp(user);
  if (!note) return null;
  try { onStart?.(); } catch (_) {}
  let sent = false;
  try { sent = (await complete(user, note)) === true; } catch (_) {}
  try { onDone?.(sent); } catch (_) {}
  return sent;
}

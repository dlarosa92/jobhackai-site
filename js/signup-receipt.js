// Count only a provider-confirmed account creation, never a returning login.
// The shared wrapper owns consent and strips unapproved tracking entirely.
//
// No sign in waits for this. The page that confirms a new account only writes
// a one use receipt to its tab; the next signed in page sends the event
// (js/firebase-auth.js, on every auth state). A page that stays open for a
// checkout round trip sends its own receipt before it leaves.
const RECEIPT_KEY = 'jha_signup_receipt';
// Written by the LinkedIn callback page for a same window sign in.
const LINKEDIN_RECEIPT_KEY = 'jha_linkedin_signup_receipt';
const RECEIPT_TTL_MS = 15 * 60 * 1000;
const METHODS = ['google', 'linkedin', 'email'];
// An email signup also reports the plan chosen before it. The value comes
// from the address bar, so only a known plan name is passed on.
const PLANS = ['free', 'trial', 'essential', 'pro', 'premium', 'weekly', 'monthly', 'pack'];
const planOf = details => (PLANS.includes(details?.plan) ? details.plan : null);
const recordedUsers = new Set();
// Receipts written during this page load: the page is about to leave, so an
// event sent from it could be lost with its queue.
const heldOnThisPage = new Set();

export function recordVerifiedSignup(user, isNewUser, method, details) {
  if (isNewUser !== true || !user?.uid || !METHODS.includes(method)) return false;
  const analytics = window.JHA;
  if (!analytics?.trackEventSafe || recordedUsers.has(user.uid)) return false;
  try {
    recordedUsers.add(user.uid);
    analytics.gtagSafe?.('set', { user_id: user.uid });
    // Session recordings: the page that created the account has left, and its
    // queued identify went with it.
    analytics.clarityIdentifySafe?.(user.uid);
    const plan = method === 'email' ? planOf(details) : null;
    analytics.trackEventSafe('sign_up', { method, ...(plan ? { plan } : {}), transport_type: 'beacon' });
    return true;
  } catch (_) { return false; } // Measurement cannot block authentication.
}

// Called right after Firebase confirms a sign in. Writes to this tab only;
// never touches the network and never throws.
export function holdSignupReceipt(user, isNewUser, method, details) {
  if (isNewUser !== true || !user?.uid || !METHODS.includes(method)) return false;
  const plan = method === 'email' ? planOf(details) : null;
  try {
    window.sessionStorage.setItem(RECEIPT_KEY, JSON.stringify({ uid: user.uid, method, ...(plan ? { plan } : {}), at: Date.now() }));
    heldOnThisPage.add(user.uid);
    return true;
  } catch (_) {
    // No storage: send it from this page rather than not at all.
    return recordVerifiedSignup(user, true, method, details);
  }
}

function takeReceipt(key, user, fromThisPage) {
  const raw = window.sessionStorage.getItem(key);
  if (!raw) return null;
  let receipt = null;
  try { receipt = JSON.parse(raw); } catch (_) {}
  if (key === RECEIPT_KEY && !fromThisPage && heldOnThisPage.has(receipt?.uid)) return null;
  window.sessionStorage.removeItem(key);
  if (!receipt || receipt.uid !== user.uid || !Number.isSafeInteger(receipt.at)
    || receipt.at > Date.now() || Date.now() - receipt.at > RECEIPT_TTL_MS) return null;
  // A restored login alone is never evidence of account creation.
  if (key === LINKEDIN_RECEIPT_KEY) return receipt.isNewUser === true ? { method: 'linkedin' } : null;
  return METHODS.includes(receipt.method) ? { method: receipt.method, plan: receipt.plan } : null;
}

// Send the event a receipt in this tab stands for: account specific, short
// lived, used once. A receipt stays where the analytics wrapper has not loaded,
// and a page keeps its own receipt for the next page unless it says it stays
// (fromThisPage).
export function sendHeldSignup(user, { fromThisPage = false } = {}) {
  if (!user?.uid) return false;
  try {
    if (!window.JHA?.trackEventSafe) return false;
    let sent = false;
    for (const key of [RECEIPT_KEY, LINKEDIN_RECEIPT_KEY]) {
      const receipt = takeReceipt(key, user, fromThisPage);
      if (receipt && recordVerifiedSignup(user, true, receipt.method, receipt)) sent = true;
    }
    return sent;
  } catch (_) { return false; }
}

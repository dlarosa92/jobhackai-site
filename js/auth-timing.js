// Sign in timing marks, kept in this tab only (sessionStorage): when Firebase
// confirmed the credentials and when the page started to navigate. The page
// that opens next, and the timing tests, read them. Nothing is sent anywhere.
const KEY = 'jha:auth-timing';

const now = () => Math.round((performance.timeOrigin + performance.now()) * 10) / 10;

function read() {
  try {
    const mark = JSON.parse(sessionStorage.getItem(KEY) || 'null');
    return mark && typeof mark === 'object' ? mark : null;
  } catch (_) { return null; }
}

function write(mark) {
  try { sessionStorage.setItem(KEY, JSON.stringify(mark)); } catch (_) {}
}

// Firebase confirmed a sign in on this page. `path` names the flow.
export function markSignInConfirmed(path) {
  write({ path, confirmedAt: now(), navigateAt: null, to: null });
}

// The page already had a session when it loaded. Never replaces the mark of a
// sign in that is still on its way to navigation.
export function markSessionFound(path) {
  const mark = read();
  if (mark && mark.navigateAt == null) return;
  markSignInConfirmed(path);
}

// The page starts to navigate. Only the first navigation after a confirmed
// sign in is recorded.
export function markNavigation(to) {
  const mark = read();
  if (!mark || mark.navigateAt != null) return;
  write({ ...mark, navigateAt: now(), to: String(to || '').split('?')[0] });
}

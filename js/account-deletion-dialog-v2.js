// The account deletion dialog and its request, shared by account settings and
// the verify email page, where an account whose address is not verified yet
// can delete itself. A plain script: it defines window.JobHackAIAccountDeletion
// and touches the page only when the dialog opens.
//
// The version is in the file name. A changed copy gets a new name and every
// page that loads it changes with it, so a browser never pairs a page with an
// earlier copy of this file (docs/release-script-caching.md).
//
//   open(options)                  shows the dialog
//   requestDeletion(button, opts)  the request run by the dialog's confirm button
//   loadUnpaidBalance(user)        the unpaid balance line, '' when none or unknown
//   waitForUser(opts)              the signed in user, once the sign in has loaded
//   unpaidBalanceText(answer)      that line for one /api/user/delete-preview answer
//
// Options, all optional:
//   getUser     the signed in Firebase user (default: FirebaseAuthManager's)
//   signOut     ends the local session (default: FirebaseAuthManager.signOut)
//   completion  'home' (default): after the deletion, go to the home page, as
//               account settings always has. 'login': say on screen that the
//               account is deleted, then go to the login page.
//   onComplete  replaces what happens once a deletion is complete
//   onSignInAgain  replaces what happens when the server asks for a new sign
//               in (default: say so in the dialog, then go to the login page)
(function () {
  'use strict';

  var PREVIEW_PATH = '/api/user/delete-preview';
  var PREVIEW_TIMEOUT_MS = 5000;
  // How long the dialog waits for the sign in to load before it checks the
  // balance (QA-F40). Firebase's own wait for the first answer is 10 seconds.
  var USER_WAIT_MS = 10000;
  var CHECKING_TEXT = 'Checking for an unpaid balance...';
  var UNPAID_TAIL = ' Deleting your account cancels this balance, and you will not be charged for it.';
  var BALANCE_STYLE = 'margin:-0.75rem 0 1.5rem;font-size:0.9rem;color:#6B7280;line-height:1.5;';
  var UNPAID_STYLE = 'margin:-0.75rem 0 1.5rem;font-size:0.9rem;line-height:1.5;color:#92400E;background:#FFFBEB;border:1px solid #FDE68A;border-radius:6px;padding:0.6rem 0.75rem;';
  var DELETED_TEXT = 'Your account and saved tool content have been deleted. Required billing and security records are retained.';
  var LOGIN_PAGE = '/login.html';
  var LOGIN_REDIRECT_MS = 8000;
  // The server's answer when a token that says the address is not verified
  // does not match the live account (api/user/delete.js). Nothing was saved.
  var SIGN_IN_AGAIN = 'sign_in_again';
  var SIGN_IN_AGAIN_TEXT = 'Nothing was deleted. Your account has changed since you signed in. Please sign in again, then retry.';

  function currentUser(options) {
    if (typeof options.getUser === 'function') return options.getUser();
    return window.FirebaseAuthManager?.getCurrentUser?.();
  }

  function isUser(user) {
    return !!user && typeof user.getIdToken === 'function';
  }

  function sameUser(a, b) {
    return !!a && !!b && (a === b || (typeof a.uid === 'string' && a.uid !== '' && a.uid === b.uid));
  }

  // Resolves once the sign in module has loaded (window.FirebaseAuthManager
  // exists, or it announces firebase-auth-ready), or at the deadline.
  function signInModuleLoaded(deadline) {
    return new Promise(function (resolve) {
      var poll = null, timer = null;
      var done = function () {
        clearInterval(poll);
        clearTimeout(timer);
        document.removeEventListener('firebase-auth-ready', done);
        resolve();
      };
      document.addEventListener('firebase-auth-ready', done);
      poll = setInterval(function () { if (window.FirebaseAuthManager) done(); }, 100);
      timer = setTimeout(done, Math.max(0, deadline - Date.now()));
    });
  }

  // QA-F40. Account settings shows its Delete button from the cached session,
  // so the dialog can open before the sign in module has loaded, or before
  // Firebase has restored the signed in user. Wait for both (at most
  // USER_WAIT_MS in all) instead of skipping the balance check. A page that
  // passes its own getUser has its user already.
  async function waitForUser(options) {
    var opts = options || {};
    var user = currentUser(opts);
    if (isUser(user) || typeof opts.getUser === 'function') return isUser(user) ? user : null;
    var deadline = Date.now() + USER_WAIT_MS;
    if (!window.FirebaseAuthManager) await signInModuleLoaded(deadline);
    var manager = window.FirebaseAuthManager;
    var left = deadline - Date.now();
    if (manager && typeof manager.waitForAuthReady === 'function' && left > 0) {
      var timer = null;
      try {
        await Promise.race([
          Promise.resolve().then(function () { return manager.waitForAuthReady(left); }).catch(function () {}),
          new Promise(function (resolve) { timer = setTimeout(resolve, left); })
        ]);
      } finally {
        clearTimeout(timer);
      }
    }
    user = currentUser(opts);
    return isUser(user) ? user : null;
  }

  // The first deletion request of each press asks Firebase for a fresh
  // token, so that the server sees the account as it is now (for example an
  // address verified on another device a moment ago). Should the refresh
  // fail, the current token is sent: the server checks a token that says
  // the address is not verified against the live account in any case.
  async function freshToken(user) {
    try {
      return await user.getIdToken(true);
    } catch (_) {
      return user.getIdToken();
    }
  }

  async function endSession(options) {
    if (typeof options.signOut === 'function') {
      await options.signOut();
    } else if (window.FirebaseAuthManager?.signOut) {
      await window.FirebaseAuthManager.signOut();
    }
  }

  // One amount in minor units, in its currency's own decimals: 1234 usd is
  // $12.34, 300 jpy is ¥300. Anything else is null.
  function formatAmount(entry) {
    var code = typeof entry?.currency === 'string' ? entry.currency.toUpperCase() : '';
    try {
      var format = new Intl.NumberFormat('en-US', { style: 'currency', currency: code });
      return format.format(entry.amountDue / Math.pow(10, format.resolvedOptions().maximumFractionDigits));
    } catch (_) {
      return null;
    }
  }

  // Only an answer that knows the balance and has an amount above zero says
  // anything. QA-F34: deleting the account cancels that balance.
  function unpaidBalanceText(answer) {
    var unpaid = answer && answer.ok === true ? answer.unpaid : null;
    if (!unpaid || unpaid.known !== true || !Array.isArray(unpaid.amounts)) return '';
    var due = unpaid.amounts.filter(function (entry) {
      return entry && Number.isSafeInteger(entry.amountDue) && entry.amountDue > 0;
    });
    if (!due.length) return '';
    var amounts = due.map(formatAmount);
    if (amounts.some(function (amount) { return !amount; })) return 'This account has an unpaid balance.' + UNPAID_TAIL;
    return 'Unpaid balance: ' + amounts.join(' and ') + '.' + UNPAID_TAIL;
  }

  // Asks once, with the bearer token, and gives up after 5 seconds. A
  // failure, a 404 (an older server has no such endpoint) or a late answer
  // shows nothing extra and never blocks the deletion.
  async function loadUnpaidBalance(user) {
    if (!user || typeof user.getIdToken !== 'function') return '';
    var controller = typeof AbortController === 'function' ? new AbortController() : null;
    var timer = null;
    var timeout = new Promise(function (resolve) {
      timer = setTimeout(function () {
        try { controller?.abort(); } catch (_) {}
        resolve('');
      }, PREVIEW_TIMEOUT_MS);
    });
    var answer = (async function () {
      try {
        var idToken = await user.getIdToken();
        var res = await fetch(PREVIEW_PATH, {
          method: 'GET',
          cache: 'no-store',
          headers: { 'Authorization': `Bearer ${idToken}` },
          signal: controller ? controller.signal : undefined
        });
        if (!res.ok) return '';
        return unpaidBalanceText(await res.json());
      } catch (_) {
        return '';
      }
    })();
    try {
      return await Promise.race([answer, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  // The request behind the confirm button. `button` is the confirm button;
  // its label and disabled state show the progress.
  async function requestDeletion(button, options) {
    var opts = options || {};
    var btn = button;
    btn.textContent = 'Deleting...';
    btn.disabled = true;
    try {
      const user = currentUser(opts);
      if (!user) {
        alert('Your session has expired. Please log in again.');
        window.location.href = '/login.html';
        return;
      }
      // A request that was still running when Delete was pressed has to
      // finish first. The server waits for it; keep asking for a bounded
      // time so the deletion completes without a second press.
      const retryUntil = Date.now() + 120000;
      let data, saved = null, refreshed = false, signInAgain = false;
      for (;;) {
        let res;
        try {
          const idToken = refreshed ? await user.getIdToken() : await freshToken(user);
          refreshed = true;
          res = await fetch('/api/user/delete', {
            method: 'POST',
            headers: { 'Authorization': `Bearer ${idToken}` }
          });
          data = await res.json().catch(() => ({}));
        } catch (requestError) {
          if (saved) { data = saved; break; }
          throw requestError;
        }
        if (!res.ok) {
          if (saved) { data = saved; break; }
          if (res.status === 401 && data.code === SIGN_IN_AGAIN) { signInAgain = true; break; }
          throw new Error(data.error || 'Deletion failed');
        }
        if (data.status !== 'complete' && data.status !== 'pending') {
          throw new Error('Deletion status could not be confirmed. Please retry or contact privacy@jobhackai.io.');
        }
        if (data.status !== 'pending' || data.code !== 'waiting_for_operations' || Date.now() + 3000 > retryUntil) break;
        saved = data;
        btn.textContent = 'Finishing earlier activity...';
        await new Promise(function(resolve) { setTimeout(resolve, 3000); });
      }
      if (signInAgain) {
        // Nothing was saved. The local session ends so that the next sign in
        // issues a token for the account as it is now.
        const text = typeof data.error === 'string' && data.error ? data.error : SIGN_IN_AGAIN_TEXT;
        try {
          await endSession(opts);
        } catch (_) {}
        if (typeof opts.onSignInAgain === 'function') {
          opts.onSignInAgain(text);
          return;
        }
        alert(text);
        window.location.href = LOGIN_PAGE;
        return;
      }
      if (data.status === 'pending') {
        alert((data.message || 'Your deletion request is saved, but cleanup is not yet complete.') +
          (data.reference ? '\n\nReference: ' + data.reference : ''));
        if (data.identityRemoved !== true) {
          // Keep the still-valid token so the owner can check the same
          // deletion request, even when ordinary account work is fenced.
          btn.textContent = 'Check Deletion Status';
          btn.disabled = false;
          return;
        }
      }
      // Clear the local session only after confirmed sign-in removal.
      try {
        await endSession(opts);
      } catch (_) {}
      localStorage.clear();
      if (data.status === 'complete' && typeof opts.onComplete === 'function') {
        opts.onComplete(data);
        return;
      }
      window.location.href = opts.completion === 'login' ? LOGIN_PAGE : 'index.html';
    } catch (error) {
      console.error('[ACCOUNT-DELETION] Delete account error:', error);
      btn.textContent = 'Delete My Account';
      btn.disabled = false;
      alert('Failed to delete account: ' + (error.message || 'Unknown error'));
    }
  }

  function open(options) {
    var opts = options || {};
    const existing = document.getElementById('delete-account-modal');
    if (existing) existing.remove();
    const overlay = document.createElement('div');
    overlay.id = 'delete-account-modal';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-labelledby', 'delete-modal-title');
    overlay.style.cssText = 'position:fixed;inset:0;z-index:9999;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,0.4);';
    overlay.innerHTML = `
      <div style="background:#fff;border-radius:12px;padding:2rem;max-width:420px;width:90%;box-shadow:0 20px 60px rgba(0,0,0,0.15);">
        <h3 id="delete-modal-title" style="margin:0 0 0.75rem;font-size:1.1rem;color:#1F2937;">Delete your account?</h3>
        <p id="delete-modal-text" style="margin:0 0 1.5rem;font-size:0.9rem;color:#6B7280;line-height:1.5;">
          This will permanently delete your account, cancel any active subscription, and remove your profile and saved tool content. Some billing, tax, and security records are retained as described in our Privacy Policy.
        </p>
        <p id="delete-modal-balance" role="status" aria-live="polite" style="margin:-0.75rem 0 1.5rem;font-size:0.9rem;color:#6B7280;line-height:1.5;"></p>
        <div id="delete-modal-actions" style="display:flex;gap:0.75rem;justify-content:flex-end;">
          <button id="delete-modal-cancel" class="btn-outline" style="padding:0.5rem 1.25rem;font-size:0.9rem;">Cancel</button>
          <button id="delete-modal-confirm" style="padding:0.5rem 1.25rem;font-size:0.9rem;background:#dc2626;color:#fff;border:none;border-radius:6px;cursor:pointer;font-weight:500;">Delete My Account</button>
        </div>
      </div>
    `;
    document.body.appendChild(overlay);
    const balance = overlay.querySelector('#delete-modal-balance');
    const confirm = overlay.querySelector('#delete-modal-confirm');
    // While a deletion request is running, or once it is done, the dialog
    // stays: closing it would not stop the request, and a second press would
    // start another.
    let running = false, finished = false;
    const closable = function() { return !running && !finished; };
    overlay.addEventListener('click', function(e) {
      if (e.target === overlay && closable()) overlay.remove();
    });
    overlay.querySelector('#delete-modal-cancel').addEventListener('click', function() {
      if (closable()) overlay.remove();
    });

    // The unpaid balance is checked before the button can be pressed, for
    // the signed in user, once the sign in has loaded (QA-F40). The button is
    // enabled once the check answers or gives up.
    let checkedUser = null, checking = null;
    const showBalance = function(text) {
      balance.textContent = text;
      balance.style.cssText = text ? UNPAID_STYLE : BALANCE_STYLE;
      if (!text) balance.style.display = 'none';
    };
    const checkBalance = function(user) {
      checkedUser = user;
      balance.style.cssText = BALANCE_STYLE;
      balance.textContent = CHECKING_TEXT;
      confirm.disabled = true;
      checking = loadUnpaidBalance(user).catch(function() { return ''; }).then(function(text) {
        checking = null;
        if (overlay.isConnected) {
          showBalance(text);
          if (!running && !finished) confirm.disabled = false;
        }
        return text;
      });
      return checking;
    };
    balance.textContent = CHECKING_TEXT;
    confirm.disabled = true;
    waitForUser(opts).catch(function() { return null; }).then(function(user) {
      if (!overlay.isConnected || checkedUser) return;
      if (user) return checkBalance(user);
      // Still no signed in user. There is nothing to check; a press sends the
      // person to log in, and nothing is deleted (requestDeletion).
      showBalance('');
      if (!running && !finished) confirm.disabled = false;
    });

    // This page is signed out: say why here, with the server's own words set
    // as text, then go to the login page.
    const toLogin = function(title, text) {
      finished = true;
      overlay.querySelector('#delete-modal-title').textContent = title;
      overlay.querySelector('#delete-modal-text').textContent = text;
      balance.style.display = 'none';
      const actions = overlay.querySelector('#delete-modal-actions');
      actions.textContent = '';
      const next = document.createElement('button');
      next.id = 'delete-modal-continue';
      next.type = 'button';
      next.textContent = 'Continue to log in';
      next.style.cssText = 'padding:0.5rem 1.25rem;font-size:0.9rem;background:#007A30;color:#fff;border:none;border-radius:6px;cursor:pointer;font-weight:600;';
      const leave = function() { window.location.href = LOGIN_PAGE; };
      next.addEventListener('click', leave);
      actions.appendChild(next);
      next.focus();
      setTimeout(leave, LOGIN_REDIRECT_MS);
    };
    const request = Object.assign({}, opts);
    if (opts.completion === 'login' && typeof opts.onComplete !== 'function') {
      // The account is gone.
      request.onComplete = function(data) {
        toLogin('Account deleted', typeof data?.message === 'string' && data.message ? data.message : DELETED_TEXT);
      };
    }
    if (typeof opts.onSignInAgain !== 'function') {
      // Nothing was deleted; a new sign in is needed first.
      request.onSignInAgain = function(text) {
        toLogin('Please sign in again', text);
      };
    }
    confirm.addEventListener('click', async function() {
      if (running || finished || checking) return;
      // The deletion starts only once the balance has been checked for the
      // account that deletes. A sign in that loaded after the wait gave up
      // (or another account) is checked now; a balance found is shown, and
      // the next press deletes.
      const user = currentUser(request);
      if (isUser(user) && !sameUser(user, checkedUser)) {
        if (await checkBalance(user)) return;
        if (running || finished || !overlay.isConnected) return;
        // The account changed during the check: the next press checks it.
        if (!sameUser(currentUser(request), user)) return;
      }
      running = true;
      try {
        await requestDeletion(this, request);
      } finally {
        // The button stays disabled while the page leaves (deleted, or the
        // session expired): the dialog stays with it, as before.
        running = this.disabled === true;
      }
    });
  }

  window.JobHackAIAccountDeletion = {
    open: open,
    requestDeletion: requestDeletion,
    loadUnpaidBalance: loadUnpaidBalance,
    waitForUser: waitForUser,
    unpaidBalanceText: unpaidBalanceText
  };
})();

import authManager from './firebase-auth.js?v=20261207-3';
import { createAuthToolReturn } from './auth-tool-return.js';
import { runClaimedSignupFollowUp } from './signup-follow-up.js';
import { sendHeldSignup } from './signup-receipt.js';
const toolReturn = createAuthToolReturn(window.location);

document.addEventListener('DOMContentLoaded', async () => {
  await authManager.waitForAuthReady(4000);

  const user = authManager.getCurrentUser();
  if (!user) {
    window.location.replace(toolReturn.carryTo('/login.html'));
    return;
  }

  // A new account's sign_up event waits in this tab as a one use receipt (the
  // login page left without sending it). Sending it here does not depend on
  // which copy of js/firebase-auth.js the browser has cached.
  try { sendHeldSignup(user); } catch (_) {}

  // Social (non-password) users skip verification
  if (!authManager.isEmailPasswordUser(user)) {
    await routeAfterVerification();
    return;
  }

  const emailEl = document.getElementById('verifyEmailText');
  if (emailEl) emailEl.textContent = user.email || '';

  // An account whose address is not verified yet can delete itself here, with
  // the dialog account settings uses (js/account-deletion-dialog-v2.js). On
  // success it says so on screen, signs out and goes to the login page. The
  // server sends no deletion email to an unverified address.
  const deleteAccount = document.getElementById('verifyDeleteAccount');
  const deleteAccountLink = document.getElementById('verifyDeleteAccountLink');
  if (deleteAccount && deleteAccountLink && user.emailVerified !== true) {
    deleteAccount.hidden = false;
    deleteAccountLink.addEventListener('click', (e) => {
      e.preventDefault();
      window.JobHackAIAccountDeletion?.open({
        completion: 'login',
        getUser: () => authManager.getCurrentUser(),
        signOut: () => authManager.signOut()
      });
    });
  }

  const resendBtn = document.getElementById('resendVerifyBtn');
  const alreadyVerifiedLink = document.getElementById('alreadyVerifiedLink');
  const statusEl = document.getElementById('verifyStatus');
  const IS_PROD_APP_HOST = (window.location.hostname || '').toLowerCase() === 'app.jobhackai.io';
  const urlParams = new URLSearchParams(window.location.search);
  const signupAutoSendState = (urlParams.get('sent') || '').trim();
  const signupAutoSendSucceeded = signupAutoSendState === '1';
  const signupAutoSendFailed = signupAutoSendState === '0';
  const RESEND_COOLDOWN_KEY = 'jh_verify_email_resend_cooldown_until';
  const PROD_INITIAL_RESEND_COOLDOWN_MS = 30 * 1000;
  const PROD_RESEND_COOLDOWN_MS = 60 * 1000;
  const PROD_RATE_LIMIT_COOLDOWN_MS = 5 * 60 * 1000;
  const defaultResendLabel = ((resendBtn?.textContent || 'Resend link').trim() || 'Resend link');
  const ROUTE_LOCK_KEY = 'jh_email_verification_route_lock';
  const ROUTE_LOCK_TTL_MS = 2 * 60 * 1000;
  let routingInProgress = false;
  let resendCooldownTimer = null;

  function setStatus(msg, isError = false) {
    if (!statusEl) return;
    statusEl.textContent = msg;
    statusEl.style.color = isError ? '#DC2626' : '#6B7280';
  }

  function setResendButton(disabled, label = defaultResendLabel) {
    if (!resendBtn) return;
    resendBtn.disabled = !!disabled;
    resendBtn.textContent = label;
    resendBtn.style.opacity = disabled ? '0.75' : '1';
    resendBtn.style.cursor = disabled ? 'not-allowed' : 'pointer';
  }

  function getStoredResendCooldownUntil() {
    try {
      const raw = localStorage.getItem(RESEND_COOLDOWN_KEY);
      if (!raw) return 0;
      const parsed = Number(raw);
      return Number.isFinite(parsed) ? parsed : 0;
    } catch (_) {
      return 0;
    }
  }

  function storeResendCooldownUntil(untilMs) {
    try {
      localStorage.setItem(RESEND_COOLDOWN_KEY, String(untilMs));
    } catch (_) {}
  }

  function clearStoredResendCooldown() {
    try {
      localStorage.removeItem(RESEND_COOLDOWN_KEY);
    } catch (_) {}
  }

  function applyResendCooldown(untilMs) {
    if (!resendBtn) return;

    if (resendCooldownTimer) {
      clearInterval(resendCooldownTimer);
      resendCooldownTimer = null;
    }

    if (!IS_PROD_APP_HOST) {
      clearStoredResendCooldown();
      setResendButton(false);
      return;
    }

    const cooldownUntil = Number.isFinite(Number(untilMs)) ? Number(untilMs) : 0;
    if (!cooldownUntil || cooldownUntil <= Date.now()) {
      clearStoredResendCooldown();
      setResendButton(false);
      return;
    }

    storeResendCooldownUntil(cooldownUntil);

    const updateCountdown = () => {
      const secondsRemaining = Math.ceil((cooldownUntil - Date.now()) / 1000);
      if (secondsRemaining <= 0) {
        clearStoredResendCooldown();
        setResendButton(false);
        if (resendCooldownTimer) {
          clearInterval(resendCooldownTimer);
          resendCooldownTimer = null;
        }
        return;
      }
      setResendButton(true, `Resend link in ${secondsRemaining}s`);
    };

    updateCountdown();
    resendCooldownTimer = setInterval(updateCountdown, 1000);
  }

  function acquireRouteLock(origin) {
    try {
      const now = Date.now();
      const raw = localStorage.getItem(ROUTE_LOCK_KEY);
      if (raw) {
        const existing = JSON.parse(raw);
        if (existing?.ts && now - existing.ts < ROUTE_LOCK_TTL_MS) {
          return false;
        }
      }
      localStorage.setItem(ROUTE_LOCK_KEY, JSON.stringify({ ts: now, origin }));
      return true;
    } catch (_) {
      // If storage fails, allow routing rather than blocking
      return true;
    }
  }

  function broadcastRouteStart() {
    try {
      const ch = new BroadcastChannel('auth');
      ch.postMessage({ type: 'verification-route-started' });
      ch.close();
    } catch (_) {}
  }

  function clearVerificationSignal() {
    try {
      localStorage.removeItem('emailJustVerified');
    } catch (_) {}
  }

  async function handleVerifiedSignal(source = 'storage') {
    if (routingInProgress) return;
    routingInProgress = true;
    setStatus('Verified — redirecting...', false);
    try {
      const current = authManager.getCurrentUser();
      if (current && current.reload) {
        await current.reload();
      }
      const refreshed = authManager.getCurrentUser();
      if (refreshed && refreshed.emailVerified) {
        clearVerificationSignal();
        const routed = await routeAfterVerification();
        if (!routed) {
          routingInProgress = false;
        }
        return;
      }
      routingInProgress = false;
      setStatus('Verification detected, syncing status... Please wait a moment and try again.', true);
    } catch (err) {
      routingInProgress = false;
      console.warn('[VERIFY-EMAIL] Failed to handle verification signal:', err);
    }
  }

  // Listen for verification from email link tab
  window.addEventListener('storage', (e) => {
    if (e.key === 'emailJustVerified' && e.newValue) {
      handleVerifiedSignal('storage');
    }
  });

  try {
    const ch = new BroadcastChannel('auth');
    ch.onmessage = (e) => {
      if (e?.data?.type === 'email-verified') {
        handleVerifiedSignal('broadcast');
      }
      if (e?.data?.type === 'email-verified-handoff') {
        handleVerifiedSignal('broadcast-handoff');
      }
      if (e?.data?.type === 'verification-route-started') {
        setStatus('Verification in progress in another tab. You can close this tab.', false);
      }
    };
  } catch (_) {}

  // Listen for direct postMessage handoff from auth/action tab
  window.addEventListener('message', (e) => {
    if (e.origin !== window.location.origin) return;
    if (e?.data?.type === 'email-verified-handoff') {
      handleVerifiedSignal('postMessage');
    }
  });

  // Handle already-verified signal on initial load
  if (localStorage.getItem('emailJustVerified')) {
    handleVerifiedSignal('initial');
  }

  if (IS_PROD_APP_HOST) {
    const existingCooldown = getStoredResendCooldownUntil();
    if (existingCooldown > Date.now()) {
      applyResendCooldown(existingCooldown);
    } else if (signupAutoSendSucceeded) {
      applyResendCooldown(Date.now() + PROD_INITIAL_RESEND_COOLDOWN_MS);
    } else {
      clearStoredResendCooldown();
      setResendButton(false);
    }

    if (!statusEl?.textContent?.trim()) {
      if (signupAutoSendFailed) {
        setStatus('We could not send the verification email automatically. Click "Resend link" to try now.', true);
      } else if (signupAutoSendSucceeded) {
        setStatus('Verification email sent. Check your inbox (and spam).', false);
      } else {
        setStatus('Check spam/promotions first. If you still do not see it, click "Resend link".', false);
      }
    }
  } else {
    setResendButton(false);
    if (!statusEl?.textContent?.trim()) {
      if (signupAutoSendFailed) {
        setStatus('Automatic send failed. Click "Resend link" to send the verification email.', true);
      } else if (signupAutoSendSucceeded) {
        setStatus('Verification email sent. Check your inbox (and spam).', false);
      }
    }
  }

  // A new email account arrives here before its verification email exists:
  // the login page left as soon as the account was created and only noted the
  // rest in the tab. The note is marked before any work starts, so a reload
  // cannot send a second email.
  runClaimedSignupFollowUp(user, (account, note) => {
    if (typeof authManager.completeSignupFollowUp === 'function') return authManager.completeSignupFollowUp(account, note);
    // An earlier copy of the auth script, kept by the browser.
    if (note.nameOnly) return false;
    return authManager.sendVerificationEmail().then(result => result?.success === true && !result.alreadyVerified);
  }, {
    onStart() {
      applyResendCooldown(0); // Stops a countdown left by an earlier account.
      setResendButton(true, 'Sending...');
      setStatus('Sending your verification email...', false);
    },
    // An earlier load of this page started the send and was left before it
    // ended. Nothing is sent again from here; the person decides.
    onInterrupted() {
      applyResendCooldown(0);
      if (routingInProgress) return;
      setStatus('We may not have sent your verification email. If it has not arrived, click "Resend link".', true);
    },
    onDone(outcome) {
      // A verification check that is running owns the status line. The button
      // is restored either way, or it would stay on "Sending...".
      const say = (message, isError) => { if (!routingInProgress) setStatus(message, isError); };
      if (outcome === true) {
        say('Verification email sent. Check your inbox (and spam).', false);
        if (IS_PROD_APP_HOST) {
          applyResendCooldown(Date.now() + PROD_INITIAL_RESEND_COOLDOWN_MS);
        } else {
          setResendButton(false);
        }
        return;
      }
      if (outcome === 'unknown') {
        // The request may still finish: hold Resend back so it is not sent twice.
        say('Your verification email is taking longer than usual. Check your inbox in a minute before asking for another.', true);
        if (IS_PROD_APP_HOST) {
          applyResendCooldown(Date.now() + PROD_RESEND_COOLDOWN_MS);
        } else {
          setResendButton(false);
        }
        return;
      }
      applyResendCooldown(0);
      say(IS_PROD_APP_HOST
        ? 'We could not send the verification email automatically. Click "Resend link" to try now.'
        : 'Automatic send failed. Click "Resend link" to send the verification email.', true);
    }
  });

  window.addEventListener('beforeunload', () => {
    if (resendCooldownTimer) {
      clearInterval(resendCooldownTimer);
      resendCooldownTimer = null;
    }
  });

  resendBtn?.addEventListener('click', async () => {
    if (!resendBtn) return;

    if (IS_PROD_APP_HOST) {
      const cooldownUntil = getStoredResendCooldownUntil();
      if (cooldownUntil > Date.now()) {
        applyResendCooldown(cooldownUntil);
        setStatus('Please wait before requesting another verification email.', true);
        return;
      }
    }

    setResendButton(true, 'Sending...');

    let res;
    let timeoutId = null;
    let timedOut = false;
    try {
      res = await Promise.race([
        authManager.sendVerificationEmail().then((r) => {
          if (timedOut) return null; // Ignore late result - prevents UI flip after timeout
          return r;
        }),
        new Promise((_, reject) => {
          timeoutId = setTimeout(() => {
            timedOut = true;
            reject(new Error('timeout'));
          }, 12000);
        })
      ]);
    } catch (e) {
      if (timedOut) {
        setStatus('Request timed out. Please wait before trying again.', true);
        // Apply cooldown so user cannot trigger another send while original may still complete
        if (IS_PROD_APP_HOST) {
          applyResendCooldown(Date.now() + PROD_RESEND_COOLDOWN_MS);
        } else {
          setResendButton(false);
        }
      } else {
        setResendButton(false);
        setStatus('Could not send verification email. Please try again.', true);
      }
      return;
    } finally {
      if (timeoutId) clearTimeout(timeoutId);
    }
    if (res.success) {
      if (res.alreadyVerified) {
        setStatus('Your email is already verified. Click "I’ve already verified, continue".', false);
        setResendButton(false);
        return;
      }
      setStatus('Verification email sent. Check your inbox (and spam).');
      if (IS_PROD_APP_HOST) {
        applyResendCooldown(Date.now() + PROD_RESEND_COOLDOWN_MS);
      } else {
        setResendButton(false);
      }
    } else {
      const errorCode = (res.errorCode || '').toLowerCase();
      const errorText = (res.error || '').toLowerCase();
      const isRateLimited = errorCode === 'auth/too-many-requests'
        || errorCode === 'auth/quota-exceeded'
        || errorText.includes('too many')
        || errorText.includes('try again later')
        || errorText.includes('limit reached');

      if (IS_PROD_APP_HOST && isRateLimited) {
        applyResendCooldown(Date.now() + PROD_RATE_LIMIT_COOLDOWN_MS);
        setStatus('Too many resend attempts. Please wait a few minutes and check spam before trying again.', true);
        return;
      }

      setResendButton(false);
      setStatus(res.error || 'Could not send verification email.', true);
    }
  });

  alreadyVerifiedLink?.addEventListener('click', async (e) => {
    e.preventDefault();
    const current = authManager.getCurrentUser();
    if (current && current.reload) { await current.reload(); }
    const refreshed = authManager.getCurrentUser();
    if (refreshed && refreshed.emailVerified) {
      await routeAfterVerification();
    } else {
      setStatus('Still not verified. Please click the link in your email.', true);
    }
  });

  async function routeAfterVerification() {
    if (!acquireRouteLock('verify-email')) {
      setStatus('Verification in progress in another tab. You can close this tab.', false);
      return false;
    }
    broadcastRouteStart();

    // First check billing status to see if user already has an active subscription or trial
    try {
      const idToken = await authManager.getCurrentUser()?.getIdToken?.(true);
        if (idToken) {
          const billingRes = await fetch('/api/billing-status?force=1', {
            method: 'GET',
            headers: { 'Authorization': `Bearer ${idToken}` }
          });

          if (billingRes.ok) {
            const billingData = await billingRes.json();
            if (billingData.ok && (billingData.status === 'trialing' || billingData.status === 'active')) {
              // User already has active subscription/trial - clear selectedPlan and go to dashboard
              console.log('✅ [VERIFY-EMAIL] User already has active subscription/trial, redirecting to dashboard');
              try {
                sessionStorage.removeItem('selectedPlan');
                localStorage.removeItem('selectedPlan');
              } catch (_) {}

              // Close opener window if opened from email link
              if (window.opener && !window.opener.closed) {
                try {
                  window.opener.close();
                } catch (closeErr) {
                  console.warn('⚠️ [VERIFY-EMAIL] Failed to close opener window:', closeErr);
                }
                window.opener = null;
              }

              window.location.replace(toolReturn.destination());
              return true;
            }
          }
        }
    } catch (err) {
      console.warn('⚠️ [VERIFY-EMAIL] Billing status check failed, continuing with plan selection:', err);
      // Continue with existing flow on error
    }
    
    // No active subscription found, proceed with plan-based routing
    const urlParams = new URLSearchParams(window.location.search);
    const planParam = urlParams.get('plan');
    let storedSelection = null;
    try {
      // Fix: Check sessionStorage first (primary source, set fresh on pricing page),
      // then fall back to localStorage (may contain stale values from previous sessions)
      const sessionStored = sessionStorage.getItem('selectedPlan');
      if (sessionStored) {
        storedSelection = JSON.parse(sessionStored).planId;
      } else {
        const localStored = localStorage.getItem('selectedPlan');
        storedSelection = localStored ? JSON.parse(localStored).planId : null;
      }
    } catch (e) {}
    const plan = planParam || storedSelection || 'free';

    function planRequiresPayment(p) { return ['essential', 'pro', 'premium', 'trial', 'weekly', 'monthly', 'pack'].includes(p); }

    if (planRequiresPayment(plan)) {
      try {
        const idToken = await authManager.getCurrentUser()?.getIdToken?.(true);
        const analytics = await window.JHA?.cookieConsent?.getCheckoutAnalyticsContext?.();
        const res = await fetch('/api/stripe-checkout', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...(idToken ? { Authorization: `Bearer ${idToken}` } : {}) },
          body: JSON.stringify({ plan, startTrial: plan === 'trial', forceNew: plan === 'trial', ...(analytics ? { analytics } : {}) })
        });
        const data = await res.json();
        if (data && data.ok && data.url) { window.location.href = data.url; return true; }
      } catch (err) {
        console.error('Checkout error from verify-email flow:', err);
      }
      window.location.href = 'pricing.html';
      return true;
    } else {
      try {
        sessionStorage.removeItem('selectedPlan');
        localStorage.removeItem('selectedPlan');
      } catch (_) {}
      window.location.href = toolReturn.destination();
      return true;
    }
  }
});

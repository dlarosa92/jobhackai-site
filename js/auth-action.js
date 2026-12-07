/**
 * Firebase Auth Action Handler
 * Handles email verification and password reset flows from Firebase email links
 */

import { initializeApp } from "https://www.gstatic.com/firebasejs/12.1.0/firebase-app.js";
import { 
  getAuth, 
  applyActionCode, 
  checkActionCode,
  verifyPasswordResetCode, 
  confirmPasswordReset 
} from "https://www.gstatic.com/firebasejs/12.1.0/firebase-auth.js";
import { firebaseConfig } from "/js/firebase-config.js";
import authManager from "/js/firebase-auth.js?v=20261207-3";
import { createVerificationToolReturn } from "/js/auth-tool-return.js";
const toolReturn = createVerificationToolReturn(window.location);

const app = initializeApp(firebaseConfig);
const auth = getAuth(app);

// Get URL parameters
const params = new URLSearchParams(window.location.search);
const mode = params.get("mode");
const oobCode = params.get("oobCode");

// DOM elements
const pageTitle = document.getElementById("pageTitle");
const status = document.getElementById("status");
const errorMessage = document.getElementById("errorMessage");
const successMessage = document.getElementById("successMessage");
const passwordResetForm = document.getElementById("passwordResetForm");
const actionButtons = document.getElementById("actionButtons");
const goToLoginBtn = document.getElementById("goToLoginBtn");
const goToDashboardBtn = document.getElementById("goToDashboardBtn");
const ROUTE_LOCK_KEY = 'jh_email_verification_route_lock';
const ROUTE_LOCK_TTL_MS = 2 * 60 * 1000;

// Applying the link verifies the address, but the cached ID token keeps
// saying email_verified false until it is refreshed, and reload() does not
// refresh it. The API sends the welcome email only for a verified token, so
// the token is refreshed once as soon as the link is applied. Leaving the
// page waits for that refresh for at most TOKEN_REFRESH_WAIT_MS, and usually
// not at all. The paid route forces its own refresh before checkout.
const TOKEN_REFRESH_WAIT_MS = 1500;
let verifiedTokenRefresh = null;

function refreshVerifiedToken() {
  if (!verifiedTokenRefresh) {
    verifiedTokenRefresh = (async () => {
      try {
        await auth.authStateReady?.();
        await auth.currentUser?.getIdToken?.(true);
      } catch (_) { /* a later refresh carries the verified claim */ }
    })();
  }
  return verifiedTokenRefresh;
}

function waitForVerifiedToken() {
  if (!verifiedTokenRefresh) return Promise.resolve();
  let timer = null;
  return Promise.race([
    verifiedTokenRefresh,
    new Promise(resolve => { timer = setTimeout(resolve, TOKEN_REFRESH_WAIT_MS); })
  ]).finally(() => clearTimeout(timer));
}

// Password reset form elements
const newPasswordInput = document.getElementById("newPassword");
const confirmPasswordInput = document.getElementById("confirmPassword");
const resetPasswordBtn = document.getElementById("resetPasswordBtn");
const cancelResetBtn = document.getElementById("cancelResetBtn");
const passwordStrength = document.getElementById("passwordStrength");

// Password toggle elements
const toggleNewPassword = document.getElementById("toggleNewPassword");
const toggleConfirmPassword = document.getElementById("toggleConfirmPassword");
const newPasswordEyeIcon = document.getElementById("newPasswordEyeIcon");
const confirmPasswordEyeIcon = document.getElementById("confirmPasswordEyeIcon");

// Password toggle functionality
function setupPasswordToggle(buttonId, inputId, iconId) {
  const toggleBtn = document.getElementById(buttonId);
  const passwordInput = document.getElementById(inputId);
  const icon = document.getElementById(iconId);
  
  if (!toggleBtn || !passwordInput || !icon) return;
  
  const togglePassword = () => {
    const isPassword = passwordInput.type === 'password';
    passwordInput.type = isPassword ? 'text' : 'password';
    toggleBtn.setAttribute('aria-pressed', isPassword ? 'true' : 'false');
    toggleBtn.setAttribute('aria-label', isPassword ? 'Hide password' : 'Show password');
    
    // Update icon based on visibility
    if (isPassword) {
      // Show eye-off icon (crossed out eye)
      icon.innerHTML = `
        <path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24"/>
        <line x1="1" y1="1" x2="23" y2="23"/>
      `;
    } else {
      // Show eye icon
      icon.innerHTML = `
        <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/>
        <circle cx="12" cy="12" r="3"/>
      `;
    }
  };
  
  // Click handler
  toggleBtn.addEventListener('click', togglePassword);
  
  // Keyboard handler (Enter and Space)
  toggleBtn.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      togglePassword();
    }
  });
}

// Password strength checker
function checkPasswordStrength(password) {
  const hasUppercase = /[A-Z]/.test(password);
  const hasLowercase = /[a-z]/.test(password);
  const hasNumber = /[0-9]/.test(password);
  const hasMinLength = password.length >= 8;
  
  const strengthCount = [hasUppercase, hasLowercase, hasNumber, hasMinLength].filter(Boolean).length;
  
  if (strengthCount < 2) return { level: 'weak', text: 'Weak password' };
  if (strengthCount < 4) return { level: 'medium', text: 'Medium strength' };
  return { level: 'strong', text: 'Strong password' };
}

// Update password strength indicator
function updatePasswordStrength() {
  const password = newPasswordInput.value;
  if (!password) {
    passwordStrength.textContent = '';
    passwordStrength.className = 'password-strength';
    return;
  }
  
  const strength = checkPasswordStrength(password);
  passwordStrength.textContent = strength.text;
  passwordStrength.className = `password-strength strength-${strength.level}`;
}

// Show error message
function showError(message) {
  errorMessage.textContent = message;
  errorMessage.style.display = 'block';
  successMessage.style.display = 'none';
}

// Show success message
function showSuccess(message) {
  successMessage.textContent = message;
  successMessage.style.display = 'block';
  errorMessage.style.display = 'none';
}

// Hide all messages
function hideMessages() {
  errorMessage.style.display = 'none';
  successMessage.style.display = 'none';
}

// Helper function to check if plan requires payment
function planRequiresPayment(plan) {
  return ['essential', 'pro', 'premium', 'trial', 'weekly', 'monthly', 'pack'].includes(plan);
}

function getSelectedPlanFromStorage() {
  try {
    const localStored = localStorage.getItem('selectedPlan');
    if (localStored) {
      return JSON.parse(localStored).planId || null;
    }
  } catch (e) {
    console.warn('Failed to parse selectedPlan from localStorage:', e);
  }
  try {
    const sessionStored = sessionStorage.getItem('selectedPlan');
    return sessionStored ? JSON.parse(sessionStored).planId : null;
  } catch (e) {
    console.warn('Failed to parse selectedPlan from sessionStorage:', e);
  }
  return null;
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

function canHandoffToOpener() {
  try {
    if (!window.opener || window.opener.closed) return false;
    return window.opener.location?.origin === window.location.origin;
  } catch (_) {
    return false;
  }
}

function notifyOpenerOfVerification() {
  try {
    window.opener.postMessage({ type: 'email-verified-handoff' }, window.location.origin);
  } catch (_) {}
  try {
    const ch = new BroadcastChannel('auth');
    ch.postMessage({ type: 'email-verified-handoff' });
    ch.close();
  } catch (_) {}
  try { window.opener.focus(); } catch (_) {}
}

/**
 * If opener tab exists, hand off routing to it and close this tab.
 * Fallback: if opener doesn't take over within timeout, route here.
 * @returns {boolean} true if handoff was initiated (caller should return), false if no opener
 */
function tryHandoffToOpenerThenRoute() {
  if (!canHandoffToOpener()) return false;
  notifyOpenerOfVerification();
  status.textContent = "Email verified. Please continue in your original tab.";
  if (actionButtons) actionButtons.style.display = 'none';
  setTimeout(() => {
    try { window.close(); } catch (_) {}
  }, 600);
  setTimeout(() => {
    try {
      const raw = localStorage.getItem(ROUTE_LOCK_KEY);
      const lock = raw ? JSON.parse(raw) : null;
      const lockActive = !!(lock?.ts && Date.now() - lock.ts < ROUTE_LOCK_TTL_MS);
      if (!lockActive) {
        routeAfterVerification();
      }
    } catch (_) {
      routeAfterVerification();
    }
  }, 1500);
  return true;
}

// Route user after email verification based on plan selection
async function routeAfterVerification() {
  if (!acquireRouteLock('auth-action')) {
    status.textContent = "Verification is already in progress in another tab. You can close this tab.";
    return;
  }
  broadcastRouteStart();

  // Check for selected plan in sessionStorage
  // Prefer localStorage to allow cross-tab access when email link opens a new tab
  const storedSelection = getSelectedPlanFromStorage();
  
  const plan = storedSelection || 'free';
  console.log('🔍 Plan detected after email verification:', plan);
  
  // Handle tab replacement: close opener window if it exists
  const hasOpener = window.opener && !window.opener.closed;
  
  if (planRequiresPayment(plan)) {
    // User selected a paid plan - redirect to Stripe checkout
    try {
      // Wait for auth to be ready
      await authManager.waitForAuthReady(4000);
      const user = authManager.getCurrentUser();
      
      if (!user) {
        console.error('No user found after verification');
        window.location.replace('/login.html');
        return;
      }
      
      const idToken = await user.getIdToken(true);
      console.log('🚀 Starting Stripe checkout for plan:', plan);
      
      const analytics = await window.JHA?.cookieConsent?.getCheckoutAnalyticsContext?.();
      const res = await fetch('/api/stripe-checkout', {
        method: 'POST',
        headers: { 
          'Content-Type': 'application/json', 
          ...(idToken ? { Authorization: `Bearer ${idToken}` } : {}) 
        },
        body: JSON.stringify({ plan, startTrial: plan === 'trial', forceNew: plan === 'trial', ...(analytics ? { analytics } : {}) })
      });
      
      const data = await res.json();
      if (data && data.ok && data.url) {
        console.log('✅ Redirecting to Stripe checkout:', data.url);
        // Close opener window if it exists (after a short delay to allow redirect)
        if (hasOpener) {
          setTimeout(() => {
            try {
              window.opener.close();
            } catch (e) {
              console.warn('Could not close opener window:', e);
            }
          }, 500);
        }
        // Use replace to avoid adding to browser history
        window.location.replace(data.url);
        return;
      }
      
      console.error('Stripe checkout failed:', data?.error);
      // Fall through to pricing page on error
      if (hasOpener) {
        setTimeout(() => {
          try {
            window.opener.close();
          } catch (e) {
            console.warn('Could not close opener window:', e);
          }
        }, 500);
      }
      window.location.replace('/pricing');
    } catch (err) {
      console.error('Checkout error from email verification flow:', err);
      if (hasOpener) {
        setTimeout(() => {
          try {
            window.opener.close();
          } catch (e) {
            console.warn('Could not close opener window:', e);
          }
        }, 500);
      }
      window.location.replace('/pricing');
    }
  } else {
    // Free plan - redirect to dashboard
    console.log('✅ Free plan detected, redirecting to dashboard');
    // Clear selectedPlan since we're going to dashboard
    try {
      sessionStorage.removeItem('selectedPlan');
      localStorage.removeItem('selectedPlan');
    } catch (e) {}
    
    // Close opener window if it exists
    if (hasOpener) {
      setTimeout(() => {
        try {
          window.opener.close();
        } catch (e) {
          console.warn('Could not close opener window:', e);
        }
      }, 500);
    }
    // Leave with the verified token (see refreshVerifiedToken).
    await waitForVerifiedToken();
    // Use replace to avoid adding to browser history
    window.location.replace(toolReturn.destination());
  }
}

// Handle email verification
async function handleEmailVerification() {
  try {
    pageTitle.textContent = "Verifying your email...";
    status.textContent = "Please wait while we verify your email address.";
    
    await applyActionCode(auth, oobCode);
    
    // Try to refresh current user session if available
    try { await auth.currentUser?.reload?.(); } catch (_) {}
    refreshVerifiedToken();
    try { sessionStorage.setItem('emailJustVerified', '1'); } catch (_) {}
    try { localStorage.setItem('emailJustVerified', String(Date.now())); } catch (_) {}
    try {
      const ch = new BroadcastChannel('auth');
      ch.postMessage({ type: 'email-verified' });
      ch.close();
    } catch (_) {}

    showSuccess("✅ Email verified successfully!");
    pageTitle.textContent = "Email Verified";
    
    // Check for selected plan to determine redirect destination
    const storedSelection = getSelectedPlanFromStorage();
    
    const plan = storedSelection || 'free';
    const requiresPayment = planRequiresPayment(plan);
    
    if (requiresPayment) {
      status.textContent = "Your email has been verified. Redirecting to complete your subscription...";
      if (actionButtons) actionButtons.style.display = 'none';
      if (goToDashboardBtn) {
        goToDashboardBtn.style.display = 'none';
        goToDashboardBtn.disabled = true;
      }
    } else {
      status.textContent = "Your email has been verified. You can now access your dashboard.";
      if (actionButtons) actionButtons.style.display = 'block';
      if (goToDashboardBtn) {
        goToDashboardBtn.style.display = 'block';
        goToDashboardBtn.disabled = false;
      }
    }
    
    if (tryHandoffToOpenerThenRoute()) return;

    // Show action buttons (but we'll redirect automatically) for free plans only
    if (!requiresPayment) {
      if (actionButtons) actionButtons.style.display = 'block';
      if (goToLoginBtn) goToLoginBtn.style.display = 'none'; // Hide login button for verified users
      if (goToDashboardBtn) {
        goToDashboardBtn.style.display = 'block';
        goToDashboardBtn.disabled = false;
      }
    }
    
    // Wait a moment for UI feedback, then route based on plan
    setTimeout(() => {
      routeAfterVerification();
    }, 1200);
    
  } catch (error) {
    console.error('Email verification failed:', error);

    // The code may have already been consumed server-side (or in another tab) — check if the user
    // is actually verified. When checkActionCode succeeds, we verify the oobCode belonged to this
    // user before trusting emailVerified. When checkActionCode fails with auth/invalid-action-code
    // (already consumed), we fall back to reload+verify so the consumed-code recovery path remains
    // reachable. We must NOT treat auth/expired-action-code as recoverable — expired/invalid links
    // must fail even if the user is already verified.
    const RELOAD_TIMEOUT_MS = 10000;
    let actuallyVerified = false;
    try {
      const user = auth.currentUser;
      if (!user) {
        // No current user — cannot have verified via this link
      } else {
        let info = null;
        let checkErrorCode = null;
        try {
          info = await checkActionCode(auth, oobCode);
        } catch (e) {
          checkErrorCode = e?.code || null;
        }
        const codeEmail = info?.data?.email?.toLowerCase?.() || '';
        const userEmail = (user.email || '').toLowerCase();
        const codeMatchesUser = codeEmail && codeEmail === userEmail;
        // Only treat as "code uncheckable" when it failed due to already-consumed (invalid-action-code).
        // Expired or other invalid codes must not bypass the email match check.
        const codeUncheckable = !codeEmail && checkErrorCode === 'auth/invalid-action-code';
        if (codeMatchesUser || codeUncheckable) {
          let reloadSucceeded = false;
          let timeoutId = null;
          try {
            await Promise.race([
              user.reload().then(() => { reloadSucceeded = true; }),
              new Promise((_, reject) => {
                timeoutId = setTimeout(() => reject(new Error('reload_timeout')), RELOAD_TIMEOUT_MS);
              })
            ]);
          } catch (_) {}
          finally {
            if (timeoutId) clearTimeout(timeoutId);
          }
          if (reloadSucceeded && user.emailVerified) {
            actuallyVerified = true;
          }
        }
      }
    } catch (_) {}

    if (actuallyVerified) {
      // Verification succeeded despite the error — continue the normal success flow
      // Use same opener-tab handoff logic as success path to avoid double routing
      console.log('Email already verified despite applyActionCode error, continuing success flow');
      refreshVerifiedToken();
      try { sessionStorage.setItem('emailJustVerified', '1'); } catch (_) {}
      try { localStorage.setItem('emailJustVerified', String(Date.now())); } catch (_) {}
      try {
        const ch = new BroadcastChannel('auth');
        ch.postMessage({ type: 'email-verified' });
        ch.close();
      } catch (_) {}

      showSuccess("✅ Email verified successfully!");
      pageTitle.textContent = "Email Verified";

      const storedSelection = getSelectedPlanFromStorage();
      const plan = storedSelection || 'free';
      const requiresPayment = planRequiresPayment(plan);
      if (requiresPayment) {
        status.textContent = "Your email has been verified. Redirecting to complete your subscription...";
        if (actionButtons) actionButtons.style.display = 'none';
      } else {
        status.textContent = "Your email has been verified. You can now access your dashboard.";
        if (actionButtons) actionButtons.style.display = 'block';
        if (goToLoginBtn) goToLoginBtn.style.display = 'none';
        if (goToDashboardBtn) {
          goToDashboardBtn.style.display = 'block';
          goToDashboardBtn.disabled = false;
        }
      }

      if (tryHandoffToOpenerThenRoute()) return;

      setTimeout(() => { routeAfterVerification(); }, 1200);
      return;
    }

    showError(`❌ Verification failed: ${error.message || 'Invalid or expired verification link.'}`);
    pageTitle.textContent = "Verification Failed";
    status.textContent = "We couldn't verify your email. The link may be invalid or expired.";

    // Show action buttons
    actionButtons.style.display = 'block';
    goToLoginBtn.style.display = 'block';
    goToDashboardBtn.style.display = 'none';
  }
}

// Handle password reset
async function handlePasswordReset() {
  try {
    // First verify the reset code
    pageTitle.textContent = "Verifying reset link...";
    status.textContent = "Please wait while we verify your password reset link.";
    
    await verifyPasswordResetCode(auth, oobCode);
    
    // Show password reset form
    pageTitle.textContent = "Reset Your Password";
    status.textContent = "Enter your new password below.";
    passwordResetForm.style.display = 'block';
    hideMessages();
    
  } catch (error) {
    console.error('Password reset verification failed:', error);
    showError(`❌ Reset failed: ${error.message || 'Invalid or expired reset link.'}`);
    pageTitle.textContent = "Reset Failed";
    status.textContent = "We couldn't verify your password reset link. The link may be invalid or expired.";
    
    // Show action buttons
    actionButtons.style.display = 'block';
    goToLoginBtn.style.display = 'block';
    goToDashboardBtn.style.display = 'none';
  }
}

// Handle password reset form submission
async function handlePasswordResetSubmit(event) {
  event.preventDefault();
  
  const newPassword = newPasswordInput.value.trim();
  const confirmPassword = confirmPasswordInput.value.trim();
  
  // Validation
  if (!newPassword || !confirmPassword) {
    showError("Please fill in both password fields.");
    return;
  }
  
  if (newPassword.length < 8) {
    showError("Password must be at least 8 characters long.");
    return;
  }
  
  const strength = checkPasswordStrength(newPassword);
  if (strength.level === 'weak') {
    showError("Password must include at least one uppercase letter, one lowercase letter, and one number.");
    return;
  }
  
  if (newPassword !== confirmPassword) {
    showError("Passwords do not match.");
    return;
  }
  
  try {
    resetPasswordBtn.disabled = true;
    resetPasswordBtn.textContent = "Resetting...";
    
    await confirmPasswordReset(auth, oobCode, newPassword);
    
    showSuccess("✅ Password updated successfully!");
    pageTitle.textContent = "Password Reset Complete";
    status.textContent = "Your password has been updated. Please log in with your new password.";
    
    // Hide form and show action buttons
    passwordResetForm.style.display = 'none';
    actionButtons.style.display = 'block';
    goToLoginBtn.style.display = 'block';
    goToDashboardBtn.style.display = 'none';
    
    // Flag success for login page banner and redirect
    try { sessionStorage.setItem('resetPasswordSuccess', '1'); } catch(_) {}
    
    setTimeout(() => {
      // Close opener window if it exists (tab opened from email link)
      // Re-evaluate inside setTimeout to avoid race condition where opener could be closed during delay
      // This improves UX by cleaning up the previous tab after password reset
      const hasOpener = window.opener && !window.opener.closed;
      if (hasOpener) {
        try {
          window.opener.close();
        } catch (e) {
          console.warn('Could not close opener window:', e);
        }
      }
      
      // Redirect to login page
      // Use replace to avoid adding to browser history (prevents back navigation to expired reset page)
      window.location.replace('/login.html');
    }, 1200);
    
  } catch (error) {
    console.error('Password reset failed:', error);
    showError(`❌ Reset failed: ${error.message || 'Something went wrong. Please try again.'}`);
    resetPasswordBtn.disabled = false;
    resetPasswordBtn.textContent = "Reset Password";
  }
}

// Initialize the page
async function initialize() {
  console.log('Auth action page initializing...', { mode, oobCode: oobCode ? 'present' : 'missing' });
  
  // Validate parameters
  if (!mode || !oobCode) {
    showError("❌ Invalid link. Missing required parameters.");
    pageTitle.textContent = "Invalid Link";
    status.textContent = "This link is missing required information. Please request a new verification or reset link.";
    
    actionButtons.style.display = 'block';
    goToLoginBtn.style.display = 'block';
    goToDashboardBtn.style.display = 'none';
    return;
  }
  
  // Setup password toggles
  setupPasswordToggle('toggleNewPassword', 'newPassword', 'newPasswordEyeIcon');
  setupPasswordToggle('toggleConfirmPassword', 'confirmPassword', 'confirmPasswordEyeIcon');
  
  // Setup password strength checking
  newPasswordInput.addEventListener('input', updatePasswordStrength);
  
  // Setup form submission
  passwordResetForm.addEventListener('submit', handlePasswordResetSubmit);
  
  // Setup cancel button
  cancelResetBtn.addEventListener('click', () => {
    window.location.href = '/login.html';
  });
  
  // Setup action buttons
  goToLoginBtn.addEventListener('click', () => {
    // Preserve plan selection so the user can retry verification without losing their plan
    const selectedPlan = getSelectedPlanFromStorage();
    const loginUrl = selectedPlan ? `/login.html?plan=${encodeURIComponent(selectedPlan)}` : '/login.html';
    window.location.href = toolReturn.carryTo(loginUrl);
  });
  
  goToDashboardBtn.addEventListener('click', async (e) => {
    const selectedPlan = getSelectedPlanFromStorage();
    if (planRequiresPayment(selectedPlan)) {
      e.preventDefault();
      routeAfterVerification();
      return;
    }
    await waitForVerifiedToken();
    window.location.href = '/dashboard.html';
  });
  
  // Handle different modes
  if (mode === 'verifyEmail') {
    await handleEmailVerification();
  } else if (mode === 'resetPassword') {
    await handlePasswordReset();
  } else {
    showError(`❌ Unknown action: ${mode}`);
    pageTitle.textContent = "Invalid Action";
    status.textContent = "This link contains an unknown action. Please request a new link.";
    
    actionButtons.style.display = 'block';
    goToLoginBtn.style.display = 'block';
    goToDashboardBtn.style.display = 'none';
  }
}

// Start initialization when DOM is ready
document.addEventListener('DOMContentLoaded', initialize);

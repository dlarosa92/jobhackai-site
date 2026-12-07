/**
 * Firebase Authentication Module for JobHackAI
 * Handles secure user authentication with Firebase Auth
 * Supports: Email/Password, Google Sign-In
 */

// Version stamp for deployment verification
console.log('🔧 firebase-auth.js VERSION: fix-auth-cache-loop-v1 - ' + new Date().toISOString());

import { firebaseConfig } from './firebase-config.js';
import { createAuthToolReturn } from './auth-tool-return.js';

import { storeTokens, clearTokens, isAuthenticated as tokenManagerIsAuthenticated, getIdTokenSync } from './token-manager.js';
import { apiFetchJSON } from './api-fetch.js';
import { holdSignupReceipt, sendHeldSignup } from './signup-receipt.js';
import { markSignInConfirmed } from './auth-timing.js';
import { holdSignupFollowUp } from './signup-follow-up.js';
import { retryPendingTermsAcceptance } from './terms-acceptance.js?v=20261207-1';
// Import Firebase Auth functions
import {
  getAuth,
  signInWithEmailAndPassword,
  createUserWithEmailAndPassword,
  signInWithPopup,
  signInWithRedirect,
  getRedirectResult,
  getAdditionalUserInfo,
  GoogleAuthProvider,
  onAuthStateChanged,
  signOut,
  sendPasswordResetEmail,
  updateProfile,
  setPersistence,
  browserSessionPersistence,
  inMemoryPersistence,
  sendEmailVerification,
  applyActionCode,
  checkActionCode,
  verifyPasswordResetCode,
  confirmPasswordReset,
  OAuthProvider,
  signInWithCredential
} from "https://www.gstatic.com/firebasejs/12.1.0/firebase-auth.js";

import { initializeApp } from "https://www.gstatic.com/firebasejs/12.1.0/firebase-app.js";

// Initialize Firebase
const app = initializeApp(firebaseConfig);
const auth = getAuth(app);

// Single authoritative auth-ready sentinel shared by consumers
const AUTH_PENDING = Object.freeze({ _authPending: true });

// --- CROSS-SUBDOMAIN AUTH COOKIES ---
// Set on .jobhackai.io so the marketing site can detect authenticated users.
// Restricted to prod hosts only to prevent dev/qa cookie bleed.
const PROD_COOKIE_HOSTS = ['app.jobhackai.io', 'jobhackai.io', 'www.jobhackai.io'];
const VERIFICATION_ACTION_PATH = '/auth/action';
const PROD_APP_ORIGIN = 'https://app.jobhackai.io';
const FIREBASE_AUTH_STORAGE_KEY_PREFIX = 'firebase:authUser:';
const AUTH_COOKIE_ALLOWED_PLANS = new Set(['free', 'trial', 'essential', 'pro', 'premium', 'pending', 'weekly', 'monthly', 'pack']);
const ACTION_SETTINGS_RECOVERABLE_CODES = new Set([
  'auth/invalid-continue-uri',
  'auth/missing-continue-uri',
  'auth/unauthorized-continue-uri',
  'auth/invalid-dynamic-link-domain'
]);

function isProdHost() {
  try { return PROD_COOKIE_HOSTS.includes(window.location.hostname || ''); } catch (_) { return false; }
}

function normalizeAuthCookiePlan(plan) {
  const normalized = String(plan || '').trim().toLowerCase();
  return AUTH_COOKIE_ALLOWED_PLANS.has(normalized) ? normalized : 'free';
}

// `plan` null means not known yet (a sign in that did not wait for the plan):
// the plan cookie is left as it is, and the next signed in page sets it.
function setAuthCookies(plan, isVerified = true) {
  try {
    if (!isProdHost()) return;
    const domain = '.jobhackai.io';
    const maxAge = 60 * 60 * 24 * 30; // 30 days
    const secure = '; Secure';
    const authValue = isVerified ? '1' : '0';
    document.cookie = `jhai_auth=${authValue}; domain=${domain}; path=/; max-age=${maxAge}; SameSite=Lax${secure}`;
    if (plan != null) {
      const planValue = encodeURIComponent(normalizeAuthCookiePlan(plan));
      document.cookie = `jhai_plan=${planValue}; domain=${domain}; path=/; max-age=${maxAge}; SameSite=Lax${secure}`;
    }
    // Clear legacy PII cookie if it exists from older builds.
    document.cookie = `jhai_name=; domain=${domain}; path=/; max-age=0`;
  } catch (e) { /* best-effort */ }
}

function clearAuthCookies() {
  try {
    if (!isProdHost()) return;
    const domain = '.jobhackai.io';
    const maxAge = 60 * 60 * 24 * 30; // 30 days
    const secure = '; Secure';
    // Set jhai_auth=logged_out as explicit logout signal (distinct from jhai_auth=0
    // which denotes unverified-but-authenticated users). Marketing site reads this
    // to distrust stale URL auth handoffs.
    document.cookie = `jhai_auth=logged_out; domain=${domain}; path=/; max-age=${maxAge}; SameSite=Lax${secure}`;
    document.cookie = `jhai_name=; domain=${domain}; path=/; max-age=0`;
    document.cookie = `jhai_plan=; domain=${domain}; path=/; max-age=0`;
  } catch (e) { /* best-effort */ }
}

function getStorageBackends() {
  const storages = [];
  try {
    if (window.sessionStorage) storages.push(window.sessionStorage);
  } catch (_) {}
  try {
    if (window.localStorage) storages.push(window.localStorage);
  } catch (_) {}
  return storages;
}

function hasFirebaseAuthShard(storage) {
  if (!storage) return false;
  try {
    for (let i = 0; i < storage.length; i++) {
      const key = storage.key(i);
      const value = key ? storage.getItem(key) : null;
      if (key && key.startsWith(FIREBASE_AUTH_STORAGE_KEY_PREFIX) && value && value !== 'null' && value.length > 10) {
        return true;
      }
    }
  } catch (_) {}
  return false;
}

function clearFirebaseAuthShards(storage) {
  const cleared = [];
  if (!storage) return cleared;
  try {
    for (let i = storage.length - 1; i >= 0; i--) {
      const key = storage.key(i);
      if (key && key.startsWith(FIREBASE_AUTH_STORAGE_KEY_PREFIX)) {
        storage.removeItem(key);
        cleared.push(key);
      }
    }
  } catch (_) {}
  return cleared;
}

function clearLegacyLocalFirebaseAuthShards() {
  try {
    if (!hasFirebaseAuthShard(window.sessionStorage)) return [];
    return clearFirebaseAuthShards(window.localStorage);
  } catch (_) {
    return [];
  }
}

function setStoredAuthFlag(isAuthenticated) {
  const value = isAuthenticated ? 'true' : 'false';
  for (const storage of getStorageBackends()) {
    try {
      storage.setItem('user-authenticated', value);
    } catch (_) {}
  }
}

function setStoredUserName(displayName) {
  if (!displayName) return;
  try {
    sessionStorage.setItem('user-name', displayName);
  } catch (_) {
    try { localStorage.setItem('user-name', displayName); } catch (_) {}
    return;
  }
  try { localStorage.removeItem('user-name'); } catch (_) {}
}

// --- DIRECT PLAN FETCH FROM D1 VIA API (navigation-independent) ---
// Routes through PlanCache when available to deduplicate concurrent requests.
async function fetchPlanFromAPI() {
  try {
    const user = auth.currentUser;
    if (!user) {
      console.log('🔍 fetchPlanFromAPI: no currentUser');
      return null;
    }
    const idToken = await user.getIdToken();
    if (!idToken) {
      console.log('🔍 fetchPlanFromAPI: no idToken');
      return null;
    }
    // Use PlanCache to deduplicate concurrent /api/plan/me calls
    if (window.PlanCache) {
      const result = await window.PlanCache.getPlan(idToken);
      const plan = result && result.plan;
      console.log(`📊 fetchPlanFromAPI (via PlanCache): plan="${plan}"`);
      return plan || null;
    }
    // Fallback: direct fetch if PlanCache not loaded yet
    console.log(`🔍 fetchPlanFromAPI: calling /api/plan/me for uid=${user.uid}`);
    const res = await fetch('/api/plan/me', { headers: { Authorization: `Bearer ${idToken}` } });
    if (!res.ok) {
      console.log(`🔍 fetchPlanFromAPI: API returned ${res.status}`);
      return null;
    }
    const data = await res.json();
    console.log(`📊 fetchPlanFromAPI: API returned plan="${data?.plan}"`);
    return data?.plan || null;
  } catch (e) {
    console.log('ℹ️ Direct plan API fetch unavailable, will use fallback:', e.message || 'network error');
    return null;
  }
}

async function runWithTimeout(label, task, timeoutMs = 8000) {
  let timeoutId = null;
  try {
    await Promise.race([
      Promise.resolve().then(task),
      new Promise((_, reject) => {
        timeoutId = setTimeout(() => {
          const error = new Error(`${label} timed out after ${timeoutMs}ms`);
          error.timedOut = true; // The task may still finish later.
          reject(error);
        }, timeoutMs);
      })
    ]);
    return true;
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
  }
}

async function runNonCriticalTask(label, task, timeoutMs = 8000) {
  try {
    await runWithTimeout(label, task, timeoutMs);
    return true;
  } catch (error) {
    console.warn(`[AUTH] ${label} skipped:`, error);
    return false;
  }
}

function getVerificationActionCodeSettings() {
  const fallbackUrl = `${PROD_APP_ORIGIN}${VERIFICATION_ACTION_PATH}`;
  if (typeof window === 'undefined' || !window.location) {
    return { url: fallbackUrl };
  }

  const { origin, protocol, hostname } = window.location;
  const isHttpOrigin = protocol === 'https:' || protocol === 'http:';
  const isKnownHost = [
    'app.jobhackai.io',
    'jobhackai.io',
    'www.jobhackai.io',
    'qa.jobhackai.io',
    'dev.jobhackai.io',
    'localhost',
    '127.0.0.1'
  ].includes((hostname || '').toLowerCase());
  const actionUrl = (isHttpOrigin && isKnownHost)
    ? `${origin}${VERIFICATION_ACTION_PATH}`
    : fallbackUrl;

  const toolReturn = createAuthToolReturn(window.location);
  const continuation = new URL(actionUrl);
  // Keep the already-validated origin and carry only the allowlisted tool path.
  continuation.search = new URL(toolReturn.carryTo(actionUrl), actionUrl).search;
  return { url: continuation.href };
}

function isRecoverableActionSettingsError(error) {
  const code = String(error?.code || '').toLowerCase();
  const message = String(error?.message || '').toLowerCase();
  return ACTION_SETTINGS_RECOVERABLE_CODES.has(code)
    || message.includes('continue uri')
    || message.includes('continue url')
    || message.includes('unauthorized domain');
}

// Set persistence once; fallback to in-memory if browser persistence fails (e.g., IndexedDB blocked)
(async () => {
  try {
    await setPersistence(auth, browserSessionPersistence);
  } catch (error) {
    console.error('Error setting persistence (browserSessionPersistence). Falling back to inMemoryPersistence:', error);
    try {
      await setPersistence(auth, inMemoryPersistence);
      console.log('✅ Using in-memory persistence fallback');
    } catch (memErr) {
      console.error('Failed to set inMemoryPersistence:', memErr);
    }
  }
})();

// Google Auth Provider
const googleProvider = new GoogleAuthProvider();
googleProvider.setCustomParameters({
  prompt: 'select_account'
});

/**
 * User Database Management
 * Integrates with existing localStorage user database
 */
class UserDatabase {
  static DB_KEY = 'user-db';
  static BACKUP_KEY = 'user-db-backup';

  static getPrimaryStorage() {
    try {
      return sessionStorage;
    } catch (_) {
      return localStorage;
    }
  }

  static clearLegacyLocalCopies() {
    try {
      localStorage.removeItem(this.DB_KEY);
      localStorage.removeItem(this.BACKUP_KEY);
    } catch (_) {}
  }

  static shouldClearLegacyLocalCopies(primaryStorage) {
    try {
      return primaryStorage === sessionStorage;
    } catch (_) {
      return false;
    }
  }

  static getDB() {
    try {
      const primaryStorage = this.getPrimaryStorage();
      const primaryData = primaryStorage.getItem(this.DB_KEY);
      if (primaryData) {
        return JSON.parse(primaryData);
      }

      const legacyData = localStorage.getItem(this.DB_KEY);
      if (!legacyData) {
        return {};
      }

      const parsed = JSON.parse(legacyData);
      try {
        primaryStorage.setItem(this.DB_KEY, legacyData);
        primaryStorage.setItem(this.BACKUP_KEY, localStorage.getItem(this.BACKUP_KEY) || legacyData);
        if (this.shouldClearLegacyLocalCopies(primaryStorage)) {
          this.clearLegacyLocalCopies();
        }
      } catch (_) {}
      return parsed;
    } catch (error) {
      console.error('Error loading user database:', error);
      return {};
    }
  }

  static saveDB(db) {
    try {
      const serialized = JSON.stringify(db);
      const primaryStorage = this.getPrimaryStorage();
      primaryStorage.setItem(this.DB_KEY, serialized);
      primaryStorage.setItem(this.BACKUP_KEY, serialized);
      if (this.shouldClearLegacyLocalCopies(primaryStorage)) {
        this.clearLegacyLocalCopies();
      }
    } catch (error) {
      console.error('Error saving user database:', error);
    }
  }

  static createOrUpdateUser(email, userData = {}) {
    const db = this.getDB();

    if (!db[email]) {
      // Create new user
      db[email] = {
        plan: userData.plan || 'free',
        firstName: userData.firstName || '',
        lastName: userData.lastName || '',
        cards: [],
        created: new Date().toISOString(),
        lastLogin: new Date().toISOString(),
        firebaseUid: userData.uid || null
      };
    } else {
      // Update existing user
      db[email].lastLogin = new Date().toISOString();
      if (userData.firstName) db[email].firstName = userData.firstName;
      if (userData.lastName) db[email].lastName = userData.lastName;
      if (userData.uid) db[email].firebaseUid = userData.uid;
      if (userData.plan) db[email].plan = userData.plan;
    }

    this.saveDB(db);
    return db[email];
  }

  static getUser(email) {
    const db = this.getDB();
    return db[email] || null;
  }
}

/**
 * Decode JWT token to extract payload (for LinkedIn token restoration)
 */
function decodeJwtPayload(token) {
  try {
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const payload = parts[1];
    // Base64URL decode - add padding before calling atob()
    let base64 = payload.replace(/-/g, '+').replace(/_/g, '/');
    // Add padding (Base64URL doesn't include padding, but atob() requires it)
    while (base64.length % 4) {
      base64 += '=';
    }
    const decoded = atob(base64);
    return JSON.parse(decoded);
  } catch (e) {
    console.error('Failed to decode JWT:', e);
    return null;
  }
}

function restoreLinkedInUserFromStoredTokens(context = 'fallback') {
  const candidates = [];
  try {
    const firebaseIdToken = getIdTokenSync();
    if (firebaseIdToken) candidates.push(firebaseIdToken);
  } catch (_) {}
  try {
    const oidcToken = sessionStorage.getItem('linkedin_oidc_id_token');
    if (oidcToken && !candidates.includes(oidcToken)) candidates.push(oidcToken);
  } catch (_) {}

  for (const token of candidates) {
    const payload = decodeJwtPayload(token);
    if (!payload || !(payload.user_id || payload.sub)) continue;
    const uid = payload.user_id || payload.sub;
    const email = payload.email || '';
    if (email && email.trim() !== '') {
      console.log(`✅ Restored LinkedIn session from stored tokens (${context})`);
      return { uid, email };
    }
  }

  return null;
}

/**
 * Authentication Manager
 */
// The logout intent lives in the tab from the click on Log out until the login
// page sees Firebase report no session. One that never got there (the login
// page did not load) lapses, so it cannot sign anyone out much later.
const LOGOUT_INTENT_LIFETIME_MS = 5 * 60 * 1000;
function pendingLogoutIntent() {
  try {
    if (sessionStorage.getItem('logout-intent') !== '1') return false;
    const setAt = Number(sessionStorage.getItem('logout-intent-at'));
    // No time recorded: set by an earlier copy of the navigation script.
    if (!Number.isFinite(setAt) || setAt <= 0 || Date.now() - setAt <= LOGOUT_INTENT_LIFETIME_MS) return true;
    sessionStorage.removeItem('logout-intent');
    sessionStorage.removeItem('logout-intent-at');
  } catch (_) {}
  return false;
}

// Runs while this script loads, before Firebase has read what the tab kept.
// After a logout that the login page has not confirmed yet, anything left of
// the session is removed here, so Firebase starts signed out: nothing is
// signed out afterwards and no other tab is told a second time.
function dropKeptSession() {
  for (const storage of getStorageBackends()) clearFirebaseAuthShards(storage);
  clearTokens();
  try { sessionStorage.removeItem('linkedin_oidc_id_token'); } catch (_) {}
}

class AuthManager {
  constructor() {
    this.currentUser = null;
    this.authStateListeners = [];
    // Tri-state auth pattern: null = unknown, user object = authenticated, false = explicitly unauthenticated
    this._authReady = false; // Flag indicating Firebase has resolved initial auth state
    this._authReadyPromise = null;
    this._authReadyResolver = null;
    this._authReadyDispatched = false;
    this._redirectProcessing = false;
    this._pendingAuthUser = null;
    this._pendingAuthState = null;
    this._explicitSignOutInProgress = false;
    this._linkedInSessionRestoreInFlight = false;
    this._linkedInSessionRestorePromise = null;
    // Resolves once Firebase reports no session on this page.
    this._finishingLogout = false;
    this._signedOutPromise = new Promise(resolve => { this._signedOutResolver = resolve; });
    this._initializeAuthReady();
    this._redirectProcessing = this._isGoogleRedirectInProgress();
    // A logout on the previous page that the login page has not confirmed yet.
    // What the tab kept of that session is dropped before Firebase reads it.
    // Returning from a Google sign in is newer than any logout: the first
    // state Firebase reports there is the new account, so the rule is off.
    this._logoutPendingAtLoad = !this._redirectProcessing && pendingLogoutIntent();
    this._firstAuthStateSeen = false;
    // Settles when the first report was no session, or when a session Firebase
    // kept somewhere else has been signed out. An email sign in waits for it,
    // so that sign out can never land after the new account.
    this._keptSessionSettled = Promise.resolve();
    if (this._logoutPendingAtLoad) {
      dropKeptSession();
      this._keptSessionSettled = new Promise(resolve => { this._keptSessionSettledResolver = resolve; });
    }
    this.setupAuthStateListener();
    this._redirectResultHandled = false;
    this._handleRedirectResult();
    // Expose globally for consumers that can't import modules
    try {
      window.FirebaseAuthManager = this;
      // Also expose currentUser directly for easier access
      window.FirebaseAuthManager.currentUser = this.currentUser;
    } catch (_) { /* no-op */ }
  }

  /**
   * Initialize the auth ready promise/resolver for tri-state pattern
   */
  _initializeAuthReady() {
    this._authReadyPromise = new Promise((resolve) => {
      this._authReadyResolver = resolve;
    });
  }

  /**
   * Clear potentially stale auth-related localStorage entries
   * Used when Firebase initializes with no user to avoid fallback auth state.
   */
  _clearStaleAuthStorage(reason = 'unauthenticated') {
    try {
      const cleared = [];
      const isExplicitSignOut = reason === 'firebase-auth-signed-out' && this._explicitSignOutInProgress;
      let hadSessionFirebaseAuthShard = false;
      try {
        hadSessionFirebaseAuthShard = hasFirebaseAuthShard(window.sessionStorage);
      } catch (_) {}
      // Only explicit sign-out should mutate the shared localStorage auth flag. Passive
      // onAuthStateChanged(null) is tab-local under browserSessionPersistence; changing the
      // shared flag would perturb auth checks in other tabs.
      try {
        if (isExplicitSignOut) {
          localStorage.setItem('user-authenticated', 'false');
        }
      } catch (_) {}
      try { sessionStorage.setItem('user-authenticated', 'false'); } catch (_) {}
      // NOTE: Do NOT call clearAuthCookies() here. On the marketing site, Firebase has no
      // local session and fires onAuthStateChanged(null) which calls this method. Clearing
      // the cross-domain cookie here would undo the auth hint set by app.jobhackai.io.
      // Cookies are only cleared on explicit logout in signOutUser().
      cleared.push('user-authenticated');

      const storagesToClear = isExplicitSignOut ? getStorageBackends() : [sessionStorage];
      ['user-email', 'auth-user'].forEach((key) => {
        for (const storage of storagesToClear) {
          try {
            storage.removeItem(key);
            cleared.push(key);
          } catch (_) {}
        }
      });

      if (isExplicitSignOut) {
        ['user-plan', 'dev-plan', 'user-name'].forEach((key) => {
          for (const storage of storagesToClear) {
            try {
              storage.removeItem(key);
              cleared.push(key);
            } catch (_) {}
          }
        });
      }

      for (const storage of storagesToClear) {
        cleared.push(...clearFirebaseAuthShards(storage));
      }
      if (!isExplicitSignOut && reason === 'firebase-auth-signed-out' && hadSessionFirebaseAuthShard) {
        // Only clear legacy localStorage shards when this tab already had session
        // Firebase evidence. A cold passive null auth callback must not erase the
        // shared fallback evidence other tabs and static pages can still inspect.
        try {
          cleared.push(...clearFirebaseAuthShards(window.localStorage));
        } catch (_) {}
      }
      if (isExplicitSignOut) {
        try {
          sessionStorage.removeItem(UserDatabase.DB_KEY);
          sessionStorage.removeItem(UserDatabase.BACKUP_KEY);
        } catch (_) {}
        UserDatabase.clearLegacyLocalCopies();
      }

      if (cleared.length > 0) {
        console.log(`[AUTH] Cleared stale auth storage (${reason}):`, cleared);
      }
    } catch (err) {
      console.warn('[AUTH] Failed to clear stale auth storage:', err?.message || err);
    }
  }

  /**
   * Mark auth as ready and resolve waiting promises
   * Called when Firebase onAuthStateChanged fires for the first time
   */
  _markAuthReady(user) {
    if (this._authReady) {
      // Already marked as ready, just update currentUser
      return;
    }
    this._authReady = true;
    this.currentUser = user || null;
    if (window.FirebaseAuthManager) {
      window.FirebaseAuthManager.currentUser = this.currentUser;
    }
    try {
      window.__REAL_AUTH_READY = true;       // authoritative flag used across app
      window.__firebaseAuthReadyFired = true; // legacy flag for backward compatibility (real only)
    } catch (_) {}
    // Resolve the promise
    if (this._authReadyResolver) {
      this._authReadyResolver(user || null);
      this._authReadyResolver = null; // Clear resolver after resolving
    }
  }

  /**
   * Check if auth state has been resolved (tri-state pattern)
   * @returns {boolean} true if Firebase has determined auth state (even if no user)
   */
  isAuthReady() {
    return this._authReady;
  }

  _isEdgeBrowser() {
    try {
      return /Edg\//.test(navigator.userAgent);
    } catch (_) {
      return false;
    }
  }

  _getGoogleRedirectFlagKey() {
    return 'google-redirect-in-progress';
  }

  _isGoogleRedirectInProgress() {
    try {
      return sessionStorage.getItem(this._getGoogleRedirectFlagKey()) === '1';
    } catch (_) {
      return false;
    }
  }

  _setGoogleRedirectInProgress() {
    try {
      sessionStorage.setItem(this._getGoogleRedirectFlagKey(), '1');
    } catch (_) { /* no-op */ }
  }

  _clearGoogleRedirectInProgress() {
    try {
      sessionStorage.removeItem(this._getGoogleRedirectFlagKey());
    } catch (_) { /* no-op */ }
  }

  async _handleRedirectResult() {
    if (this._redirectResultHandled) return;
    this._redirectResultHandled = true;
    const redirectExpected = this._isGoogleRedirectInProgress();
    if (redirectExpected) {
      this._redirectProcessing = true;
    }
    try {
      const result = await getRedirectResult(auth);
      if (!result || !result.user) {
        if (this._isGoogleRedirectInProgress()) {
          console.log('ℹ️ No redirect result returned; clearing redirect-in-progress flag');
          this._clearGoogleRedirectInProgress();
        }
        if (redirectExpected) {
          this._finishRedirectProcessing();
        }
        return;
      }
      console.log('✅ Google redirect sign-in result received');
      markSignInConfirmed('google-redirect');
      const completed = this._completeGoogleSignIn(result.user);
      // Before the page is told it may navigate: the next page sends the event.
      if (completed.success) holdSignupReceipt(result.user, getAdditionalUserInfo(result)?.isNewUser, 'google');
      this._finishRedirectProcessing();
    } catch (error) {
      console.warn('Google redirect result handling failed:', error);
      this._clearGoogleRedirectInProgress();
      if (redirectExpected) {
        this._finishRedirectProcessing();
      }
    }
  }

  _finalizeAuthReady(user) {
    if (this._authReadyDispatched) return;
    this._markAuthReady(user || null);
    this._authReadyDispatched = true;
    console.log('🔥 Dispatching firebase-auth-ready event');
    document.dispatchEvent(new CustomEvent("firebase-auth-ready", {
      detail: { user: user || null, realAuthReady: true }
    }));
  }

  _finishRedirectProcessing() {
    if (!this._redirectProcessing) return;
    this._redirectProcessing = false;
    this._clearGoogleRedirectInProgress();
    if (!this._authReadyDispatched) {
      const readyUser = this._pendingAuthUser || this.currentUser || null;
      this._pendingAuthUser = null;
      this._finalizeAuthReady(readyUser);
    }
    this._flushPendingAuthState();
  }

  _flushPendingAuthState() {
    if (!this._pendingAuthState) return;
    const { user, userRecord } = this._pendingAuthState;
    this._pendingAuthState = null;
    this.notifyAuthStateChange(user, userRecord, { force: true });
  }

  _shouldUseRedirectFallback(error) {
    if (!error) return false;
    const code = error.code || '';
    const redirectEligible = new Set([
      'auth/popup-closed-by-user',
      'auth/cancelled-popup-request',
      'auth/popup-blocked'
    ]);
    if (!redirectEligible.has(code)) return false;
    if (code === 'auth/popup-blocked') return true;
    return this._isEdgeBrowser();
  }

  async _startGoogleRedirectFallback(error) {
    if (this._isGoogleRedirectInProgress()) {
      console.warn('Google redirect fallback already in progress');
      return false;
    }
    console.warn('Starting Google redirect fallback:', error?.code || error?.message || 'unknown error');
    this._setGoogleRedirectInProgress();
    try {
      await signInWithRedirect(auth, googleProvider);
      return true;
    } catch (err) {
      this._clearGoogleRedirectInProgress();
      console.error('Google redirect fallback failed to start:', err);
      return false;
    }
  }

  // Initialize free ATS credit for new users
  async initializeFreeATSCredit(uid) {
    try {
      // Check if credit already initialized
      const creditKey = `creditsByUid:${uid}`;
      const existing = localStorage.getItem(creditKey);

      if (existing) {
        console.log('✅ ATS credit already initialized');
        return JSON.parse(existing);
      }

      // Initialize 1 lifetime credit
      const credits = { ats_free_lifetime: 1 };
      localStorage.setItem(creditKey, JSON.stringify(credits));
      console.log('✅ Initialized 1 free lifetime ATS credit');

      return credits;
    } catch (e) {
      console.warn('Failed to initialize ATS credit:', e);
      return { ats_free_lifetime: 0 };
    }
  }

  setupAuthStateListener() {
    onAuthStateChanged(auth, async (user) => {
      console.log('🔥 Firebase auth state changed:', user ? `User: ${user.email}` : 'No user');

      // ✅ CRITICAL: Check for logout-intent FIRST before setting currentUser or dispatching event
      // This prevents race conditions where Firebase auth persistence restores user during logout
      let effectiveUser = user;
      const keptFromLogout = this._logoutPendingAtLoad && !this._firstAuthStateSeen;
      this._firstAuthStateSeen = true;
      if (user) {
        const logoutIntent = sessionStorage.getItem('logout-intent');
        if (logoutIntent === '1' || keptFromLogout) {
          console.log('🚫 Logout in progress, ignoring auth state change and preventing user restoration');
          effectiveUser = null; // Treat as logged out for this callback
          // Firebase kept the session somewhere this script could not clear
          // while loading. Sign it out here; the null state that follows
          // confirms it.
          this._finishLogout();
        }
      } else {
        this._keptSessionSettledResolver?.();
        this._signedOutResolver();
      }

      // ✅ LinkedIn token restoration: If Firebase SDK sees no user but LinkedIn tokens exist, restore session
      // Check logout-intent FIRST to prevent restoration during logout
      // Note: If SDK sign-in succeeded during initial auth, Firebase SDK auth persistence will handle restoration automatically
      // This fallback is only for cases where SDK sign-in wasn't used (legacy) or failed
      if (!effectiveUser && tokenManagerIsAuthenticated()) {
        const logoutIntent = sessionStorage.getItem('logout-intent');
        if (logoutIntent === '1') {
          console.log('🚫 Logout in progress, skipping LinkedIn token restoration');
        } else {
          // Try to restore SDK auth state using stored LinkedIn OIDC id_token if available
          const storedOidcToken = sessionStorage.getItem('linkedin_oidc_id_token');
          if (storedOidcToken) {
            if (this._linkedInSessionRestoreInFlight) {
              console.log('⏳ LinkedIn SDK restore already in progress; waiting for restore result');
              const restorePromise = this._linkedInSessionRestorePromise;
              try {
                const result = restorePromise ? await restorePromise : null;
                effectiveUser = result?.user || auth.currentUser || restoreLinkedInUserFromStoredTokens('restore in flight');
              } catch (err) {
                console.warn('LinkedIn SDK restore in flight failed:', err);
                effectiveUser = restoreLinkedInUserFromStoredTokens('restore in flight fallback');
              }
            } else {
              this._linkedInSessionRestoreInFlight = true;
              try {
                // Wait for the SDK restore attempt to resolve before deciding this is a signed-out state.
                // A successful restore will trigger a second onAuthStateChanged callback with the SDK user.
                const provider = new OAuthProvider('oidc.linkedin.com');
                const credential = provider.credential({ idToken: storedOidcToken });
                this._linkedInSessionRestorePromise = signInWithCredential(auth, credential);
                const result = await this._linkedInSessionRestorePromise;
                console.log('✅ Signed into Firebase SDK using stored LinkedIn OIDC token');
                effectiveUser = result?.user || auth.currentUser;
              } catch (err) {
                console.warn('Could not restore SDK auth with stored OIDC token:', err);
                effectiveUser = restoreLinkedInUserFromStoredTokens('fallback');
              } finally {
                this._linkedInSessionRestoreInFlight = false;
                this._linkedInSessionRestorePromise = null;
              }
            }
          } else {
            // No OIDC token stored - fall back to plain object (legacy behavior)
            effectiveUser = restoreLinkedInUserFromStoredTokens('plain object fallback');
          }
        }
      }

      // ✅ CRITICAL FIX: Set currentUser BEFORE dispatching event to prevent race condition
      // This ensures getCurrentUser() returns the correct value when navigation event handler runs
      this.currentUser = effectiveUser;
      // Update the exposed currentUser property immediately
      if (window.FirebaseAuthManager) {
        window.FirebaseAuthManager.currentUser = effectiveUser;
        console.log('🔥 Updated window.FirebaseAuthManager.currentUser:', effectiveUser ? `User: ${effectiveUser.email}` : 'null');
      }

      // ✅ TRI-STATE PATTERN: Mark auth as ready on first onAuthStateChanged call
      // This ensures waitForAuthReady() resolves even if user is null
      if (!this._authReadyDispatched) {
        if (this._redirectProcessing) {
          this._pendingAuthUser = effectiveUser;
          console.log('⏳ Auth ready deferred until redirect processing completes');
        } else {
          // ✅ CRITICAL: Dispatch firebase-auth-ready event AFTER currentUser is set
          // This ensures pages waiting for this event (like navigation.js) can reliably call getCurrentUser()
          // The event represents "auth state is ready", not necessarily "user is logged in".
          this._finalizeAuthReady(effectiveUser);
        }
      }

      // If logout-intent was detected, stop processing here
      if (effectiveUser === null && user !== null) {
        // Event already dispatched above with null user, so pages can proceed
        return;
      }

      // Every signed in page sends the Terms acceptance this browser still
      // holds for this account, if any: one not yet confirmed, or one this tab
      // held for the Google redirect or LinkedIn same window sign in it just
      // completed. At most one request per page load; nothing here waits for it.
      if (effectiveUser) retryPendingTermsAcceptance(effectiveUser);

      // effectiveUser is now guaranteed to match this.currentUser

      if (effectiveUser && typeof effectiveUser.reload === 'function') {
        // Firebase SDK user (Google/Email auth)
        const user = effectiveUser;

        // ✅ CRITICAL: Set localStorage IMMEDIATELY (sync, before any await)
        // This prevents race conditions with static-auth-guard.js
        setStoredAuthFlag(true);
        // SECURITY: Do NOT store email, uid, or auth-user object in localStorage
        // Email/UID available via Firebase auth.currentUser when needed
        // Cache user name for account settings page performance
        if (user.displayName) {
          setStoredUserName(user.displayName);
        }
        console.log('✅ localStorage synced immediately for auth guards');

        // User is signed in - now do async operations
        // Initialize free ATS credit for new users
        await this.initializeFreeATSCredit(user.uid);

        const userData = {
          uid: user.uid,
          email: user.email,
          firstName: user.displayName ? user.displayName.split(' ')[0] : '',
          lastName: user.displayName ? user.displayName.split(' ').slice(1).join(' ') : '',
        };


        // CRITICAL: Prioritize fresh plan selections over existing plans
        let pendingSelection = null;
        let pendingTs = 0;
        try {
          const stored = sessionStorage.getItem('selectedPlan');
          if (stored) {
            const data = JSON.parse(stored);
            pendingSelection = data.planId;
            pendingTs = data.timestamp || 0;
          }
        } catch (e) {
          console.warn('Failed to parse selectedPlan from sessionStorage:', e);
        }
        const isFreshSelection = Date.now() - pendingTs < 2 * 60 * 1000; // 2 minutes

        let actualPlan = 'free';

        if (pendingSelection && pendingSelection !== 'free' && isFreshSelection) {
          actualPlan = pendingSelection === 'trial' ? 'pending' : pendingSelection;
          console.log('✅ Using fresh plan selection in auth listener:', actualPlan);
        } else {
          // Fetch plan via centralized PlanCache (deduplicates concurrent requests)
          let kvPlan = null;
          try {
            const idToken = await user.getIdToken();
            if (window.PlanCache) {
              const result = await window.PlanCache.getPlan(idToken);
              kvPlan = result && result.plan;
              if (kvPlan) console.log('✅ Fetched plan via PlanCache:', kvPlan);
            } else {
              kvPlan = await fetchPlanFromAPI();
              if (kvPlan) console.log('✅ Fetched plan directly from API (PlanCache not loaded):', kvPlan);
            }
          } catch (e) {
            console.warn('Could not fetch plan from API:', e);
          }

          if (kvPlan && kvPlan !== 'free') {
            actualPlan = kvPlan;
            console.log('✅ Retrieved user plan from D1 (via API):', actualPlan);
          } else if (!kvPlan) {
            // API fetch returned null: default to free (D1 is the source of truth, no email-based lookup)
            actualPlan = 'free';
            console.log('ℹ️ Using default plan (API unavailable). D1 is source of truth.');
          }
        }

        // Update local database with correct plan
        const userRecord = UserDatabase.createOrUpdateUser(user.email, {
          ...userData,
          plan: actualPlan
        });

        // Update navigation state with correct plan
        if (window.JobHackAINavigation) {
          window.JobHackAINavigation.setAuthState(true, actualPlan);
        }

        // Set cross-subdomain auth cookies for marketing site nav
        setAuthCookies(actualPlan, user.emailVerified === true);
        const clearedLegacyAuthKeys = clearLegacyLocalFirebaseAuthShards();
        if (clearedLegacyAuthKeys.length > 0) {
          console.log('🧹 Cleared legacy local Firebase auth shards after session restore:', clearedLegacyAuthKeys);
        }
        if (UserDatabase.shouldClearLegacyLocalCopies(UserDatabase.getPrimaryStorage())) {
          UserDatabase.clearLegacyLocalCopies();
        }

        // Notify listeners
        this.notifyAuthStateChange(user, userRecord);
      } else if (effectiveUser) {
        // LinkedIn token-based user (plain object, not Firebase SDK user)
        // Set localStorage and navigation state
        setStoredAuthFlag(true);

        // Check if this is a same-window fallback that needs user initialization
        const pendingInit = sessionStorage.getItem('linkedin_pending_init');
        if (pendingInit === '1') {
          // Same-window fallback: perform full user initialization
          sessionStorage.removeItem('linkedin_pending_init');
          const uid = effectiveUser.uid;
          const email = effectiveUser.email;

          try {
            // CRITICAL: Prioritize newly selected plan over existing plans (same as popup flow)
            const selectedPlan = this.getSelectedPlan();
            let actualPlan = 'free';

            if (selectedPlan && selectedPlan !== 'free') {
              actualPlan = selectedPlan === 'trial' ? 'pending' : selectedPlan;
              console.log('✅ Using newly selected plan for LinkedIn sign-in (same-window):', actualPlan);
            } else {
              // Fetch plan from API using PlanCache (deduplicated)
              const idToken = getIdTokenSync();
              let kvPlan = null;
              if (window.PlanCache && idToken) {
                window.PlanCache.invalidate();
                const result = await window.PlanCache.getPlan(idToken);
                kvPlan = result && result.plan ? result : null;
              } else {
                kvPlan = await apiFetchJSON('/api/plan/me');
              }
              if (kvPlan?.plan) {
                actualPlan = kvPlan.plan;
                console.log('✅ Fetched plan from API during LinkedIn sign-in (same-window):', actualPlan);
              }
            }

            // Extract name from email (LinkedIn doesn't provide displayName in REST response)
            const emailParts = email.split('@')[0].split('.');
            const firstName = emailParts[0] || '';
            const lastName = emailParts.slice(1).join(' ') || '';

            const userData = {
              uid,
              firstName,
              lastName,
              plan: actualPlan
            };

            // Update local database
            UserDatabase.createOrUpdateUser(email, userData);

            // Initialize free account tracking for new free users
            if (actualPlan === 'free') {
              if (window.freeAccountManager) {
                window.freeAccountManager.initializeForNewUser();
              }
            }

            if (window.JobHackAINavigation) {
              window.JobHackAINavigation.setAuthState(true, actualPlan);
            }
            setAuthCookies(actualPlan);
            this.notifyAuthStateChange(effectiveUser, null);
          } catch (e) {
            console.warn('Could not initialize LinkedIn user:', e);
            if (window.JobHackAINavigation) {
              window.JobHackAINavigation.setAuthState(true, 'free');
            }
            setAuthCookies('free');
            this.notifyAuthStateChange(effectiveUser, null);
          }
        } else {
          // Normal token restoration (page refresh) - just fetch plan and set state
          try {
            const idToken = getIdTokenSync();
            let kvPlan = null;
            if (window.PlanCache && idToken) {
              const result = await window.PlanCache.getPlan(idToken);
              kvPlan = result && result.plan ? result : null;
            } else {
              kvPlan = await apiFetchJSON('/api/plan/me');
            }
            const actualPlan = kvPlan?.plan || 'free';
            if (window.JobHackAINavigation) {
              window.JobHackAINavigation.setAuthState(true, actualPlan);
            }
            setAuthCookies(actualPlan);
            this.notifyAuthStateChange(effectiveUser, null);
          } catch (e) {
            console.warn('Could not fetch plan for LinkedIn user:', e);
            if (window.JobHackAINavigation) {
              window.JobHackAINavigation.setAuthState(true, 'free');
            }
            setAuthCookies('free');
            this.notifyAuthStateChange(effectiveUser, null);
          }
        }
      } else {
        // User is signed out - clear immediately
        this._clearStaleAuthStorage('firebase-auth-signed-out');

        if (window.JobHackAINavigation) {
          window.JobHackAINavigation.setAuthState(false, 'visitor');
        }

        this.notifyAuthStateChange(null, null);
      }
      // A new account confirmed on the page before this one: send its event.
      sendHeldSignup(effectiveUser);
    });
  }

  notifyAuthStateChange(user, userRecord, options = {}) {
    if (this._redirectProcessing && !options.force) {
      this._pendingAuthState = { user, userRecord };
      console.log('⏳ Deferring auth state change notification until redirect processing completes');
      return;
    }
    this.authStateListeners.forEach(listener => {
      try {
        listener(user, userRecord);
      } catch (error) {
        console.error('Error in auth state listener:', error);
      }
    });
  }

  // Returns a function that removes the listener. The callback can run before
  // this returns (the session is already known), so a callback must not use
  // that function; a failing callback never stops the caller.
  onAuthStateChange(callback) {
    this.authStateListeners.push(callback);
    const unsubscribe = () => {
      this.authStateListeners = this.authStateListeners.filter(listener => listener !== callback);
    };

    // Immediately call with current state
    if (this.currentUser && !this._redirectProcessing) {
      // Note: UserDatabase.getUser is only for non-plan data (name, etc.)
      // Plan data comes from D1 via API, not from email-based lookup
      const userRecord = UserDatabase.getUser(this.currentUser.email);
      try {
        callback(this.currentUser, userRecord);
      } catch (error) {
        console.error('Error in auth state listener:', error);
      }
    } else if (this.currentUser && this._redirectProcessing) {
      console.log('⏳ Skipping immediate auth state callback during redirect processing');
    }
    return unsubscribe;
  }

  /**
   * Sign up with email and password
   */
  async signUp(email, password, firstName, lastName) {
    try {
      // Only after a logout this page has not confirmed yet (see constructor).
      if (this._logoutPendingAtLoad) await this._keptSessionSettled;
      // Create user account
      const userCredential = await createUserWithEmailAndPassword(auth, email, password);
      const user = userCredential.user;
      markSignInConfirmed('email-signup');

      // The account exists. Its display name and its verification email are
      // left to the verify email page, which opens next: this page only notes
      // them on the device and leaves. A device that cannot keep the note
      // gets both done here, as before.
      const followUp = { displayName: `${firstName || ''} ${lastName || ''}`.trim() };
      let verificationEmailSent = null;
      if (!holdSignupFollowUp(user, followUp)) {
        const done = await this.completeSignupFollowUp(user, followUp);
        verificationEmailSent = typeof done === 'boolean' ? done : null;
      }

      // Create user record in local database
      const selectedPlan = this.getSelectedPlan();
      const userData = {
        uid: user.uid,
        firstName: firstName || '',
        lastName: lastName || '',
        plan: selectedPlan || 'free'
      };

      UserDatabase.createOrUpdateUser(email, userData);

      // Initialize free account tracking for new free users
      if (userData.plan === 'free') {
        if (window.freeAccountManager) {
          window.freeAccountManager.initializeForNewUser();
        }
      }

      // Ensure navigation/auth state is in sync immediately to prevent race conditions
      if (window.JobHackAINavigation) {
        try {
          window.JobHackAINavigation.setAuthState(true, userData.plan || 'free');
        } catch (e) {
          console.warn('setAuthState failed during signUp:', e);
        }
      }
      return { success: true, user, verificationEmailSent };
    } catch (error) {
      console.error('Sign up error:', error);
      return { success: false, error: this.getErrorMessage(error) };
    }
  }

  /**
   * Sign in with email and password
   */
  async signIn(email, password) {
    try {
      // Only after a logout this page has not confirmed yet (see constructor).
      if (this._logoutPendingAtLoad) await this._keptSessionSettled;
      const userCredential = await signInWithEmailAndPassword(auth, email, password);
      const user = userCredential.user;
      markSignInConfirmed('email-login');

      // Firebase confirmed the credentials. From here on nothing waits for the
      // network: the page that opens next reads the plan from the API (the
      // auth state listener above), so this page only records the sign in on
      // the device and returns.
      try { window.PlanCache?.invalidate?.(); } catch (_) {}
      UserDatabase.createOrUpdateUser(email, { uid: user.uid });
      setStoredAuthFlag(true);
      // SECURITY: Do NOT store email in localStorage
      if (user.displayName) {
        setStoredUserName(user.displayName);
      }
      setAuthCookies(null, user.emailVerified === true);
      if (window.JobHackAINavigation) {
        window.JobHackAINavigation.setAuthState(true);
      }

      return { success: true, user };
    } catch (error) {
      console.error('Sign in error:', error);
      return { success: false, error: this.getErrorMessage(error) };
    }
  }

  /**
   * Sign in with Google
   */
  // Records a confirmed Google sign in on the device. Synchronous: nothing
  // here waits for the network. The plan is only known when it was just
  // chosen on the pricing page; otherwise the page that opens next reads it
  // from the API (the auth state listener above).
  _completeGoogleSignIn(user) {
    // Extract name from display name
    const nameParts = user.displayName ? user.displayName.split(' ') : ['', ''];

    // CRITICAL: Prioritize newly selected plan over existing plans
    const selectedPlan = this.getSelectedPlan();
    let actualPlan = null;

    if (selectedPlan && selectedPlan !== 'free') {
      actualPlan = selectedPlan === 'trial' ? 'pending' : selectedPlan;
      console.log('✅ Using newly selected plan for Google sign-in:', actualPlan);
    } else {
      try { window.PlanCache?.invalidate?.(); } catch (_) {}
    }

    const userData = {
      uid: user.uid,
      firstName: nameParts[0] || '',
      lastName: nameParts.slice(1).join(' ') || '',
      ...(actualPlan ? { plan: actualPlan } : {})
    };

    UserDatabase.createOrUpdateUser(user.email, userData);

    // Ensure navigation/auth state is updated immediately (avoid redirect race)
    try {
      setStoredAuthFlag(true);
      // SECURITY: Do NOT store email in localStorage
      if (user.displayName) {
        setStoredUserName(user.displayName);
      }
      setAuthCookies(actualPlan, user.emailVerified === true);
      if (window.JobHackAINavigation) {
        window.JobHackAINavigation.setAuthState(true, actualPlan);
      }
    } catch (e) {
      console.warn('auth state persist failed during Google sign-in:', e);
    }

    // Initialize free account tracking unless a paid plan was just chosen
    // (it only acts for an account whose stored plan is free).
    if (!actualPlan) {
      if (window.freeAccountManager) {
        window.freeAccountManager.initializeForNewUser();
      }
    }

    return { success: true, user };
  }

  async signInWithGoogle() {
    try {
      const result = await signInWithPopup(auth, googleProvider);
      markSignInConfirmed('google-popup');
      const completed = this._completeGoogleSignIn(result.user);
      // The next signed in page sends the event; nothing here waits for it.
      if (completed.success) holdSignupReceipt(result.user, getAdditionalUserInfo(result)?.isNewUser, 'google');
      return completed;
    } catch (error) {
      console.error('Google sign in error:', error);

      if (this._shouldUseRedirectFallback(error)) {
        const started = await this._startGoogleRedirectFallback(error);
        if (started) {
          return { success: false, error: null };
        }
      }

      // Handle popup closed by user
      if (error.code === 'auth/popup-closed-by-user' || error.code === 'auth/cancelled-popup-request') {
        return { success: false, error: null }; // Silent failure
      }

      return { success: false, error: this.getErrorMessage(error) };
    }
  }

  /**
   * Sign in with LinkedIn
   * Opens LinkedIn OAuth popup via server-side start endpoint and handles callback via postMessage
   * Uses token-based authentication (no Firebase SDK auth state)
   */
  async signInWithLinkedIn() {
    return new Promise((resolve, reject) => {
      // Call server-side start endpoint which generates state, signs it, stores in cookie, and redirects to LinkedIn
      // Use host (includes port) instead of hostname to match server-side redirect_uri construction
      const startUrl = `${window.location.protocol}//${window.location.host}/api/auth/linkedin/start`;

      // Open popup window to start endpoint
      const popup = window.open(
        startUrl,
        'linkedin-auth',
        'width=600,height=700,scrollbars=yes,resizable=yes'
      );

      // Handle popup blocked - provide same-window fallback
      if (!popup) {
        // Same-window fallback
        const useSameWindow = confirm('Popup was blocked. Click OK to continue in this window, or Cancel to allow popups and try again.');
        if (useSameWindow) {
          window.location.href = startUrl;
          // The sign in completes on a later page load, which records any
          // held Terms acceptance; redirecting tells the caller to keep it.
          return resolve({ success: false, error: 'Redirecting to authentication...', redirecting: true });
        } else {
          return resolve({ success: false, error: 'Popup blocked. Please allow popups for this site and try again.' });
        }
      }

      let messageReceived = false;
      let timeoutId = null;
      let checkClosedInterval = null;

      // Listen for message from popup (when callback completes)
      const messageListener = async (event) => {
        // Verify origin matches our frontend
        const allowedOrigins = [
          'https://dev.jobhackai.io',
          'https://qa.jobhackai.io',
          'https://app.jobhackai.io',
          'http://localhost:8787',
          'http://localhost:8788'
        ];

        if (!allowedOrigins.includes(event.origin)) {
          console.warn('Ignored message from unauthorized origin:', event.origin);
          return;
        }

        if (event.data?.type === 'linkedin-auth-success') {
          messageReceived = true;
          window.removeEventListener('message', messageListener);
          if (timeoutId) clearTimeout(timeoutId);
          if (checkClosedInterval) clearInterval(checkClosedInterval);
          if (!popup.closed) popup.close();

          try {
            // Store tokens from postMessage
            const { idToken, refreshToken, expiresIn, user } = event.data;
            if (!idToken || !refreshToken) {
              return resolve({ success: false, error: 'Missing authentication tokens' });
            }

            // Validate user data
            if (!user || !user.uid || typeof user.uid !== 'string' || user.uid.trim() === '') {
              return resolve({ success: false, error: 'Invalid user data in authentication response' });
            }

            const uid = user.uid;
            const email = user.email || '';

            // Validate email is not empty before storing tokens or using as database key
            if (!email || email.trim() === '') {
              return resolve({ success: false, error: 'Email is required for authentication' });
            }

            // Store tokens in sessionStorage (after validation)
            storeTokens(idToken, refreshToken, parseInt(expiresIn || '3600', 10));

            // Store LinkedIn OIDC id_token for SDK sign-in restoration (if available)
            const linkedinOidcIdToken = event.data.linkedinOidcIdToken;
            if (linkedinOidcIdToken) {
              try {
                sessionStorage.setItem('linkedin_oidc_id_token', linkedinOidcIdToken);
              } catch (e) {
                console.warn('Failed to store LinkedIn OIDC id_token:', e);
              }
            }

            // The plan is only known when it was just chosen on the pricing
            // page (same as Google). Otherwise the page that opens next reads it
            // from the API; nothing here waits for it.
            const selectedPlan = this.getSelectedPlan();
            let actualPlan = null;

            if (selectedPlan && selectedPlan !== 'free') {
              actualPlan = selectedPlan === 'trial' ? 'pending' : selectedPlan;
            } else {
              try { window.PlanCache?.invalidate?.(); } catch (_) {}
            }

            // Extract name from email (LinkedIn doesn't provide displayName in REST response)
            const emailParts = email.split('@')[0].split('.');
            const firstName = emailParts[0] || '';
            const lastName = emailParts.slice(1).join(' ') || '';

            const userData = {
              uid,
              firstName,
              lastName,
              ...(actualPlan ? { plan: actualPlan } : {})
            };

            // Update local database
            UserDatabase.createOrUpdateUser(email, userData);

            // Persist auth state immediately
            try {
              setStoredAuthFlag(true);
              setAuthCookies(actualPlan);
              if (window.JobHackAINavigation) {
                window.JobHackAINavigation.setAuthState(true, actualPlan);
              }
            } catch (e) {
              console.warn('auth state persist failed during LinkedIn sign-in:', e);
            }

            // Initialize free account tracking unless a paid plan was just
            // chosen (it only acts for an account whose stored plan is free).
            if (!actualPlan) {
              if (window.freeAccountManager) {
                window.freeAccountManager.initializeForNewUser();
              }
            }

            // Sign into Firebase SDK using LinkedIn OIDC id_token for proper SDK auth state
            // This enables user.getIdToken() to work
            try {
              const linkedinOidcIdToken = event.data.linkedinOidcIdToken;
              if (linkedinOidcIdToken) {
                const provider = new OAuthProvider('oidc.linkedin.com');
                const credential = provider.credential({ idToken: linkedinOidcIdToken });
                const userCredential = await signInWithCredential(auth, credential);
                // Set currentUser synchronously from result to avoid race condition
                this.currentUser = userCredential.user;
                if (window.FirebaseAuthManager) {
                  window.FirebaseAuthManager.currentUser = this.currentUser;
                }
                // onAuthStateChanged will also fire, but we've already set currentUser
                console.log('✅ Signed into Firebase SDK with LinkedIn OIDC credential');
              } else {
                console.warn('⚠️ LinkedIn OIDC id_token not available, falling back to plain object');
                // Fallback to plain object if OIDC token unavailable
                this.currentUser = { uid, email };
                if (window.FirebaseAuthManager) {
                  window.FirebaseAuthManager.currentUser = this.currentUser;
                }
              }
            } catch (sdkSignInError) {
              console.warn('Could not sign into Firebase SDK, falling back to plain object:', sdkSignInError);
              // Fallback to plain object if SDK sign-in fails
              this.currentUser = { uid, email };
              if (window.FirebaseAuthManager) {
                window.FirebaseAuthManager.currentUser = this.currentUser;
              }
            }

            markSignInConfirmed('linkedin-popup');
            // The next signed in page sends the event; nothing here waits for it.
            holdSignupReceipt({ uid }, event.data.isNewUser, 'linkedin');
            return resolve({ success: true, user: { uid, email } });
          } catch (error) {
            console.error('Error processing LinkedIn auth success:', error);
            return resolve({ success: false, error: error.message || 'Failed to complete sign-in' });
          }
        }

        if (event.data?.type === 'linkedin-auth-error') {
          messageReceived = true;
          window.removeEventListener('message', messageListener);
          if (timeoutId) clearTimeout(timeoutId);
          if (checkClosedInterval) clearInterval(checkClosedInterval);
          if (!popup.closed) popup.close();
          return resolve({ success: false, error: event.data.error || 'Authentication failed' });
        }
      };

      window.addEventListener('message', messageListener);

      // Cleanup if popup is closed manually (before message received)
      checkClosedInterval = setInterval(() => {
        if (popup.closed && !messageReceived) {
          clearInterval(checkClosedInterval);
          window.removeEventListener('message', messageListener);
          if (timeoutId) clearTimeout(timeoutId);
          resolve({ success: false, error: 'Popup was closed. Please try again.' });
        }
      }, 500);

      // Timeout after 5 minutes
      timeoutId = setTimeout(() => {
        if (!messageReceived) {
          clearInterval(checkClosedInterval);
          window.removeEventListener('message', messageListener);
          if (!popup.closed) {
            popup.close();
          }
          resolve({ success: false, error: 'Authentication timeout. Please try again.' });
        }
      }, 5 * 60 * 1000);
    });
  }

  /**
   * Sign out
   */
  async signOut(options) {
    // Other tabs are told once, by the page where the person logged out.
    const announce = options?.announce !== false;
    // Sessions are kept per tab, so another tab may hold a different account:
    // the message names the one that logged out.
    const account = auth.currentUser?.uid || this.currentUser?.uid || null;
    // Clear cross-domain cookies immediately (before async signOut) so marketing nav
    // reverts to visitor state even if Firebase sign-out throws a network error.
    clearAuthCookies();
    this._explicitSignOutInProgress = true;
    let failure = null;
    try {
      await signOut(auth);
    } catch (error) {
      failure = error;
      console.error('Sign out error:', error?.code || error?.message || '');
    }
    // What this browser keeps about the account is cleared whether or not the
    // SDK call worked. A session the SDK still holds is signed out by the
    // next page while the logout intent is set (see setupAuthStateListener).
    try {

      // Clear cached client-side auth/profile state from both session and local storage.
      for (const storage of getStorageBackends()) {
        try { storage.removeItem('auth-user'); } catch (_) {}
        try { storage.removeItem('user-plan'); } catch (_) {}
        try { storage.removeItem('user-email'); } catch (_) {}
        try { storage.removeItem('user-name'); } catch (_) {}
      }
      setStoredAuthFlag(false);
      if (announce) {
        try { new BroadcastChannel('auth').postMessage(account ? { type: 'logout', uid: account } : { type: 'logout' }); } catch (_) {}
      }
      // Clear any pending plan selections from both storages
      try { sessionStorage.removeItem('selectedPlan'); } catch (_) {}
      try { localStorage.removeItem('selectedPlan'); } catch (_) {}

      // Remove Firebase SDK cached user keys to avoid automatic re-login from persistence
      try {
        for (const storage of getStorageBackends()) {
          clearFirebaseAuthShards(storage);
        }
      } catch (_) { /* no-op */ }
      try {
        sessionStorage.removeItem(UserDatabase.DB_KEY);
        sessionStorage.removeItem(UserDatabase.BACKUP_KEY);
      } catch (_) {}
      UserDatabase.clearLegacyLocalCopies();

      // Clear LinkedIn tokens from sessionStorage
      clearTokens();
      try { sessionStorage.removeItem('linkedin_oidc_id_token'); } catch (_) {}

      // Sync navigation if available
      if (window.JobHackAINavigation && typeof window.JobHackAINavigation.setAuthState === 'function') {
        window.JobHackAINavigation.setAuthState(false, 'visitor');
      }
    } catch (_) {}
    setTimeout(() => { this._explicitSignOutInProgress = false; }, 0);
    return failure ? { success: false, error: this.getErrorMessage(failure) } : { success: true };
  }

  // Sign out a session that outlived the page that logged out. Quietly: the
  // other tabs heard about the logout from that page.
  _finishLogout() {
    if (this._finishingLogout) return;
    this._finishingLogout = true;
    this.signOut({ announce: false }).catch(() => {}).finally(() => {
      this._finishingLogout = false;
      this._keptSessionSettledResolver?.();
    });
  }

  // Resolves once Firebase has reported no session on this page. After a
  // logout, the login page keeps the logout intent until then.
  whenSignedOut() {
    return this._signedOutPromise;
  }

  /**
   * Send password reset email
   */
  async resetPassword(email) {
    try {
      await sendPasswordResetEmail(auth, email);
      return { success: true };
    } catch (error) {
      console.error('Password reset error:', error);
      return { success: false, error: this.getErrorMessage(error) };
    }
  }

  // The rest of an email signup: the display name first (the verification
  // email greets the user by it), then the verification email. Resolves to
  // true (sent), false (not sent) or 'unknown' (no answer in time: the email
  // may still arrive). `nameOnly` sets the name and sends nothing. Never throws.
  async completeSignupFollowUp(user, { displayName = '', nameOnly = false } = {}) {
    if (displayName) {
      const named = await runNonCriticalTask('Display name update', () => updateProfile(user, { displayName }), 6000);
      if (named) setStoredUserName(displayName);
    }
    if (nameOnly) return false;
    if (user?.emailVerified === true) return true;
    try {
      await runWithTimeout('Verification email send', () => this._sendVerificationEmail(user, 'signup'), 10000);
      return true;
    } catch (error) {
      console.warn('[AUTH] Verification email did not send automatically during signup.', error?.code || error?.message || '');
      return error?.timedOut === true ? 'unknown' : false;
    }
  }

  async _sendVerificationEmail(user, source = 'manual') {
    if (!user) {
      throw new Error('Missing authenticated user for verification email send.');
    }

    const actionCodeSettings = getVerificationActionCodeSettings();
    try {
      await sendEmailVerification(user, actionCodeSettings);
      console.log(`📧 Verification email send request accepted (${source}) with action settings.`);
      return;
    } catch (error) {
      if (!isRecoverableActionSettingsError(error)) {
        throw error;
      }
      console.warn('[AUTH] actionCodeSettings rejected for verification email, retrying without action settings:', error?.code || error);
    }

    await sendEmailVerification(user);
    console.log(`📧 Verification email send request accepted (${source}) without action settings fallback.`);
  }

  /**
   * Get selected plan from URL or sessionStorage
   */
  getSelectedPlan() {
    const urlParams = new URLSearchParams(window.location.search);
    const urlPlan = urlParams.get('plan');
    if (urlPlan) return urlPlan;

    // Check sessionStorage for plan (pricing page stores it here as JSON)
    try {
      const stored = sessionStorage.getItem('selectedPlan');
      if (stored) {
        const data = JSON.parse(stored);
        return data.planId || null;
      }
    } catch (e) {
      console.warn('Failed to parse selectedPlan from sessionStorage:', e);
    }

    return null;
  }

  /**
   * Convert Firebase error codes to user-friendly messages
   */
  getErrorMessage(error) {
    const errorMessages = {
      'auth/email-already-in-use': 'This email is already registered. Please sign in instead.',
      'auth/invalid-email': 'Please enter a valid email address.',
      'auth/operation-not-allowed': 'This sign-in method is not enabled. Please contact support.',
      'auth/weak-password': 'Password should be at least 8 characters long.',
      'auth/user-disabled': 'This account has been disabled. Please contact support.',
      'auth/user-not-found': 'No account found with this email. Please sign up.',
      'auth/wrong-password': 'Incorrect password. Please try again.',
      'auth/too-many-requests': 'Too many failed attempts. Please try again later.',
      'auth/quota-exceeded': 'Verification email limit reached. Please try again later.',
      'auth/network-request-failed': 'Network error. Please check your connection.',
      'auth/invalid-continue-uri': 'Verification link configuration is invalid. Please contact support.',
      'auth/missing-continue-uri': 'Verification link configuration is incomplete. Please contact support.',
      'auth/unauthorized-continue-uri': 'Verification link domain is not authorized. Please contact support.',
      'auth/invalid-dynamic-link-domain': 'Verification link domain is invalid. Please contact support.',
      'auth/popup-blocked': 'Popup was blocked. Please allow popups for this site.',
      'auth/account-exists-with-different-credential': 'An account already exists with this email using a different sign-in method.',
    };

    return errorMessages[error.code] || 'An error occurred. Please try again.';
  }

  /**
   * Get current user
   */
  getCurrentUser() {
    return this.currentUser;
  }

  /**
   * Wait for auth state to be ready (tri-state pattern)
   * Resolves to user object if authenticated, null if unauthenticated, or times out
   * @param {number} timeoutMs - Maximum time to wait in milliseconds
   * @returns {Promise<User|null>} Resolves with user if authenticated, null otherwise
   */
  async waitForAuthReady(timeoutMs = 10000) {
    console.log('🔥 waitForAuthReady started, authReady:', this._authReady, 'currentUser:', this.currentUser);

    // Check logout-intent immediately - if logout is in progress, return null
    const logoutIntent = sessionStorage.getItem('logout-intent');
    if (logoutIntent === '1') {
      console.log('🚫 Logout in progress, waitForAuthReady returning null');
      return null;
    }

    // If already ready, return immediately
    if (this._authReady) {
      const finalLogoutIntent = sessionStorage.getItem('logout-intent');
      if (finalLogoutIntent === '1') {
        console.log('🚫 Logout in progress, waitForAuthReady returning null');
        return null;
      }
      console.log('🔥 waitForAuthReady finished (already ready), currentUser:', this.currentUser);
      return this.currentUser;
    }

    // Wait for auth to be ready with timeout
    try {
      const timeoutPromise = new Promise((resolve) =>
        setTimeout(() => resolve(AUTH_PENDING), timeoutMs)
      );

      const user = await Promise.race([
        this._authReadyPromise,
        timeoutPromise
      ]);

      // Final check before returning
      const finalLogoutIntent = sessionStorage.getItem('logout-intent');
      if (finalLogoutIntent === '1') {
        console.log('🚫 Logout in progress, waitForAuthReady returning null (final check)');
        return null;
      }

      if (user === AUTH_PENDING) {
        console.warn('🔥 waitForAuthReady timeout after', timeoutMs, 'ms, Firebase not ready yet');
      } else {
        console.log('🔥 waitForAuthReady finished, currentUser:', user);
      }
      return user;
    } catch (error) {
      // Error occurred - treat as pending unless logout intent
      const finalLogoutIntent = sessionStorage.getItem('logout-intent');
      if (finalLogoutIntent === '1') {
        return null;
      }
      return AUTH_PENDING;
    }
  }

  /**
   * Check if user is authenticated
   */
  isAuthenticated() {
    return !!this.currentUser;
  }

  /**
   * Returns true if this Firebase user signed up with email/password
   * (vs google.com etc.)
   */
  isEmailPasswordUser(user) {
    if (!user || !user.providerData) return false;
    return user.providerData.some(p => p.providerId === 'password');
  }

  /**
   * Send (or resend) a verification email to the current user
   */
  async sendVerificationEmail() {
    try {
      const user = this.getCurrentUser();
      if (!user) {
        return { success: false, error: 'No authenticated user.' };
      }
      if (typeof user.reload === 'function') {
        try {
          await runWithTimeout('user.reload', () => user.reload(), 3000);
        } catch (reloadErr) {
          console.warn('sendVerificationEmail reload skipped (slow or failed):', reloadErr?.message || reloadErr);
        }
      }
      if (user.emailVerified) {
        return { success: true, alreadyVerified: true };
      }
      await this._sendVerificationEmail(user, 'resend');
      return { success: true };
    } catch (err) {
      console.warn('sendVerificationEmail error:', err);
      return {
        success: false,
        errorCode: err?.code || null,
        error: this.getErrorMessage(err) || 'Could not send verification email.'
      };
    }
  }

  /**
   * Require verified email - redirects if not authenticated or not verified
   * Used to gate access to dashboard and other protected pages
   */
  async requireVerifiedEmail() {
    try {
      // Wait for auth to be ready
      let user = await this.waitForAuthReady(12000);
      if (user === AUTH_PENDING) {
        console.log('Auth still pending during requireVerifiedEmail, redirecting to login');
        window.location.href = '/login.html';
        return false;
      }

      if (!user || user === AUTH_PENDING) {
        console.log('No authenticated user, redirecting to login');
        window.location.href = '/login.html';
        return false;
      }

      // Handle plain object users (LinkedIn token-based auth) vs Firebase SDK users
      if (typeof user.reload === 'function') {
        // Firebase SDK user - reload to get latest verification status
        await user.reload();
        if (!user.emailVerified) {
          console.log('User not verified, redirecting to verify-email');
          window.location.href = '/verify-email.html'; // The verify page reads the address from the account.
          return false;
        }
      } else {
        // Plain object user (LinkedIn token-based) - check token payload for email_verified
        // For LinkedIn users, assume verified (LinkedIn requires verified emails)
        // If verification is required, we'd need to store emailVerified in sessionStorage
        console.log('LinkedIn token-based user, allowing access (LinkedIn emails are verified)');
      }

      console.log('User verified, allowing access');
      return true;
    } catch (error) {
      console.error('requireVerifiedEmail error:', error);
      window.location.href = '/login.html';
      return false;
    }
  }
}

// Create singleton instance
const authManager = new AuthManager();

// Export for use in pages
export default authManager;
export { auth, UserDatabase, AUTH_PENDING };
// Back-compat: some modules import named waitForAuthReady; provide a proxy
export async function waitForAuthReady(timeoutMs = 10000) {
  return authManager.waitForAuthReady(timeoutMs);
}

// Static Auth Guard for protected HTML pages
// Hides content until auth is confirmed. Redirects unauthenticated users.
// Version: auth-guard-v3-FIREBASE-FIRST
(function () {
  try {
    // Hide page until decision
    document.documentElement.classList.add('auth-pending');

    // The host answers "/login.html" with a redirect to "/login": ask for
    // that directly. A local static server only knows the file name.
    var LOGIN_ADDRESS = /^(localhost|\[[0-9a-f:.]+\]|\d+\.\d+\.\d+\.\d+)$|\.(local|localhost)$/.test(location.hostname || '') ? '/login.html' : '/login';

    // Respect forced logout cooldown (60s)
    var ts = parseInt(localStorage.getItem('force-logged-out') || '0', 10);
    if (ts && (Date.now() - ts) < 60000) {
      location.replace(LOGIN_ADDRESS);
      return;
    }

    function getFirebaseAuthStorages() {
      return [sessionStorage, localStorage];
    }

    function hasFirebaseAuthShardInStorage(storage) {
      if (!storage) return false;
      try {
        for (var i = 0; i < storage.length; i++) {
          var key = storage.key(i);
          var value = key ? storage.getItem(key) : null;
          if (key && key.indexOf('firebase:authUser:') === 0 && value && value !== 'null' && value.length > 10) {
            return true;
          }
        }
      } catch (_) {}
      return false;
    }

    function hasImmediateSameTabFirebaseAuth() {
      try {
        // With browserSessionPersistence, protected pages should only trust same-tab
        // sessionStorage evidence before firebase-auth-ready fires. Shared localStorage
        // can legitimately contain stale auth flags or old Firebase shards from another tab.
        var sessionValue = null;
        try { sessionValue = sessionStorage.getItem('user-authenticated'); } catch (_) {}
        if (sessionValue === 'false') return false;
        return hasFirebaseAuthShardInStorage(sessionStorage);
      } catch (_) {}
      return false;
    }

    function redirectToLoggedOutDestination() {
      try { location.replace(LOGIN_ADDRESS); } catch (_) {}
    }

    // Cross-tab logout sync. js/universal-logout.js, loaded by every page
    // that loads this guard, ends this tab's own session when the person logs
    // out in another tab and sends the tab to the login page. This guard only
    // keeps the signals that script does not handle.
    try {
      window.addEventListener('storage', function (e) {
        if (!e) return;
        // The shared flag also turns false when a signed out page is merely
        // opened in another tab: a signal only where there is no
        // BroadcastChannel to carry a real logout.
        if (e.key === 'user-authenticated' && e.newValue === 'false' && typeof BroadcastChannel === 'undefined') {
          redirectToLoggedOutDestination();
          return;
        }
        if (e.key === 'force-logged-out') {
          var logoutTs = parseInt(e.newValue || '0', 10);
          if (logoutTs) redirectToLoggedOutDestination();
        }
      });
    } catch (_) {}

    // Decide after actively waiting for Firebase auth to appear
    var startTime = Date.now();
    var maxWait = 20000; // Allow extra time for Firebase to rehydrate after cache clears
    var checkInterval = 120; // 120ms polling
    var resolved = false;

    function resolveDecision(isAuthenticated) {
      if (resolved) return;
      resolved = true;
      if (isAuthenticated) {
        document.documentElement.classList.remove('auth-pending');
      } else if (window.__JHA_ALLOW_PREVIEW__) {
        // Repositioning: opted-in free tool pages stay visible to logged-out
        // visitors under a signup gate (js/voice-cta.js) instead of bouncing
        // to login. Crawlers always received this static HTML; humans now do.
        console.log('👀 Static auth guard: unauthenticated, entering preview mode');
        window.__JHA_PREVIEW_MODE__ = true;
        document.documentElement.classList.remove('auth-pending');
        document.documentElement.classList.remove('plan-pending');
        try { document.dispatchEvent(new CustomEvent('jha-preview-mode')); } catch (_) {}
      } else {
        console.log('⏰ Static auth guard resolved unauthenticated, redirecting to login');
        location.replace(LOGIN_ADDRESS);
      }
    }

    function resolveFromAuthManager() {
      try {
        if (window.FirebaseAuthManager && typeof window.FirebaseAuthManager.isAuthReady === 'function') {
          if (window.FirebaseAuthManager.isAuthReady()) {
            var user = window.FirebaseAuthManager.getCurrentUser && window.FirebaseAuthManager.getCurrentUser();
            resolveDecision(!!user);
            return true;
          }
        }
        if (window.__REAL_AUTH_READY === true) {
          var fallbackUser = window.FirebaseAuthManager && window.FirebaseAuthManager.getCurrentUser && window.FirebaseAuthManager.getCurrentUser();
          resolveDecision(!!fallbackUser);
          return true;
        }
      } catch (_) {}
      return false;
    }

    // Listen for the real auth-ready signal to avoid premature redirects
    try {
      document.addEventListener('firebase-auth-ready', function (e) {
        var user = e && e.detail ? e.detail.user : null;
        resolveDecision(!!user);
      }, { once: true });
    } catch (_) {}

    function checkAndReveal() {
      if (resolved) return;

      if (hasImmediateSameTabFirebaseAuth()) {
        resolveDecision(true);
        return;
      }

      if (resolveFromAuthManager()) {
        return;
      }

      var elapsed = Date.now() - startTime;
      if (elapsed >= maxWait) {
        // Final check before redirecting
        if (hasImmediateSameTabFirebaseAuth()) {
          resolveDecision(true);
          return;
        }
        if (resolveFromAuthManager()) {
          return;
        }
        resolveDecision(false);
        return;
      }

      // Keep checking
      setTimeout(checkAndReveal, checkInterval);
    }

    checkAndReveal();
  } catch (_) {
    // Fail safe: if guard errors, go conservative
    try { location.replace(LOGIN_ADDRESS); } catch (_) {}
  }
})();

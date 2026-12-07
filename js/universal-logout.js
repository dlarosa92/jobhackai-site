// Universal Logout Binding
(function(){
  // The app's own login page. This copy is served by the app, whose hosts
  // (production, QA, dev) each have one, so the address stays on this host.
  var LOGIN_ADDRESS = '/login.html';
  function goToLogin(){
    try { location.replace(LOGIN_ADDRESS); } catch (_) {}
  }

  function callRobustSignOut(){
    try {
      if (window.JobHackAINavigation && typeof window.JobHackAINavigation.logout === 'function') {
        return window.JobHackAINavigation.logout();
      }
      if (typeof window.logout === 'function') {
        return window.logout();
      }
    } catch (_) {}
    // Fallback: go to the login page
    goToLogin();
  }

  // Delegate clicks to any logout-looking control
  addEventListener('click', function(e){
    var a = e.target && (e.target.closest && (e.target.closest('[data-action="logout"], [data-logout], a[href="#logout"], a[href="/logout"], a[href*="logout"]')));
    if (!a) return;
    e.preventDefault();
    Promise.resolve(callRobustSignOut()).catch(goToLogin);
  }, true);

  // This tab is the one logging out: it set the intent a moment ago and is
  // already on its way to the login page.
  function thisTabIsLoggingOut(){
    try {
      if (sessionStorage.getItem('logout-intent') !== '1') return false;
      var setAt = Number(sessionStorage.getItem('logout-intent-at'));
      return setAt > 0 && Date.now() - setAt < 10000;
    } catch (_) { return false; }
  }

  // Sessions are kept per tab: this tab is signed in when it holds one itself.
  function thisTabIsSignedIn(){
    try {
      if (window.FirebaseAuthManager && typeof window.FirebaseAuthManager.getCurrentUser === 'function' && window.FirebaseAuthManager.getCurrentUser()) return true;
    } catch (_) {}
    try {
      for (var i = 0; i < sessionStorage.length; i++) {
        var key = sessionStorage.key(i);
        if (key && key.indexOf('firebase:authUser:') === 0) return true;
      }
    } catch (_) {}
    return false;
  }

  function onLoginPage(){
    return /^\/login(\.html)?\/?$/.test(location.pathname || '');
  }

  // The person logged out in another tab. That tab cannot end this tab's
  // session, so this tab logs itself out: its intent goes down first, so the
  // login page drops the session even if the sign out below does not finish
  // before the tab leaves. A tab with no session of its own is left where it
  // is, and so is the login page (reloading it would interrupt a sign in).
  function onLogoutElsewhere(){
    if (thisTabIsLoggingOut() || onLoginPage() || !thisTabIsSignedIn()) return;
    try {
      sessionStorage.setItem('logout-intent', '1');
      sessionStorage.setItem('logout-intent-at', String(Date.now()));
    } catch (_) {}
    Promise.resolve(callRobustSignOut()).catch(goToLogin);
  }

  // Listen for cross-tab logout
  try {
    var ch = new BroadcastChannel('auth');
    ch.onmessage = function (e) {
      if (e && (e.type === 'logout' || (e.data && e.data.type === 'logout'))) {
        onLogoutElsewhere();
      }
    };
  } catch (_) {}
  // The shared flag also turns false when a signed out page is merely opened
  // in another tab, which is no logout: it is only a signal in a browser that
  // has no BroadcastChannel, and there it sends the tab to the login page
  // without ending its session, as before.
  if (typeof BroadcastChannel === 'undefined') {
    try {
      window.addEventListener('storage', function (e) {
        if (e && e.key === 'user-authenticated' && e.newValue === 'false' && !thisTabIsLoggingOut() && !onLoginPage()) goToLogin();
      });
    } catch (_) {}
  }
})();

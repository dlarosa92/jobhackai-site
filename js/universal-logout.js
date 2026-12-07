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

  // A logout in another tab sends this one to the login page. There is
  // nothing to do when this tab started the logout, or already shows the
  // login page (reloading it would interrupt a sign in).
  function onLogoutElsewhere(){
    if (thisTabIsLoggingOut()) return;
    if (/^\/login(\.html)?\/?$/.test(location.pathname || '')) return;
    goToLogin();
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
  try {
    window.addEventListener('storage', function (e) {
      if (e && e.key === 'user-authenticated' && e.newValue === 'false') {
        onLogoutElsewhere();
      }
    });
  } catch (_) {}
})();

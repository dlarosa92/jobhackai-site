// Universal Logout Binding
(function(){
  // The app's own login page. This copy is served by the app, whose hosts
  // (production, QA, dev) each have one, so the address stays on this host.
  // The host answers "/login.html" with a redirect to "/login": ask for that
  // directly. A local static server only knows the file name.
  var LOGIN_ADDRESS = /^(localhost|\[[0-9a-f:.]+\]|\d+\.\d+\.\d+\.\d+)$|\.(local|localhost)$/.test(location.hostname || '') ? '/login.html' : '/login';
  function goToLogin(){
    try { location.replace(LOGIN_ADDRESS); } catch (_) {}
  }

  // `options`: `{ announce: false }` when this tab only follows another tab's logout.
  function callRobustSignOut(options){
    try {
      if (window.JobHackAINavigation && typeof window.JobHackAINavigation.logout === 'function') {
        return window.JobHackAINavigation.logout(options);
      }
      if (typeof window.logout === 'function') {
        return window.logout(options);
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

  // The account this tab is signed in to, when it can be told.
  function thisTabsAccount(){
    try {
      var user = window.FirebaseAuthManager && typeof window.FirebaseAuthManager.getCurrentUser === 'function' && window.FirebaseAuthManager.getCurrentUser();
      if (user && user.uid) return user.uid;
    } catch (_) {}
    try {
      for (var i = 0; i < sessionStorage.length; i++) {
        var key = sessionStorage.key(i);
        if (key && key.indexOf('firebase:authUser:') === 0) {
          var kept = JSON.parse(sessionStorage.getItem(key) || 'null');
          if (kept && kept.uid) return kept.uid;
        }
      }
    } catch (_) {}
    return null;
  }

  function onLoginPage(){
    return /^\/login(\.html)?\/?$/.test(location.pathname || '');
  }

  // The person logged out in another tab. That tab cannot end this tab's
  // session, so this tab logs itself out: its intent goes down first, so the
  // login page drops the session even if the sign out below does not finish
  // before the tab leaves. A tab with no session of its own is left where it
  // is, and so is the login page (reloading it would interrupt a sign in).
  // A tab signed in to another account than the one that logged out stays
  // signed in. This tab does not announce its own sign out: the tab where the
  // person logged out has told every tab, and a repeat could reach a session
  // started after that logout.
  function onLogoutElsewhere(account){
    if (thisTabIsLoggingOut() || onLoginPage() || !thisTabIsSignedIn()) return;
    if (account) {
      var mine = thisTabsAccount();
      if (mine && mine !== account) return;
    }
    try {
      sessionStorage.setItem('logout-intent', '1');
      sessionStorage.setItem('logout-intent-at', String(Date.now()));
    } catch (_) {}
    Promise.resolve(callRobustSignOut({ announce: false })).catch(goToLogin);
  }

  // The inactivity tracker runs on some pages only, and logs every tab out
  // when its own tab has seen nothing for half an hour. A signed in tab on a
  // page without the tracker says here that the person is active, on the
  // channel the tracker listens to, so an idle tab elsewhere does not end
  // the session someone is using. A page can also say so itself (a voice
  // interview has long stretches with no key or pointer).
  var ACTIVITY_EVENTS = ['mousedown', 'mousemove', 'keydown', 'scroll', 'touchstart', 'click', 'wheel'];
  var ACTIVITY_EVERY_MS = 15000;
  var lastActivityNoted = 0;
  var activityChannel = null;
  function noteActivity(){
    var now = Date.now();
    if (now - lastActivityNoted < ACTIVITY_EVERY_MS) return;
    lastActivityNoted = now;
    if (thisTabIsLoggingOut() || !thisTabIsSignedIn()) return;
    try {
      activityChannel = activityChannel || new BroadcastChannel('inactivity-tracker');
      activityChannel.postMessage({ type: 'activity', timestamp: now });
    } catch (_) {}
  }
  // A page with the tracker reports its own activity. Its script tag can come
  // after this one, so this is settled once the page has been parsed.
  var trackerOnPage = null;
  function trackerReports(){
    if (trackerOnPage !== null) return trackerOnPage;
    var found = !!document.querySelector('script[src*="inactivity-tracker"]');
    if (found || document.readyState !== 'loading') trackerOnPage = found;
    return found;
  }
  function onActivity(event){
    // Only what the person did: not an event a script made up.
    if (event && event.isTrusted === false) return;
    if (Date.now() - lastActivityNoted < ACTIVITY_EVERY_MS || trackerReports()) return;
    noteActivity();
  }
  try {
    ACTIVITY_EVENTS.forEach(function (name) {
      addEventListener(name, onActivity, { capture: true, passive: true });
    });
    window.JHASessionActivity = { note: noteActivity };
  } catch (_) {}

  // Listen for cross-tab logout
  try {
    var ch = new BroadcastChannel('auth');
    ch.onmessage = function (e) {
      if (e && (e.type === 'logout' || (e.data && e.data.type === 'logout'))) {
        onLogoutElsewhere(e.data && typeof e.data.uid === 'string' ? e.data.uid : null);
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

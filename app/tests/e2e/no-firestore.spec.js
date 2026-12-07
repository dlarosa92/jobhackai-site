// The app keeps no data in Firestore. Sign in through the login page in a
// fresh context, then load the dashboard and account settings, and check that
// no request loads the Firestore SDK or the old profile module, or reaches the
// Firestore API. Credentials come from TEST_EMAIL and TEST_PASSWORD, as in
// auth.spec.js.
const { test, expect } = require('../fixtures/auth-fixture');
const { submitForm, waitForAuthReady } = require('../helpers/auth-helpers');

function isFirestoreRequest(url) {
  try {
    const { hostname, pathname } = new URL(url);
    return hostname === 'firestore.googleapis.com' || /firebase-firestore|firestore-profiles/.test(pathname);
  } catch (_) {
    return false;
  }
}

test.describe('Firestore removal', () => {
  test('login, dashboard and account settings send no Firestore requests', async ({ browser, baseURL }) => {
    test.setTimeout(90000);

    // Require credentials from environment variables, no hardcoded fallbacks
    const TEST_EMAIL = process.env.TEST_EMAIL;
    const TEST_PASSWORD = process.env.TEST_PASSWORD;
    if (!TEST_EMAIL || !TEST_PASSWORD) {
      throw new Error('TEST_EMAIL and TEST_PASSWORD environment variables must be set');
    }

    const context = await browser.newContext({ baseURL, storageState: undefined });
    try {
      // Pull request runs test the deployment of the base branch, not the
      // candidate, so a pull request that removes the profile module cannot
      // see its own change. Only those runs may skip. Every other run, the
      // post deploy run included, tests the deployed commit and fails if the
      // module is back.
      const served = await context.request.get(new URL('/js/firebase-auth.js', baseURL).href);
      const servesProfileModule = (await served.text()).includes('firestore-profiles');
      if (servesProfileModule && process.env.GITHUB_EVENT_NAME === 'pull_request') {
        test.info().skip(true, 'The base deployment still imports the Firestore profile module.');
        return;
      }
      expect(servesProfileModule, 'the deployed auth bundle imports the Firestore profile module').toBe(false);

      const firestoreRequests = [];
      context.on('request', (request) => {
        if (isFirestoreRequest(request.url())) firestoreRequests.push(request.url());
      });

      const page = await context.newPage();
      let loginInitialized = false;
      page.on('console', (msg) => {
        if (msg.text() === '[AUTH INIT COMPLETE] All initialization successful') loginInitialized = true;
      });

      await page.goto('/login');
      await page.waitForSelector('#loginEmail');

      // Same recovery as the login test in auth.spec.js: on a cold CDN
      // connection the module fetch can be aborted, leaving the form without
      // its submit handler. Reload once if the auth module did not load.
      const authModuleLoaded = async () => {
        try {
          await page.waitForFunction(
            () => typeof window.FirebaseAuthManager !== 'undefined',
            null,
            { timeout: 8000 }
          );
          await expect.poll(() => loginInitialized, { timeout: 8000 }).toBe(true);
          return true;
        } catch (_) {
          return false;
        }
      };
      if (!(await authModuleLoaded())) {
        loginInitialized = false;
        await page.reload();
        await page.waitForSelector('#loginEmail');
        if (!(await authModuleLoaded())) {
          throw new Error('login-page.js did not initialize after reload; submit handler not attached');
        }
      }

      await page.fill('#loginEmail', TEST_EMAIL);
      await page.fill('#loginPassword', TEST_PASSWORD);
      await Promise.all([
        page.waitForURL(/\/dashboard/, { timeout: 20000 }),
        submitForm(page, '#loginForm'),
      ]);
      await waitForAuthReady(page, 15000);

      await page.goto('/account-setting.html');
      await page.waitForLoadState('domcontentloaded');
      await waitForAuthReady(page, 15000);
      await expect(page.locator('[data-action="logout"]')).toBeVisible({ timeout: 15000 });
      // The profile read and last login write used to start after auth was
      // ready. Leave time for any such background request before checking.
      await page.waitForTimeout(2000);

      expect(firestoreRequests).toEqual([]);
    } finally {
      await context.close();
    }
  });
});

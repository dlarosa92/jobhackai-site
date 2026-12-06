const { test, expect } = require('../fixtures/auth-fixture');
const path = require('path');
const fs = require('fs');

// Every page.waitForFunction call here passes its options as the third
// argument. All but the score ring wait used to pass them as the second (the
// page function's argument), where Playwright ignores them, so the config's
// actionTimeout of 20 s applied to those waits. WAIT_MS keeps that value.
const WAIT_MS = 20000;

// The only storage this test clears: resume caches that could open the page on
// earlier results instead of the upload form. Auth state is never touched.
// Firebase keeps the session in sessionStorage (browserSessionPersistence).
// Clearing it while Firebase is still reading it at page load starts the page
// signed out; the app then writes user-authenticated=false to localStorage, the
// auth fixture takes that for a logout and does not restore the session, and
// the reload stays signed out. That race failed this test in about half of
// all runs.
const RESUME_CACHE_PREFIXES = [
  // js/state-persistence.js STORAGE_KEYS, stored per user as `${key}:${uid}`
  'jh_last_ats_score',
  'jh_last_ats_breakdown',
  'jh_last_role_feedback',
  'jh_last_resume_id',
  'jh_last_resume_text',
  'jh_last_job_title',
  'jh_last_score_timestamp',
  'jh_last_extraction_quality',
];
const RESUME_CACHE_KEYS = [
  // js/state-persistence.js LEGACY_FALLBACK_KEYS
  'lastATSScore',
  'lastATSSummary',
  'lastATSBreakdown',
  'currentAtsScore',
  'currentAtsBreakdown',
  // resume-feedback-pro.html
  'currentResumeId',
  'currentResumeText',
  'currentJobTitle',
  'lastUploadedResumeName',
  'lastUploadedResumeSize',
  'rf_role_tips_status',
  // names this test cleared before js/state-persistence.js existed
  'jobhackai_ats_score',
  'jobhackai_resume_data',
];

async function clearResumeCache(page) {
  return page.evaluate(({ prefixes, keys }) => {
    const isResumeCacheKey = (key) =>
      keys.includes(key) || prefixes.some((prefix) => key === prefix || key.startsWith(`${prefix}:`));
    let removed = 0;
    for (const storage of [window.localStorage, window.sessionStorage]) {
      const matches = [];
      for (let i = 0; i < storage.length; i += 1) {
        const key = storage.key(i);
        if (key && isResumeCacheKey(key)) matches.push(key);
      }
      for (const key of matches) {
        storage.removeItem(key);
        removed += 1;
      }
    }
    return removed;
  }, { prefixes: RESUME_CACHE_PREFIXES, keys: RESUME_CACHE_KEYS });
}

// Signed in means Firebase reports a user. The localStorage flag alone is not
// enough: it still says true while Firebase starts a signed out page. The
// failure message carries flags and counts only, never account details.
async function waitForSignedIn(page) {
  try {
    await page.waitForFunction(() => {
      const manager = window.FirebaseAuthManager;
      return !!(manager && typeof manager.getCurrentUser === 'function' && manager.getCurrentUser());
    }, null, { timeout: WAIT_MS });
  } catch (error) {
    const state = await page.evaluate(() => {
      const read = (storage, key) => {
        try { return storage.getItem(key); } catch (_) { return 'unreadable'; }
      };
      let firebaseSessionEntries = 0;
      try {
        firebaseSessionEntries = Object.keys(window.sessionStorage)
          .filter((key) => key.startsWith('firebase:authUser:')).length;
      } catch (_) {}
      return {
        path: window.location.pathname,
        authManagerLoaded: typeof window.FirebaseAuthManager?.getCurrentUser === 'function',
        previewMode: window.__JHA_PREVIEW_MODE__ === true,
        sessionAuthFlag: read(window.sessionStorage, 'user-authenticated'),
        sharedAuthFlag: read(window.localStorage, 'user-authenticated'),
        firebaseSessionEntries,
      };
    }).catch(() => null);
    throw new Error(`Not signed in after ${WAIT_MS} ms: ${JSON.stringify(state)} (${error.message})`);
  }
}

// resume-feedback-pro.html admits every plan, free included, so a redirect to
// pricing is a failure. It used to skip the test, which hid signed out pages.
async function waitForPlanHydration(page) {
  try {
    await page.waitForFunction(() => {
      // Hydration is complete when plan-pending is removed, the pending flag is
      // cleared and the page is still Resume Feedback (not redirected).
      const planPendingRemoved = !document.documentElement.classList.contains('plan-pending');
      const planFlagCleared = window.__JOBHACKAI_PLAN_PENDING__ === false ||
                              window.__JOBHACKAI_PLAN_PENDING__ === undefined;
      const stillOnPage = window.location.pathname.includes('resume-feedback');
      return planPendingRemoved && planFlagCleared && stillOnPage;
    }, null, { timeout: WAIT_MS });
  } catch (error) {
    if (page.url().includes('/pricing')) {
      const userPlan = await page.evaluate(() => localStorage.getItem('user-plan') || 'unknown').catch(() => 'unknown');
      throw new Error(`Redirected to pricing during plan hydration (user-plan=${userPlan})`);
    }
    console.log('⚠️ Plan hydration wait timed out, but page not redirected; continuing');
  }
}

async function safeReloadTo(page, fallbackPath = '/resume-feedback-pro.html') {
  try {
    await page.reload({ waitUntil: 'domcontentloaded' });
  } catch (error) {
    const message = String(error?.message || error);
    if (/ERR_ABORTED|frame was detached|Execution context was destroyed/i.test(message)) {
      await page.goto(fallbackPath, { waitUntil: 'domcontentloaded' });
      return;
    }
    throw error;
  }
}

// After a load: signed in, plan hydrated, still on Resume Feedback. A redirect
// elsewhere (dashboard) is followed by one return to the page.
async function settleOnResumeFeedback(page) {
  await waitForSignedIn(page);
  // Give redirects time to complete before checking hydration
  await page.waitForTimeout(3000);
  await waitForPlanHydration(page);

  const currentURL = page.url();
  if (!currentURL.includes('resume-feedback')) {
    console.log(`⚠️ Page redirected to ${currentURL} during plan hydration, navigating back to resume-feedback-pro.html`);
    await page.goto('/resume-feedback-pro.html');
    await page.waitForLoadState('domcontentloaded');
    await waitForSignedIn(page);
    await waitForPlanHydration(page);
  }
}

test.describe('Resume Feedback', () => {
  test('should upload resume and receive ATS score', async ({ page }) => {
    // Upload + ATS scoring can exceed default 30s timeout; allow up to 2 minutes
    test.setTimeout(120000);
    
    // Defensive: this page does not request /api/ats-score-persist today (the
    // dashboard does). If it ever does, answer with no cached score so the
    // upload form shows instead of earlier results.
    await page.route('**/api/ats-score-persist', async route => {
      // Return empty response to prevent KV cache from loading
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ success: true, data: null })
      });
    });
    
    // Clear cached resume state that might show results instead of the upload
    // form. Let Firebase finish restoring the session first, and clear only
    // resume caches (see RESUME_CACHE_PREFIXES).
    await page.goto('/resume-feedback-pro.html');
    await page.waitForLoadState('domcontentloaded');
    await waitForSignedIn(page);
    const removedEntries = await clearResumeCache(page);
    console.log(`🔍 Cleared ${removedEntries} resume cache entries`);
    
    // Reload page to reset to upload form view
    await safeReloadTo(page);
    await settleOnResumeFeedback(page);
    
    // CRITICAL: Wait for KV check to complete, then verify upload form is visible
    // The page fetches from KV storage asynchronously, which may restore cached state
    // Wait for KV fetch to complete, then check if form button exists
    await page.waitForTimeout(3000); // Give time for KV fetch to complete
    
    // Check if form has correct structure (button exists = full form, not simplified)
    const formState = await page.evaluate(() => {
      const form = document.getElementById('rf-upload-form');
      const button = document.getElementById('rf-generate-btn');
      const jobTitleInput = document.getElementById('rf-job-title');
      const hasCachedScore = window.JobHackAIStatePersistence ? 
        !!(window.JobHackAIStatePersistence.loadATSScore && 
           window.JobHackAIStatePersistence.loadATSScore(null)?.score) : false;
      
      // Check if form HTML contains the button (form might have been replaced)
      const formHasButtonInHTML = form ? form.innerHTML.includes('rf-generate-btn') : false;
      const formHasJobTitleInHTML = form ? form.innerHTML.includes('rf-job-title') : false;
      
      return {
        url: window.location.href,
        formExists: !!form,
        buttonExists: !!button,
        jobTitleInputExists: !!jobTitleInput,
        hasCachedScore,
        formHasButtonInHTML,
        formHasJobTitleInHTML,
        formHTML: form ? form.innerHTML.substring(0, 500) : null
      };
    });
    
    console.log('🔍 [FORM STATE] After KV check:', JSON.stringify(formState, null, 2));
    
    // If the button is missing or the form HTML was replaced, the page is
    // showing restored results (or something else replaced the form). Clear
    // the resume caches (never auth state) and reload once.
    if (!formState.buttonExists || !formState.formHasButtonInHTML) {
      console.log('⚠️ Form structure incorrect - button missing or form replaced');
      if (formState.hasCachedScore) {
        console.log('⚠️ Cached results restored, clearing resume caches and reloading...');
        await clearResumeCache(page);
      } else {
        console.log('⚠️ Form replaced but no cached score - reloading page');
      }
      await safeReloadTo(page);
      await settleOnResumeFeedback(page);
      // Wait for the KV check again (it runs on reload)
      await page.waitForTimeout(3000);
    }
    
    // Now verify upload form is visible with correct structure
    // The form should have the button - if it doesn't, the form HTML was replaced
    await page.waitForFunction(() => {
      const form = document.getElementById('rf-upload-form');
      const button = document.getElementById('rf-generate-btn');
      const jobTitleInput = document.getElementById('rf-job-title');
      
      // Form, button, and job title input must all exist (full form structure)
      if (!form || !button || !jobTitleInput) return false;
      
      const formStyle = window.getComputedStyle(form);
      const buttonStyle = window.getComputedStyle(button);
      return formStyle.display !== 'none' && 
             buttonStyle.display !== 'none' && 
             buttonStyle.visibility !== 'hidden';
    }, null, { timeout: WAIT_MS }).catch(async (error) => {
      // Log diagnostic info if form still not visible
      const diagnostic = await page.evaluate(() => {
        const form = document.getElementById('rf-upload-form');
        const button = document.getElementById('rf-generate-btn');
        const jobTitleInput = document.getElementById('rf-job-title');
        const fileInput = document.getElementById('rf-upload');
        
        return {
          url: window.location.href,
          formExists: !!form,
          buttonExists: !!button,
          jobTitleInputExists: !!jobTitleInput,
          fileInputExists: !!fileInput,
          formDisplay: form ? window.getComputedStyle(form).display : null,
          buttonDisplay: button ? window.getComputedStyle(button).display : null,
          formHTML: form ? form.innerHTML.substring(0, 500) : null,
          hasCachedScore: window.JobHackAIStatePersistence ? 
            !!(window.JobHackAIStatePersistence.loadATSScore && 
               window.JobHackAIStatePersistence.loadATSScore(null)?.score) : false,
          // Check if form was replaced with simplified version
          formHasJobTitle: form ? form.innerHTML.includes('rf-job-title') : false,
          formHasGenerateBtn: form ? form.innerHTML.includes('rf-generate-btn') : false
        };
      });
      console.log('⚠️ Upload form not visible after all checks:', JSON.stringify(diagnostic, null, 2));
      
      // If form exists but button doesn't, the form HTML was replaced
      if (diagnostic.formExists && !diagnostic.buttonExists) {
        throw new Error(`Form HTML was replaced - button missing. Form HTML: ${diagnostic.formHTML?.substring(0, 200)}`);
      }
      
      throw new Error('Upload form is not visible - page may be showing cached results view');
    });
    
    // DEBUG: Check plan from API before checking redirect
    const token = await page.evaluate(async () => {
      const user = window.FirebaseAuthManager?.getCurrentUser?.();
      if (user) {
        return await user.getIdToken();
      }
      return null;
    });
    
    if (token) {
      const planResponse = await page.request.get('/api/plan/me', {
        headers: { 'Authorization': `Bearer ${token}` }
      });
      if (planResponse.ok()) {
        const planData = await planResponse.json();
        console.log('🔍 [TEST #14] Plan data from /api/plan/me:', JSON.stringify(planData, null, 2));
        console.log('🔍 [TEST #14] Raw plan value:', planData.plan);
      }
    }
    
    // Every plan may use Resume Feedback, so a redirect to pricing fails here.
    // It used to skip the test.
    if (page.url().includes('/pricing')) {
      const userPlan = await page.evaluate(() => localStorage.getItem('user-plan') || 'unknown').catch(() => 'unknown');
      console.log('🔍 [TEST #14] Redirected to pricing. localStorage user-plan:', userPlan);
    }
    
    // Verify we're on the resume feedback page
    await expect(page).not.toHaveURL(/\/pricing/);
    
    // Find file input using actual selector from resume-feedback-pro.html
    const fileInput = page.locator('#rf-upload');
    // Input may be visually hidden (custom UI), only require it to exist in DOM
    await fileInput.waitFor({ state: 'attached', timeout: 10000 });
    
    // Use test resume from fixtures - verify file exists first
    const testResume = path.join(__dirname, '../fixtures/sample-resume.pdf');
    if (!fs.existsSync(testResume)) {
      throw new Error(`Test resume file not found at: ${testResume}`);
    }
    await fileInput.setInputFiles(testResume);
    
    // Wait for file change event to fire and button to be enabled
    await page.waitForTimeout(500); // Let change event fire
    
    // DIAGNOSTIC: Check page state before looking for button
    const diagnosticInfo = await page.evaluate(() => {
      return {
        url: window.location.href,
        hasPlanPending: document.documentElement.classList.contains('plan-pending'),
        hasAuthPending: document.documentElement.classList.contains('auth-pending'),
        buttonExists: !!document.getElementById('rf-generate-btn'),
        buttonVisible: (() => {
          const btn = document.getElementById('rf-generate-btn');
          if (!btn) return false;
          const style = window.getComputedStyle(btn);
          return style.display !== 'none' && style.visibility !== 'hidden';
        })(),
        buttonDisabled: (() => {
          const btn = document.getElementById('rf-generate-btn');
          return btn ? btn.disabled : null;
        })(),
        fileInputHasFile: (() => {
          const input = document.getElementById('rf-upload');
          return input ? input.files.length > 0 : false;
        })(),
        bodyVisibility: window.getComputedStyle(document.body).visibility,
        htmlVisibility: window.getComputedStyle(document.documentElement).visibility
      };
    });
    
    console.log('🔍 [DIAGNOSTIC] Page state after file upload:', JSON.stringify(diagnosticInfo, null, 2));
    
    // If page is hidden, wait for it to become visible
    if (diagnosticInfo.hasPlanPending || diagnosticInfo.htmlVisibility === 'hidden') {
      console.log('⚠️ Page is still hidden (plan-pending), waiting for visibility...');
      await page.waitForFunction(() => {
        return !document.documentElement.classList.contains('plan-pending') &&
               window.getComputedStyle(document.documentElement).visibility !== 'hidden';
      }, null, { timeout: WAIT_MS }).catch(() => {
        throw new Error('Page remained hidden after file upload');
      });
    }
    
    // Verify button exists in DOM after file upload
    if (!diagnosticInfo.buttonExists) {
      // Get more context about what's in the DOM
      const domSnapshot = await page.evaluate(() => {
        const form = document.getElementById('rf-upload-form');
        return {
          formExists: !!form,
          formHTML: form ? form.innerHTML.substring(0, 500) : null,
          allButtons: Array.from(document.querySelectorAll('button')).map(btn => ({
            id: btn.id,
            text: btn.textContent?.trim().substring(0, 50)
          }))
        };
      });
      console.log('🔍 [DIAGNOSTIC] DOM snapshot:', JSON.stringify(domSnapshot, null, 2));
      throw new Error(`Button #rf-generate-btn not found in DOM after file upload. Form exists: ${domSnapshot.formExists}`);
    }
    
    // Verify button exists in DOM after file upload (double-check with waitForFunction)
    await page.waitForFunction(() => {
      const btn = document.getElementById('rf-generate-btn');
      return btn !== null && btn !== undefined;
    }, null, { timeout: WAIT_MS }).catch(() => {
      throw new Error('Button #rf-generate-btn not found in DOM after file upload');
    });
    
    // Verify page is still visible (not in plan-pending state)
    await page.waitForFunction(() => {
      return !document.documentElement.classList.contains('plan-pending');
    }, null, { timeout: WAIT_MS }).catch(() => {
      console.warn('⚠️ Page still in plan-pending state after file upload');
    });
    
    // Verify we're still on the correct page
    const urlAfterUpload = page.url();
    if (!urlAfterUpload.includes('resume-feedback')) {
      throw new Error(`Page navigated away from resume-feedback after file upload. Current URL: ${urlAfterUpload}`);
    }
    
    // Click the Generate button to trigger upload and scoring
    const generateBtn = page.locator('#rf-generate-btn');
    
    // Wait for button to exist - don't silently catch errors here
    await generateBtn.waitFor({ state: 'attached', timeout: 15000 });
    
    // Verify we're still on the correct page before interacting
    const buttonCheckURL = page.url();
    if (!buttonCheckURL.includes('resume-feedback')) {
      throw new Error(`Page navigated away from resume-feedback. Current URL: ${buttonCheckURL}`);
    }
    
    // Now check if button is enabled
    const planForRoleGate = await page.evaluate(() => (localStorage.getItem('user-plan') || '').toLowerCase());
    const roleRequiredPlans = ['trial', 'essential', 'pro', 'premium'];
    const roleRequiredStar = page.locator('#rf-role-required-star');

    if (roleRequiredPlans.includes(planForRoleGate)) {
      await expect(generateBtn).toBeDisabled({ timeout: 10000 });
      await expect(roleRequiredStar).toBeVisible({ timeout: 5000 });
      await expect(roleRequiredStar).toHaveText('*');
    }

    const jobTitleInput = page.locator('#rf-job-title');
    await jobTitleInput.fill('Software Engineer');
    await jobTitleInput.blur();

    if (roleRequiredPlans.includes(planForRoleGate)) {
      await expect(roleRequiredStar).toBeHidden({ timeout: 5000 });
    }

    await expect(generateBtn).toBeEnabled({ timeout: 10000 });
    await generateBtn.click();
    
    // Wait for upload API response - handle both success and error cases
    const uploadResponse = await page.waitForResponse(
      response => response.url().includes('/api/resume-upload'),
      { timeout: 45000 }
    );
    
    // Check if upload was successful
    if (uploadResponse.status() !== 200) {
      const errorData = await uploadResponse.json().catch(() => ({ error: 'Unknown error' }));
      throw new Error(`Resume upload failed with status ${uploadResponse.status()}: ${JSON.stringify(errorData)}`);
    }
    
    // Wait for ATS score API to complete and validate response structure
    let atsResponse;
    try {
      atsResponse = await page.waitForResponse(
        response => new URL(response.url()).pathname === '/api/ats-score',
        { timeout: 60000 }
      );
    } catch (error) {
      throw new Error('ATS score API did not respond within 60 s');
    }
    
    if (!atsResponse.ok()) {
      const errorText = await atsResponse.text().catch(() => '');
      let errorCode = 'unparsed';
      try { errorCode = JSON.parse(errorText).error || 'none'; } catch (_) {}
      // A free account has one lifetime ATS score, so the shared test account
      // gets 403 "Usage limit reached" once it has used it. That alone skips
      // the score check; any other failure fails the test. Only the status and
      // the error code are printed, never the body.
      if (atsResponse.status() === 403 && errorCode === 'Usage limit reached') {
        console.log('⚠️ [TEST #15] ATS score API returned 403 (Usage limit reached), skipping the score check');
        test.info().skip('Free plan ATS score already used by the shared test account.');
        return;
      }
      throw new Error(`ATS score API failed with status ${atsResponse.status()} (error: ${errorCode})`);
    }
    
    const atsData = await atsResponse.json().catch(() => null);
    if (!atsData || typeof atsData.score !== 'number' || !Number.isFinite(atsData.score)) {
      throw new Error('ATS score API response has no numeric score');
    }
    const atsScoreValue = atsData.score;
    console.log('🔍 [TEST #15] ATS score response:', JSON.stringify(atsData, null, 2));
    
    await page.waitForFunction(expectedScore => {
      const textNode = document.querySelector('#rf-ats-score-tile .rf-progress-ring text');
      if (!textNode) return false;
      const textContent = (textNode.textContent || '').replace('%', '').trim();
      const currentValue = Number(textContent);
      if (!Number.isFinite(currentValue)) {
        return false;
      }
      return Math.abs(currentValue - expectedScore) < 0.5;
    }, atsScoreValue, { timeout: 30000 }).catch(async () => {
      const latestText = await page
        .locator('#rf-ats-score-tile .rf-progress-ring text')
        .textContent()
        .catch(() => 'unavailable');
      throw new Error(`ATS progress ring did not update to expected score (expected ≈${atsScoreValue}). Latest text: ${latestText}`);
    });
    
    const progressText = await page.locator('#rf-ats-score-tile .rf-progress-ring text').textContent();
    expect(progressText).toMatch(/\d+(\.\d+)?%/);
  });
});

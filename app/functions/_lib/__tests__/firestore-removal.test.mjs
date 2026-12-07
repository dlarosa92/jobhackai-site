// Firestore removal guard.
// Run: node --test app/functions/_lib/__tests__/firestore-removal.test.mjs
//
// The app and the marketing site keep no data in Firestore: D1 (through the
// API) and Firebase Auth hold everything. No served page or script may load
// the Firestore SDK, the old profile module, or call the Firestore endpoint,
// and neither Content-Security-Policy source may allow that endpoint.

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import { CONTENT_SECURITY_POLICY, contentSecurityPolicy } from '../debug-access.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const FIRESTORE_HOST = 'firestore.googleapis.com';

// Each pattern names one way the Firestore client used to reach a page:
// the CDN or npm SDK, its initializers, the profile module and its global,
// and the endpoint itself.
const FORBIDDEN = [
  ['Firestore SDK', /firebase-firestore|firebase\/firestore/],
  ['Firestore initializer', /\b(?:getFirestore|initializeFirestore)\b/],
  ['profile module', /firestore-profiles|firebase-auth-firestore-patch/],
  ['UserProfileManager', /\bUserProfileManager\b/],
  ['Firestore endpoint', /firestore\.googleapis\.com/]
];

const SKIPPED_DIRECTORIES = new Set(['node_modules', 'vendor', 'tests', 'scripts', 'dist', 'data']);

function collect(dir, filter, files = []) {
  if (!existsSync(dir)) return files;
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) {
      if (!SKIPPED_DIRECTORIES.has(name)) collect(full, filter, files);
    } else if (filter(name)) {
      files.push(full);
    }
  }
  return files;
}

// The app build copies the root pages and all of js/ next to the Next.js
// output (app/package.json postbuild), so every file there is served.
function appFiles() {
  const files = readdirSync(repoRoot).filter((name) => name.endsWith('.html')).map((name) => path.join(repoRoot, name));
  collect(path.join(repoRoot, 'js'), () => true, files);
  collect(path.join(repoRoot, 'app/public'), (name) => name.endsWith('.html') || name.endsWith('.js'), files);
  collect(path.join(repoRoot, 'app/src'), (name) => /\.(?:tsx?|jsx?)$/.test(name), files);
  return files;
}

function marketingFiles() {
  return collect(path.join(repoRoot, 'marketing'), (name) => name.endsWith('.html') || name.endsWith('.js'));
}

function offenders(files) {
  const found = [];
  for (const file of files) {
    const source = readFileSync(file, 'utf8');
    for (const [label, pattern] of FORBIDDEN) {
      const match = pattern.exec(source);
      if (!match) continue;
      const line = source.slice(0, match.index).split('\n').length;
      found.push(`${path.relative(repoRoot, file)}:${line}: ${label}`);
    }
  }
  return found;
}

test('patterns recognise the Firestore forms that used to ship', () => {
  const shipped = [
    'import { getFirestore, doc } from "https://www.gstatic.com/firebasejs/12.1.0/firebase-firestore.js";',
    "import { getFirestore } from 'firebase/firestore';",
    'const db = initializeFirestore(app, {});',
    "import UserProfileManager from './firestore-profiles.js';",
    '<script type="module" src="js/firestore-profiles.js"></script>',
    'return await UserProfileManager.getProfile(user.uid);',
    "connect-src 'self' https://firestore.googleapis.com"
  ];
  for (const sample of shipped) {
    assert.ok(FORBIDDEN.some(([, pattern]) => pattern.test(sample)), `pattern must match: ${sample}`);
  }
  for (const allowed of [
    'import { getAuth } from "https://www.gstatic.com/firebasejs/12.1.0/firebase-auth.js";',
    "import { firebaseConfig } from './firebase-config.js';",
    "connect-src 'self' https://identitytoolkit.googleapis.com https://securetoken.googleapis.com"
  ]) {
    assert.ok(!FORBIDDEN.some(([, pattern]) => pattern.test(allowed)), `pattern must not match: ${allowed}`);
  }
});

test('app pages and scripts load no Firestore SDK, profile module or endpoint', () => {
  const files = appFiles();
  assert.ok(files.length > 100, `scanned ${files.length} app files`);
  assert.ok(files.includes(path.join(repoRoot, 'js/firebase-auth.js')));
  assert.ok(files.includes(path.join(repoRoot, 'account-setting.html')));
  assert.deepEqual(offenders(files), []);
});

test('marketing pages and scripts load no Firestore SDK, profile module or endpoint', () => {
  const files = marketingFiles();
  assert.ok(files.length > 20, `scanned ${files.length} marketing files`);
  assert.ok(files.includes(path.join(repoRoot, 'marketing/js/firebase-auth.js')));
  assert.ok(files.includes(path.join(repoRoot, 'marketing/index.html')));
  assert.deepEqual(offenders(files), []);
});

test('the Firestore profile modules are deleted', () => {
  const present = ['js/firestore-profiles.js', 'marketing/js/firestore-profiles.js', 'js/firebase-auth-firestore-patch.js']
    .filter((file) => existsSync(path.join(repoRoot, file)));
  assert.deepEqual(present, []);
});

test('CSP: neither policy source allows the Firestore endpoint', () => {
  assert.ok(!CONTENT_SECURITY_POLICY.includes(FIRESTORE_HOST), 'debug-access.js nonce-less policy');
  assert.ok(!contentSecurityPolicy('fixture-nonce').includes(FIRESTORE_HOST), 'debug-access.js document policy');
  const headers = readFileSync(path.join(repoRoot, 'app/public/_headers'), 'utf8');
  assert.ok(!headers.includes(FIRESTORE_HOST), 'app/public/_headers');
  assert.ok(!readFileSync(path.join(repoRoot, 'marketing/_headers'), 'utf8').includes(FIRESTORE_HOST), 'marketing/_headers');
  // The rest of the Firebase Auth connect-src allowance is still in place.
  const connect = CONTENT_SECURITY_POLICY.split(';').map((d) => d.trim()).find((d) => d.startsWith('connect-src')) || '';
  for (const host of ['https://identitytoolkit.googleapis.com', 'https://securetoken.googleapis.com']) {
    assert.ok(connect.includes(host), `connect-src keeps ${host}`);
  }
});

// Firebase Authentication and D1 users, reconciled by Firebase UID.
// Pure functions; ../identity-reconcile.mjs does the reading and writing.
//
// Each source answers one question and never stands in for another:
//   registration and sign in   Firebase Authentication export
//   app record                 D1 users (created at the first app request)
//   app requests               account_operation_claims, purpose 'api'
//   interview activity         voice_sessions and mock_interview_sessions
// terms_accepted_at, last_login_at and users.created_at are never read as a
// registration date.
import { assertTarget, literal } from './deletion-execution-reconcile-core.mjs';

const CONTROL = /[\u0000-\u001f\u007f]/;
const STATEMENT_CHUNK = 100;

function validUid(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 128 && !CONTROL.test(value);
}

function blank(value) {
  return typeof value !== 'string' || value.trim() === '';
}

// Export files give epoch milliseconds as strings; Admin SDK records give
// RFC 2822 dates. Anything else is reported as unknown, never guessed.
function isoTime(value) {
  if (value === undefined || value === null || value === '') return null;
  const parsed = /^\d+$/.test(String(value)) ? Number(value) : Date.parse(value);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

/**
 * Accepts `firebase auth:export <file> --format=json` output ({ users: [...] },
 * fields localId, createdAt, lastSignedInAt, providerUserInfo) or a list of
 * Admin SDK user records (uid, metadata.creationTime, providerData). Only the
 * fields below are kept: password hashes and salts in an export never leave it.
 * The email is kept exactly as Firebase records it.
 */
export function normalizeFirebaseUsers(data) {
  const list = Array.isArray(data) ? data : data?.users;
  if (!Array.isArray(list)) throw Error('reconciliation_firebase_export_invalid');
  const accounts = new Map();
  for (const user of list) {
    const uid = user?.localId ?? user?.uid;
    const email = user?.email ?? null;
    if (!validUid(uid) || accounts.has(uid) ||
        (email !== null && (typeof email !== 'string' || email.length > 320 || CONTROL.test(email)))) {
      throw Error('reconciliation_firebase_export_invalid');
    }
    const providers = (user.providerUserInfo ?? user.providerData ?? [])
      .map(provider => provider?.providerId).filter(id => typeof id === 'string');
    accounts.set(uid, {
      uid,
      email: blank(email) ? null : email,
      emailVerified: user.emailVerified === true,
      disabled: user.disabled === true,
      providers: [...new Set(providers)].sort(),
      registeredAt: isoTime(user.createdAt ?? user.metadata?.creationTime),
      lastSignInAt: isoTime(user.lastSignedInAt ?? user.metadata?.lastSignInTime)
    });
  }
  return accounts;
}

// Read only statements. Columns added by later migrations (activity 015,
// terms 019) are read as NULL where a database lacks them.
export const USERS_COLUMNS_SQL = 'PRAGMA table_info(users)';
const OPTIONAL_USER_COLUMNS = ['last_login_at', 'last_activity_at', 'terms_accepted_at'];
export function usersSql(columns) {
  const optional = OPTIONAL_USER_COLUMNS.map(column => (columns.has(column) ? column : `NULL AS ${column}`));
  return `SELECT id, auth_id, email, created_at, ${optional.join(', ')} FROM users`;
}
export const PROTECTION_SQL = `SELECT auth_id, 'tombstone' AS source FROM deleted_auth_ids
  UNION ALL SELECT auth_id, 'deletion_' || state AS source FROM account_deletion_admissions`;
export const APP_REQUESTS_SQL = `SELECT auth_id, COUNT(*) AS requests, MIN(created_at) AS first_at, MAX(created_at) AS last_at
  FROM account_operation_claims WHERE purpose = 'api' GROUP BY auth_id`;
export const INTERVIEWS_SQL = `SELECT user_id, 'voice' AS kind, COUNT(*) AS sessions, MIN(created_at) AS first_at, MAX(created_at) AS last_at
  FROM voice_sessions GROUP BY user_id
  UNION ALL SELECT user_id, 'mock' AS kind, COUNT(*) AS sessions, MIN(created_at) AS first_at, MAX(created_at) AS last_at
  FROM mock_interview_sessions GROUP BY user_id`;

function later(a, b) { return !a ? b : !b ? a : (a > b ? a : b); }
function earlier(a, b) { return !a ? b : !b ? a : (a < b ? a : b); }

/**
 * One entry per UID found in Firebase or D1, plus the reviewed candidates an
 * apply may fill: an existing record with a blank email, a Firebase email,
 * and no deletion tombstone or admission. Nothing else is ever a candidate.
 */
export function buildReport({ environment, firebase, firebaseExportSha256, d1, now = Date.now() }) {
  const databaseId = assertTarget(environment);
  const rows = new Map(d1.users.map(row => [row.auth_id, row]));
  const authIdByUserId = new Map(d1.users.map(row => [row.id, row.auth_id]));
  const protection = new Map();
  for (const { auth_id: uid, source } of d1.protection) protection.set(uid, [...(protection.get(uid) || []), source].sort());
  const requests = new Map(d1.appRequests.map(row => [row.auth_id, row]));
  const interviews = new Map();
  for (const row of d1.interviews) {
    const uid = authIdByUserId.get(row.user_id); // interview rows reference users.id
    if (!uid) continue;
    const entry = interviews.get(uid) || { voiceSessions: 0, mockInterviews: 0, firstAt: null, lastAt: null };
    entry[row.kind === 'voice' ? 'voiceSessions' : 'mockInterviews'] += row.sessions;
    entry.firstAt = earlier(entry.firstAt, row.first_at);
    entry.lastAt = later(entry.lastAt, row.last_at);
    interviews.set(uid, entry);
  }
  const termsKnown = d1.columns.has('terms_accepted_at');

  const accounts = [];
  const candidates = [];
  for (const uid of [...new Set([...firebase.keys(), ...rows.keys()])].sort()) {
    const account = firebase.get(uid) || null;
    const row = rows.get(uid) || null;
    const deletion = protection.get(uid) || [];
    const flags = [];
    if (!row) flags.push('firebase_only');
    if (!account) flags.push('app_record_only');
    if (row && blank(row.email)) flags.push('blank_email');
    if (row && account && !blank(row.email) && account.email && row.email !== account.email) flags.push('email_differs');
    if (account && !account.email) flags.push('no_firebase_email');
    if (row && termsKnown && !row.terms_accepted_at) flags.push('terms_missing');
    if (deletion.length) flags.push('deletion_protected');

    let action = 'none';
    if (row && account && blank(row.email) && account.email && !deletion.length) {
      action = 'fill_email';
      candidates.push({ uid, appRecordId: row.id, email: account.email });
    } else if (flags.some(flag => ['app_record_only', 'email_differs'].includes(flag)) ||
        (row && blank(row.email) && deletion.length)) {
      action = 'owner_review';
    }
    const request = requests.get(uid);
    accounts.push({
      uid,
      email: account?.email ?? (blank(row?.email) ? null : row.email),
      registration: account && {
        registeredAt: account.registeredAt, lastSignInAt: account.lastSignInAt, providers: account.providers,
        emailVerified: account.emailVerified, disabled: account.disabled
      },
      appRecord: row && {
        id: row.id, createdAt: row.created_at, email: blank(row.email) ? 'blank' : 'set',
        termsAcceptedAt: termsKnown ? row.terms_accepted_at : undefined,
        lastLoginAt: row.last_login_at, lastActivityAt: row.last_activity_at
      },
      appRequests: request ? { count: request.requests, firstRecordedAt: request.first_at, lastRecordedAt: request.last_at } : null,
      interviews: interviews.get(uid) || null,
      deletionProtection: deletion,
      flags,
      action
    });
  }

  const count = predicate => accounts.filter(predicate).length;
  const has = flag => entry => entry.flags.includes(flag);
  const firebaseAccounts = [...firebase.values()];
  return {
    version: 1,
    mode: 'dry_run',
    environment,
    databaseId,
    generatedAt: new Date(now).toISOString(),
    sources: {
      firebaseExportSha256,
      usersColumns: OPTIONAL_USER_COLUMNS.filter(column => d1.columns.has(column))
    },
    summary: {
      registration: {
        firebaseAccounts: firebaseAccounts.length,
        withEmail: firebaseAccounts.filter(account => account.email).length,
        emailVerified: firebaseAccounts.filter(account => account.emailVerified).length,
        disabled: firebaseAccounts.filter(account => account.disabled).length
      },
      signIn: { signedInAtLeastOnce: firebaseAccounts.filter(account => account.lastSignInAt).length },
      appRecords: {
        total: rows.size,
        withEmail: count(entry => entry.appRecord?.email === 'set'),
        blankEmail: count(has('blank_email')),
        termsRecorded: termsKnown ? count(entry => entry.appRecord?.termsAcceptedAt) : null,
        termsMissing: termsKnown ? count(has('terms_missing')) : null
      },
      appRequests: { accountsWithRecordedRequests: requests.size },
      interviews: {
        accountsWithVoiceSessions: count(entry => entry.interviews?.voiceSessions),
        accountsWithMockInterviews: count(entry => entry.interviews?.mockInterviews)
      },
      reconciliation: {
        matched: count(entry => entry.registration && entry.appRecord),
        firebaseOnly: count(has('firebase_only')),
        appRecordOnly: count(has('app_record_only')),
        fillableBlankEmails: candidates.length,
        blankEmailWithoutFirebaseEmail: count(entry => entry.flags.includes('blank_email') && entry.flags.includes('no_firebase_email')),
        blankEmailDeletionProtected: count(entry => entry.flags.includes('blank_email') && entry.flags.includes('deletion_protected')),
        emailDiffers: count(has('email_differs'))
      }
    },
    notes: [
      'Firebase only accounts get their app record at their next verified app request; this tool never creates one.',
      'App requests come from account_operation_claims, which exist only since that table was introduced and are removed when an account is deleted.',
      'An apply fills only the candidates listed here, and only while each record is still blank and has no deletion tombstone or admission.'
    ],
    accounts,
    candidates
  };
}

/**
 * The reviewed candidates that are still candidates now, computed from the same
 * Firebase export. A review can only narrow what an apply writes, never widen it.
 */
export function planEmailFill(review, current, environment) {
  const databaseId = assertTarget(environment);
  if (review?.version !== 1 || review.mode !== 'dry_run' || review.environment !== environment ||
      review.databaseId !== databaseId || current?.databaseId !== databaseId || !Array.isArray(review.candidates)) {
    throw Error('reconciliation_target_mismatch');
  }
  if (review.sources?.firebaseExportSha256 !== current.sources.firebaseExportSha256) throw Error('reconciliation_export_changed');
  const live = new Map(current.candidates.map(candidate => [candidate.uid, candidate]));
  const apply = [];
  const skipped = [];
  for (const candidate of review.candidates) {
    const now = live.get(candidate?.uid);
    if (now && now.email === candidate.email && now.appRecordId === candidate.appRecordId) apply.push(now);
    else skipped.push({ uid: candidate?.uid ?? null, reason: 'no_longer_eligible' });
  }
  const statements = [];
  for (let start = 0; start < apply.length; start += STATEMENT_CHUNK) {
    statements.push(emailFillSql(apply.slice(start, start + STATEMENT_CHUNK)));
  }
  return { environment, databaseId, firebaseExportSha256: current.sources.firebaseExportSha256, apply, skipped, statements };
}

// One statement per chunk, so each chunk is atomic and RETURNING names exactly
// the records it filled. It writes the email and updated_at only: no activity,
// terms, credits, interviews or new records. The guards repeat the eligibility
// check at write time, so a record filled or protected since the review is left alone.
export function emailFillSql(candidates) {
  if (!candidates.length || candidates.some(candidate => !validUid(candidate.uid) || blank(candidate.email))) {
    throw Error('reconciliation_value_invalid');
  }
  const cases = candidates.map(candidate => `WHEN ${literal(candidate.uid)} THEN ${literal(candidate.email)}`).join(' ');
  const ids = candidates.map(candidate => literal(candidate.uid)).join(', ');
  return `UPDATE users SET email = CASE auth_id ${cases} END, updated_at = datetime('now')
    WHERE auth_id IN (${ids}) AND (email IS NULL OR TRIM(email) = '')
    AND NOT EXISTS (SELECT 1 FROM deleted_auth_ids d WHERE d.auth_id = users.auth_id)
    AND NOT EXISTS (SELECT 1 FROM account_deletion_admissions a WHERE a.auth_id = users.auth_id)
    RETURNING auth_id`;
}

export function receiptSql(uids) {
  if (!uids.length || !uids.every(validUid)) throw Error('reconciliation_value_invalid');
  return `SELECT auth_id, email FROM users WHERE auth_id IN (${uids.map(literal).join(', ')})`;
}

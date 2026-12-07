import { getBearer, verifyFirebaseIdToken } from '../_lib/firebase-auth.js';
import { getDb } from '../_lib/db.js';

// Records acceptance of the Terms of Service and Privacy Policy in one
// statement. The API middleware has already verified this token, admitted the
// request as an account operation (refused while a deletion is pending) and
// created the D1 user record with the Firebase email, so this only updates it.
//
// * terms_accepted_at and privacy_accepted_at are this server's receive time.
//   A repeat with the same versions keeps the first time, so a repeated
//   confirmation never rewrites consent history; a new version records anew.
// * Versions are the ones this site has published (the lists below), nothing
//   else. A request can arrive late or out of order, so one for a version
//   older than the one on record leaves that document's version and time as
//   they are. Each document is judged on its own.
// * Like getOrCreateUserByAuthId did here before, a verified request also
//   refreshes last_login_at, clears a pending deletion warning and takes the
//   token email when it differs.
// * The deletion fence matches account creation's (db.js): an account with a
//   deletion admission or tombstone is never recorded, even if a row remains.
//   Missing fence tables fail closed.
// * ok:true only when a row was written. When the statement ran and updated
//   nothing (no record yet, or a deletion fenced it), the answer is a 409:
//   the outcome is certain, so the account operation claim settles as
//   finished. A 503 is kept for a thrown database error or a missing binding,
//   where the outcome is uncertain or the server is misconfigured. Either way
//   the client keeps the acceptance on the device and retries it on the next
//   signed in page.
// Every version ever published, oldest first. A new one goes at the end,
// together with TERMS_VERSION and PRIVACY_VERSION in js/terms-acceptance.js.
const TERMS_VERSIONS = ['1.0'];
const PRIVACY_VERSIONS = ['2025-12-16'];

// Each document binds, in order: the published versions newer than the one
// accepted (a JSON array), the accepted version, the receive time twice, then
// the newer versions and the accepted version again.
const RECORD_ACCEPTANCE_SQL = `UPDATE users
  SET terms_accepted_at = CASE
        WHEN terms_version IN (SELECT value FROM json_each(?)) THEN terms_accepted_at
        WHEN terms_version IS NULL OR terms_version != ? THEN ?
        ELSE COALESCE(terms_accepted_at, ?)
      END,
      terms_version = CASE
        WHEN terms_version IN (SELECT value FROM json_each(?)) THEN terms_version
        ELSE ?
      END,
      privacy_accepted_at = CASE
        WHEN privacy_version IN (SELECT value FROM json_each(?)) THEN privacy_accepted_at
        WHEN privacy_version IS NULL OR privacy_version != ? THEN ?
        ELSE COALESCE(privacy_accepted_at, ?)
      END,
      privacy_version = CASE
        WHEN privacy_version IN (SELECT value FROM json_each(?)) THEN privacy_version
        ELSE ?
      END,
      email = CASE WHEN ? != '' THEN ? ELSE email END,
      last_login_at = datetime('now'),
      deletion_warning_sent_at = NULL,
      updated_at = datetime('now')
  WHERE auth_id = ?
    AND NOT EXISTS (SELECT 1 FROM account_deletion_admissions WHERE auth_id = ?)
    AND NOT EXISTS (SELECT 1 FROM deleted_auth_ids WHERE auth_id = ?)
  RETURNING terms_accepted_at`;

const NOT_RECORDED = { ok: false, error: 'Terms acceptance could not be recorded' };

// The accepted version of one document and the published versions newer than
// it. Left out or empty means the current version, as before; anything else
// must be a published version, or the result is null.
function acceptedVersion(value, published) {
  if (value === undefined || value === null || value === '') return { version: published.at(-1), newer: '[]' };
  const index = typeof value === 'string' ? published.indexOf(value) : -1;
  return index < 0 ? null : { version: value, newer: JSON.stringify(published.slice(index + 1)) };
}

export async function onRequest(context) {
  const { request, env } = context;
  const origin = request.headers.get('Origin') || '';

  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders(origin, env) });
  }

  if (request.method !== 'POST') {
    return json({ ok: false, error: 'Method not allowed' }, 405, origin, env);
  }

  try {
    const token = getBearer(request);
    if (!token) {
      return json({ ok: false, error: 'unauthorized' }, 401, origin, env);
    }

    const { uid, payload } = await verifyFirebaseIdToken(token, env.FIREBASE_PROJECT_ID);
    if (!uid) {
      return json({ ok: false, error: 'unauthorized' }, 401, origin, env);
    }

    // A body that is not a JSON object is the caller's error, for certain.
    const body = await request.json().catch(() => null);
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return json({ ok: false, error: 'invalid_request' }, 400, origin, env);
    }
    const terms = acceptedVersion(body.termsVersion, TERMS_VERSIONS);
    const privacy = acceptedVersion(body.privacyVersion, PRIVACY_VERSIONS);
    if (!terms || !privacy) {
      return json({ ok: false, error: 'invalid_request' }, 400, origin, env);
    }
    const termsVersion = terms.version;
    const privacyVersion = privacy.version;
    const email = typeof payload?.email === 'string' ? payload.email : '';

    const db = getDb(env);
    if (!db) {
      console.warn('[ACCEPT-TERMS] D1 binding not available');
      return json(NOT_RECORDED, 503, origin, env);
    }

    const now = new Date().toISOString();
    let row;
    try {
      row = await db.prepare(RECORD_ACCEPTANCE_SQL).bind(
        terms.newer, termsVersion, now, now, terms.newer, termsVersion,
        privacy.newer, privacyVersion, now, now, privacy.newer, privacyVersion,
        email, email,
        uid, uid, uid
      ).first();
    } catch (dbErr) {
      const msg = String(dbErr?.message || '').toLowerCase();
      if (msg.includes('no such column') || msg.includes('no such table')) {
        console.warn('[ACCEPT-TERMS] Terms or deletion fence schema missing. Migrations 019 and 028 may need to be run.');
      } else {
        console.error('[ACCEPT-TERMS] Database error:', dbErr?.message || dbErr);
      }
      return json(NOT_RECORDED, 503, origin, env);
    }

    // No row: the record does not exist yet (the middleware could not create
    // it) or the account is being or was deleted. Nothing was recorded, for
    // certain.
    if (!row) {
      console.warn('[ACCEPT-TERMS] No user record to update');
      return json({ ok: false, error: 'terms_not_recorded' }, 409, origin, env);
    }

    const acceptedAt = row.terms_accepted_at || now;
    console.log('[ACCEPT-TERMS] Recorded acceptance:', { termsVersion, privacyVersion, acceptedAt });
    return json({ ok: true, message: 'Terms acceptance recorded', acceptedAt }, 200, origin, env);
  } catch (error) {
    console.error('[ACCEPT-TERMS] Error:', error);
    return json({ ok: false, error: 'Internal server error' }, 500, origin, env);
  }
}

function json(data, status, origin, env) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json',
      ...corsHeaders(origin, env)
    }
  });
}

function corsHeaders(origin, env) {
  const allowedOrigins = [
    'https://app.jobhackai.io',
    'https://qa.jobhackai.io',
    'https://dev.jobhackai.io',
    'http://localhost:3003',
    'http://localhost:8788'
  ];
  const allowed = allowedOrigins.includes(origin) ? origin : (env?.FRONTEND_URL || allowedOrigins[0]);
  return {
    'Access-Control-Allow-Origin': allowed,
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Max-Age': '86400'
  };
}

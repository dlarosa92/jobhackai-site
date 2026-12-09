import { getBearer, verifyFirebaseIdToken } from '../../_lib/firebase-auth.js';
import { getDb } from '../../_lib/db.js';
import { previewUnpaidInvoicesForDeletion } from '../../_lib/account-deletion-billing.js';

// What the deletion dialog shows before the owner confirms: the unpaid
// balance a deletion would forgive (owner decision O9). Read only. Any
// failure answers "unknown" rather than an error, so that the dialog can
// still be used; the deletion itself decides what is forgiven, not this.
// Answers carry amounts only, never an invoice, customer or account id.
export async function onRequest(context) {
  const { request, env } = context;
  const headers = corsHeaders(request.headers.get('Origin') || '', env);
  if (request.method === 'OPTIONS') return new Response(null, { headers });
  if (request.method !== 'GET') return Response.json({ error: 'Method not allowed' }, { status: 405, headers });
  const token = getBearer(request);
  if (!token) return Response.json({ error: 'Unauthorized' }, { status: 401, headers });
  let verified;
  try { verified = await verifyFirebaseIdToken(token, env.FIREBASE_PROJECT_ID); }
  catch (_) { return Response.json({ error: 'Invalid token' }, { status: 401, headers }); }
  const unknown = () => Response.json({ ok: true, unpaid: { known: false } }, { headers });
  try {
    const db = getDb(env);
    if (!db) return unknown();
    const uid = verified.uid;
    const user = await db.prepare('SELECT id,auth_id,email,stripe_customer_id FROM users WHERE auth_id=?').bind(uid).first();
    const amounts = await previewUnpaidInvoicesForDeletion(env, { uid, user, email: verified.payload?.email || null });
    if (!amounts) return unknown();
    return Response.json({ ok: true, unpaid: { known: true, amounts } }, { headers });
  } catch (_) {
    return unknown();
  }
}

function corsHeaders(origin, env) {
  const fallbackOrigins = ['https://dev.jobhackai.io', 'https://qa.jobhackai.io'];
  const configured = env?.FRONTEND_URL || null;
  const allowedList = configured ? [configured, ...fallbackOrigins] : fallbackOrigins;
  const allowed = origin && allowedList.includes(origin) ? origin : (configured || 'https://dev.jobhackai.io');
  return {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': allowed,
    'Access-Control-Allow-Methods': 'GET,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type,Authorization',
    'Vary': 'Origin'
  };
}

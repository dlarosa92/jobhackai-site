import { getBearer, verifyFirebaseIdToken } from '../../_lib/firebase-auth.js';
import { processAccountDeletion, stopRenewalsForPendingDeletion, checkUnverifiedRequester } from '../../_lib/account-deletion-process.js';
import { isTokenAddressVerified } from '../../_lib/token-address.js';

// How long one request waits for requests that started before it. Kept short
// because the page asks again by itself, and because after a browser
// disconnect the hold below lasts at most 30 seconds: the deletion that
// follows the wait needs most of that.
const OPERATIONS_WAIT_MS=8000;

// Only what was confirmed is stated. Nothing here promises the future: a
// later billing change is answered by reasserting the stop, not by wording.
const checkoutNote='A checkout that was already started could not be closed yet. Please do not complete it.';
const closedNote='A checkout that was still open has been closed.';
const unconfirmedNote='We could not confirm that subscription renewal is turned off.';
const collectionNote='We could not confirm that automatic payment of an unpaid invoice is paused.';
const renewalNotes={
  stopped:'Subscription renewal has been turned off.',
  stopped_checkout_open:'Subscription renewal has been turned off. '+checkoutNote,
  checkout_open:checkoutNote,
  stopped_checkout_closed:'Subscription renewal has been turned off. '+closedNote,
  checkout_closed:closedNote,
  unconfirmed:unconfirmedNote,
  unconfirmed_checkout_open:unconfirmedNote+' '+checkoutNote,
  collection_unconfirmed:collectionNote,
  collection_unconfirmed_checkout_open:collectionNote+' '+checkoutNote,
  unverifiable:unconfirmedNote,
  unverifiable_checkout_open:unconfirmedNote+' '+checkoutNote
};
// Answers to a request whose token says the address is not verified, when
// the live account does not confirm it (401) or cannot be read (503).
// Nothing is saved or changed for either.
const signInAgain={ok:false,code:'sign_in_again',
  error:'Nothing was deleted. Your account has changed since you signed in. Please sign in again, then retry.'};
const signInCheckUnavailable={ok:false,code:'sign_in_check_unavailable',
  error:'Nothing was deleted. We could not check your sign-in right now. Please try again in a few minutes or contact privacy@jobhackai.io.'};

export async function onRequest(context) {
  const { request, env } = context;
  const headers=corsHeaders(request.headers.get('Origin') || '',env);
  if(request.method==='OPTIONS') return new Response(null,{headers});
  if(request.method!=='POST') return Response.json({error:'Method not allowed'},{status:405,headers});
  const token=getBearer(request);
  if(!token) return Response.json({error:'Unauthorized'},{status:401,headers});
  let verified;
  try { verified=await verifyFirebaseIdToken(token,env.FIREBASE_PROJECT_ID); }
  catch(_) { return Response.json({error:'Invalid token'},{status:401,headers}); }
  // A signed in account deletes itself whether or not its address is
  // verified (the verify email page offers it), and no deletion email goes
  // to an unverified address (O11). A token that says verified is taken as
  // before, with no lookup. One that says unverified may be stale (claims
  // last up to an hour) or may belong to an account that a Google sign in
  // has since taken over, so the live account decides before anything is
  // saved, and the mark comes from that lookup, not from the claim.
  const identity={uid:verified.uid,email:verified.payload?.email || null};
  // The request is saved but held with sign-in intact, so in-app cancellation
  // is refused. Renewals are stopped for the verified caller. The stop checks
  // for itself that a request of the owner is saved and billing not verified.
  const held=result=>result.status!=='complete' && result.identityRemoved===false;
  const stopRenewals=()=>stopRenewalsForPendingDeletion(env,identity).catch(()=>'unconfirmed');
  // A refusal below saves nothing new. It still reasserts the renewal stop
  // for a request this account saved earlier, as every request does.
  let emailVerified=true;
  if(!isTokenAddressVerified(verified.payload)) {
    let live;
    try { live=await checkUnverifiedRequester(env,{uid:verified.uid,payload:verified.payload}); }
    catch(_) { await stopRenewals(); return Response.json(signInCheckUnavailable,{status:503,headers}); }
    // 'saved_request': the account is gone and its request is saved; the
    // request goes on as before, and the saved request keeps its own mark.
    if(live==='unverified') emailVerified=false;
    else if(live!=='saved_request') { await stopRenewals(); return Response.json(signInAgain,{status:401,headers}); }
  }
  // All deletion work still happens before the answer. The hold only gives
  // the invocation its remaining allowance (up to 30 seconds) if the browser
  // disconnects while this request waits or is part way through the deletion.
  let release=()=>{};
  if(typeof context.waitUntil==='function') context.waitUntil(new Promise(resolve=>{release=resolve;}));
  try {
    // The stop runs as soon as the request is saved and before any wait or
    // deletion work, for every request: whatever then ends this invocation
    // (a closed page during the wait, a run cut off before it cancels
    // anything), renewal is already off and nothing later is relied on.
    let renewals;
    const result=await processAccountDeletion(env,{...identity,emailVerified,requestedByUser:true,waitForOperationsMs:OPERATIONS_WAIT_MS,
      afterAdmission:async()=>{renewals=await stopRenewals();}});
    if(held(result)) {
      if(renewals===undefined) renewals=await stopRenewals();
      result.renewals=renewals;
      const note=renewalNotes[renewals];
      if(note) result.message=result.message.replace(' Contact privacy@',' '+note+' Contact privacy@');
    }
    return Response.json(result,{status:result.status==='complete'?200:202,headers});
  } catch(_) {
    // A failure after the request was saved must not leave renewal on.
    await stopRenewals();
    // Configuration/database/provider details and identifiers never escape.
    return Response.json({ok:false,error:'Account deletion could not be confirmed. Please retry or contact privacy@jobhackai.io.'},
      {status:503,headers});
  } finally {
    release();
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
    'Access-Control-Allow-Methods': 'POST,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type,Authorization',
    'Vary': 'Origin'
  };
}

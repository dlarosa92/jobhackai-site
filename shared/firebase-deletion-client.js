// Project-pinned Admin client for recoverable deletion. It never persists a
// user token or returns provider payloads/errors to the caller. timeoutMs
// bounds each provider request (the welcome email uses a shorter budget).
export async function createFirebaseDeletionClient(saJson, expectedProjectId, { timeoutMs = 10000 } = {}) {
  const timeout = Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 10000 ? timeoutMs : 10000;
  let sa;
  try { sa = JSON.parse(saJson); } catch (_) { throw new Error('identity_configuration_invalid'); }
  if (typeof expectedProjectId !== 'string' || !/^[a-z][a-z0-9-]{4,61}[a-z0-9]$/.test(expectedProjectId) ||
      sa?.project_id !== expectedProjectId || typeof sa.client_email !== 'string' ||
      !sa.client_email.endsWith('.iam.gserviceaccount.com') || typeof sa.private_key !== 'string') {
    throw new Error('identity_configuration_invalid');
  }
  let key;
  try {
    const pem = sa.private_key.replace('-----BEGIN PRIVATE KEY-----','').replace('-----END PRIVATE KEY-----','').replace(/\s/g,'');
    key = await crypto.subtle.importKey('pkcs8', Uint8Array.from(atob(pem), c => c.charCodeAt(0)),
      {name:'RSASSA-PKCS1-v1_5',hash:'SHA-256'}, false, ['sign']);
  } catch (_) { throw new Error('identity_configuration_invalid'); }
  const base = `https://identitytoolkit.googleapis.com/v1/projects/${expectedProjectId}/accounts:`;
  const encode = object => btoa(JSON.stringify(object)).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');
  let token = null;
  async function accessToken() {
    if (token) return token;
    const now = Math.floor(Date.now()/1000);
    const input = `${encode({alg:'RS256',typ:'JWT'})}.${encode({iss:sa.client_email,
      scope:'https://www.googleapis.com/auth/identitytoolkit',aud:'https://oauth2.googleapis.com/token',iat:now,exp:now+3600})}`;
    const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5',key,new TextEncoder().encode(input));
    const signed = input+'.'+btoa(String.fromCharCode(...new Uint8Array(signature))).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');
    try {
      const response = await fetch('https://oauth2.googleapis.com/token',{method:'POST',
        headers:{'Content-Type':'application/x-www-form-urlencoded'},
        body:new URLSearchParams({grant_type:'urn:ietf:params:oauth:grant-type:jwt-bearer',assertion:signed}),
        signal:AbortSignal.timeout(timeout)});
      const body = await response.json();
      if (!response.ok || typeof body.access_token !== 'string' || !body.access_token) throw Error();
      token = body.access_token;return token;
    } catch (_) { throw new Error('identity_authorization_unavailable'); }
  }
  async function request(method, uid) {
    if (typeof uid !== 'string' || !uid || uid.length>128 || /\s/.test(uid)) throw new Error('identity_uid_invalid');
    const authorization = await accessToken();
    try {
      const response = await fetch(base+method,{method:'POST',
        headers:{'Content-Type':'application/json',Authorization:`Bearer ${authorization}`},
        body:JSON.stringify({localId:method==='lookup'?[uid]:uid}),signal:AbortSignal.timeout(timeout)});
      const body = await response.json();
      if (!response.ok || !body || typeof body !== 'object' || Array.isArray(body) || body.error) throw Error();
      return body;
    } catch (_) { throw new Error('identity_request_unconfirmed'); }
  }
  async function lookup(uid) {
    const body = await request('lookup',uid);
    if (body.users === undefined && Object.keys(body).some(key => key !== 'kind')) throw new Error('identity_response_invalid');
    const users = body.users === undefined ? [] : body.users;
    if (!Array.isArray(users) || users.length>1 || users.some(user => user?.localId !== uid || user.tenantId)) {
      throw new Error('identity_response_invalid');
    }
    return users[0] ?? null;
  }
  return {
    async exists(uid) {
      return (await lookup(uid)) !== null;
    },
    async activity(uid) {
      // Google UserInfo uses epoch milliseconds for lastLoginAt, but RFC3339
      // for lastRefreshAt. Token refresh can reveal a returning user even when
      // an application activity update was blocked or failed. Never cache this
      // lookup or expose the rest of the account (which may contain hashes).
      const user = await lookup(uid);
      if (!user) return null;
      return { lastLoginAt: loginTime(user.lastLoginAt), lastRefreshAt: refreshTime(user.lastRefreshAt) };
    },
    async createdAt(uid) {
      // When the Firebase account was created, in epoch milliseconds, or null
      // when it does not exist. A missing or malformed value is an error, so
      // it can never make an existing account look new. It is
      // identity_response_invalid, like any other answer that cannot be used,
      // so a caller can tell it from an unreachable Firebase.
      const user = await lookup(uid);
      if (!user) return null;
      let milliseconds = null;
      try { milliseconds = loginTime(user.createdAt); } catch (_) { /* malformed: below */ }
      if (milliseconds === null) throw new Error('identity_response_invalid');
      return milliseconds;
    },
    async addressState(uid) {
      // What the account deletion endpoint needs to confirm a request whose
      // token says the address is not verified (owner decision O11): the
      // live address, whether it is verified now, the sign in methods still
      // linked and the time before which tokens are revoked (validSince, in
      // epoch seconds). Null when the account does not exist. Nothing else
      // of the account is returned (it may contain hashes), and any value
      // that cannot be read is identity_response_invalid, never a guess.
      const user = await lookup(uid);
      if (!user) return null;
      const providers = user.providerUserInfo === undefined ? [] : user.providerUserInfo;
      if ((user.email !== undefined && typeof user.email !== 'string') ||
          (user.emailVerified !== undefined && typeof user.emailVerified !== 'boolean') ||
          !Array.isArray(providers) || providers.some(entry => typeof entry?.providerId !== 'string' || !entry.providerId)) {
        throw new Error('identity_response_invalid');
      }
      let validSince = null;
      if (user.validSince !== undefined) {
        try { validSince = loginTime(user.validSince); } catch (_) { throw new Error('identity_response_invalid'); }
      }
      return { email: user.email ?? null, emailVerified: user.emailVerified === true,
        providers: [...new Set(providers.map(entry => entry.providerId))], validSince };
    },
    async remove(uid) {
      // Even a nominal success is followed by a fresh lookup by the processor.
      // A timeout or USER_NOT_FOUND is reconciled by lookup, never text matching.
      await request('delete',uid);
    }
  };
}

function loginTime(value) {
  if (value === undefined) return null;
  if (typeof value !== 'string' || !/^(0|[1-9][0-9]*)$/.test(value)) throw new Error('identity_activity_invalid');
  const milliseconds = Number(value);
  if (!Number.isSafeInteger(milliseconds) || !Number.isFinite(new Date(milliseconds).getTime())) throw new Error('identity_activity_invalid');
  return milliseconds;
}

function refreshTime(value) {
  if (value === undefined) return null;
  if (typeof value !== 'string') throw new Error('identity_activity_invalid');
  const match = /^(\d{4})-(\d{2})-(\d{2})T([01]\d|2[0-3]):([0-5]\d):([0-5]\d)(?:\.\d{1,9})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.exec(value);
  const milliseconds = Date.parse(value);
  // Date.parse normalizes some invalid dates (e.g. February 30); do not let
  // malformed evidence become authorization to delete a dormant account.
  const calendar = match && new Date(`${match[1]}-${match[2]}-${match[3]}T00:00:00Z`);
  if (!match || !Number.isFinite(milliseconds) || !Number.isFinite(calendar.getTime()) ||
      calendar.toISOString().slice(0,10) !== value.slice(0,10)) throw new Error('identity_activity_invalid');
  return milliseconds;
}

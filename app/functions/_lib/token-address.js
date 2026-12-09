// Whether the address in a verified Firebase ID token counts as verified.
// One rule for the welcome email (welcome-email.js) and the account deletion
// notice (api/user/delete.js): a present email_verified claim decides, and
// only true qualifies. An absent (or null) claim counts as verified for
// LinkedIn's OIDC sign in only, as the owner decided: its token carries
// whatever LinkedIn stated, which may be nothing (see welcome-email.js).
// Pure: it reads the payload of a token the caller has already verified.
export const LINKEDIN_PROVIDER = 'oidc.linkedin.com';

export function isTokenAddressVerified(payload) {
  if (!payload || typeof payload !== 'object') return false;
  if (payload.email_verified !== undefined && payload.email_verified !== null) return payload.email_verified === true;
  return payload.firebase?.sign_in_provider === LINKEDIN_PROVIDER;
}

// For a token whose claims show an unverified address (above): whether the
// live account is still the unverified account the token was issued for.
// `account` is what createFirebaseDeletionClient().addressState returned.
// Claims can be up to an hour old, and Firebase can change the account in
// that time: a Google sign in on an address held by an unverified password
// account takes that account over, keeps its uid and unlinks the password.
// So the live account must exist, still be unverified, still have the
// token's address (compared trimmed and lowercased) and the sign in method
// the token was issued for (the password, for the verify email page), and
// the token must not predate a revocation: its auth_time is compared with
// validSince, as the Admin SDK's revocation check does. Anything else is
// false. Pure: it reads a verified payload and a lookup result.
export function isLiveAccountStillUnverified(payload, account) {
  if (!payload || typeof payload !== 'object' || !account || typeof account !== 'object') return false;
  if (account.emailVerified !== false) return false;
  const address = value => (typeof value === 'string' ? value.trim().toLowerCase() : '');
  if (address(payload.email) !== address(account.email)) return false;
  const provider = payload.firebase?.sign_in_provider;
  if (typeof provider !== 'string' || !provider || !Array.isArray(account.providers) || !account.providers.includes(provider)) return false;
  if (!Number.isSafeInteger(payload.auth_time) || payload.auth_time <= 0) return false;
  if (account.validSince === null) return true;
  return Number.isSafeInteger(account.validSince) && payload.auth_time >= account.validSince;
}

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

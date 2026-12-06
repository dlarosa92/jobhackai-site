/**
 * Shared email utility using Resend HTTP API (no SDK dependency).
 * Requires env.RESEND_API_KEY (Worker secret).
 */

export const RESEND_API_URL = 'https://api.resend.com/emails';
export const RESEND_FROM = 'JobHackAI <noreply@jobhackai.io>';

// Provider and network messages can quote an address (Resend's testing
// restriction names one). Logs and returned errors never carry it.
function withoutAddresses(text) {
  return String(text ?? '').replace(/[^\s<>()[\]{}"'`,;:]+@[^\s<>()[\]{}"'`,;:]+/g, '[address]');
}

/**
 * Send an email via Resend HTTP API
 * @param {Object} env - Cloudflare environment with RESEND_API_KEY
 * @param {Object} options
 * @param {string} options.to - Recipient email
 * @param {string} options.subject - Email subject
 * @param {string} options.html - HTML body
 * @returns {Promise<{ok: boolean, error?: string}>}
 */
export async function sendEmail(env, { to, subject, html }) {
  if (!env.RESEND_API_KEY) {
    console.warn('[EMAIL] RESEND_API_KEY not configured, skipping email');
    return { ok: false, error: 'RESEND_API_KEY not configured' };
  }

  try {
    const res = await fetch(RESEND_API_URL, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${env.RESEND_API_KEY}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        from: RESEND_FROM,
        to: [to],
        subject,
        html
      })
    });

    if (!res.ok) {
      const text = await res.text().catch(() => '');
      let parsed;
      try { parsed = JSON.parse(text); } catch (_e) { /* not JSON */ }
      const detail = withoutAddresses((parsed && (parsed.message || parsed.error)) || `HTTP ${res.status}: ${text.slice(0, 200)}`);
      console.error('[EMAIL] Resend API error:', res.status, detail);
      return { ok: false, error: detail };
    }

    const data = await res.json().catch(() => null);
    console.log('[EMAIL] Sent successfully:', { subject, id: data?.id });
    return { ok: true };
  } catch (error) {
    const message = withoutAddresses(error?.message);
    console.error('[EMAIL] Failed to send:', message);
    return { ok: false, error: message };
  }
}

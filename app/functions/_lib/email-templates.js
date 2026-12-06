/**
 * Branded email templates for JobHackAI
 * All templates share a consistent wrapper with minimal, clean design.
 */

function escapeHtml(text) {
  if (!text) return '';
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

function emailWrapper(bodyContent) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>JobHackAI</title>
</head>
<body style="margin:0;padding:0;background-color:#f3f4f6;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#f3f4f6;">
    <tr>
      <td align="center" style="padding:40px 20px;">
        <table role="presentation" width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;background-color:#ffffff;border-radius:8px;overflow:hidden;">
          <!-- Header -->
          <tr>
            <td style="padding:24px 32px;border-bottom:1px solid #e5e7eb;">
              <span style="font-size:18px;font-weight:700;color:#1F2937;letter-spacing:0.5px;">JOBHACKAI</span>
            </td>
          </tr>
          <!-- Body -->
          <tr>
            <td style="padding:32px;">
              ${bodyContent}
            </td>
          </tr>
          <!-- Footer -->
          <tr>
            <td style="padding:24px 32px;border-top:1px solid #e5e7eb;text-align:center;">
              <p style="margin:0;font-size:12px;color:#9ca3af;">&copy; 2026 JobHackAI LLC &middot; <a href="mailto:privacy@jobhackai.io" style="color:#9ca3af;text-decoration:underline;">privacy@jobhackai.io</a></p>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
}

function actionButton(text, url) {
  return `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:24px 0;">
    <tr>
      <td style="background-color:#1976D2;border-radius:6px;">
        <a href="${url}" target="_blank" style="display:inline-block;padding:12px 28px;color:#ffffff;font-size:14px;font-weight:600;text-decoration:none;">
          ${text}
        </a>
      </td>
    </tr>
  </table>`;
}

function normalizeAppOrigin(appOrigin) {
  const fallback = 'https://app.jobhackai.io';
  const raw = String(appOrigin || fallback).trim();
  return raw.replace(/\/+$/, '') || fallback;
}

/**
 * Welcome email, sent once per account in each environment's database after
 * its address is verified (welcome-email.js). Never sent to an account that
 * existed before migration 037.
 */
export function welcomeEmail(userName, appOrigin) {
  const name = escapeHtml(userName || 'there');
  const loginUrl = `${normalizeAppOrigin(appOrigin)}/login`;
  const body = `
    <h2 style="margin:0 0 16px;font-size:20px;color:#1F2937;">Welcome to JobHackAI, ${name}!</h2>
    <p style="margin:0 0 16px;font-size:15px;color:#374151;line-height:1.6;">
      You now have access to AI-powered tools to level up your job search: resume scoring and feedback, interview question prep, LinkedIn profile optimization, and cover letter generation.
    </p>
    <p style="margin:0 0 8px;font-size:15px;color:#374151;line-height:1.6;">
      Head to your dashboard to get started.
    </p>
    ${actionButton('Get Started', loginUrl)}
  `;
  return { subject: 'Welcome to JobHackAI', html: emailWrapper(body) };
}

/**
 * Confirmation email after account deletion
 */
export function accountDeletedEmail(userEmail, { cleanupPending = null } = {}) {
  const body = `
    <h2 style="margin:0 0 16px;font-size:20px;color:#1F2937;">Your account has been deleted</h2>
    <p style="margin:0 0 16px;font-size:15px;color:#374151;line-height:1.6;">
      Your JobHackAI sign-in access has been removed. ${cleanupPending === true
        ? 'Some account cleanup could not be confirmed. Please contact privacy@jobhackai.io so we can investigate.'
        : cleanupPending === false
          ? 'The account cleanup steps have completed. Limited billing and deletion records may remain as described in our privacy policy.'
          : 'Contact us if you need confirmation of the data cleanup status. Limited billing and deletion records may remain as described in our privacy policy.'}
    </p>
    <p style="margin:0 0 16px;font-size:15px;color:#374151;line-height:1.6;">
      Account deletion does not refund previous purchases or erase existing payment obligations. Contact us if you need help with billing or a deletion request.
    </p>
    <p style="margin:0;font-size:15px;color:#374151;line-height:1.6;">
      Questions? Contact us at <a href="mailto:privacy@jobhackai.io" style="color:#1976D2;text-decoration:underline;">privacy@jobhackai.io</a>.
    </p>
  `;
  return { subject: 'Your JobHackAI account has been deleted', html: emailWrapper(body) };
}

/**
 * Payment failure notification
 */
export function paymentFailedEmail(userName, planName, appOrigin) {
  const name = escapeHtml(userName || 'there');
  const plan = escapeHtml(planName || 'current');
  const settingsUrl = `${normalizeAppOrigin(appOrigin)}/account-setting.html`;
  const body = `
    <h2 style="margin:0 0 16px;font-size:20px;color:#1F2937;">Your payment could not be processed</h2>
    <p style="margin:0 0 16px;font-size:15px;color:#374151;line-height:1.6;">
      Hi ${name}, we were unable to process the latest payment for your ${plan} plan. Your subscription is now past due.
    </p>
    <p style="margin:0 0 16px;font-size:15px;color:#374151;line-height:1.6;">
      Please update your payment method to avoid losing access to your plan features. Stripe will automatically retry the charge, but if it continues to fail your subscription will be cancelled.
    </p>
    ${actionButton('Update Payment Method', settingsUrl)}
    <p style="margin:0;font-size:13px;color:#9ca3af;line-height:1.6;">
      If you believe this is an error, please contact <a href="mailto:support@jobhackai.io" style="color:#1976D2;text-decoration:underline;">support@jobhackai.io</a>.
    </p>
  `;
  return { subject: 'Action required: payment failed for your JobHackAI subscription', html: emailWrapper(body) };
}

/**
 * Confirmation email when a subscription is cancelled
 */
export function subscriptionCancelledEmail(userName, planName, accessEndDate) {
  const name = escapeHtml(userName || 'there');
  const plan = escapeHtml(planName || '');
  const formattedDate = accessEndDate
    ? new Date(accessEndDate).toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' })
    : 'the end of your current billing period';
  const body = `
    <h2 style="margin:0 0 16px;font-size:20px;color:#1F2937;">Your subscription has been cancelled</h2>
    <p style="margin:0 0 16px;font-size:15px;color:#374151;line-height:1.6;">
      Hi ${name}, your ${plan} subscription has been cancelled. You'll continue to have access to your plan features until <strong>${formattedDate}</strong>.
    </p>
    <p style="margin:0 0 16px;font-size:15px;color:#374151;line-height:1.6;">
      After that, your account will revert to the free tier. Cancelling your subscription does not delete your account or saved content immediately. See our <a href="https://app.jobhackai.io/privacy">Privacy Policy</a> for content retention, deletion options, and inactive-account handling.
    </p>
    <p style="margin:0 0 8px;font-size:15px;color:#374151;line-height:1.6;">
      Changed your mind? You can resubscribe at any time.
    </p>
    ${actionButton('Resubscribe', 'https://app.jobhackai.io/pricing-a.html')}
  `;
  return { subject: 'Your JobHackAI subscription has been cancelled', html: emailWrapper(body) };
}

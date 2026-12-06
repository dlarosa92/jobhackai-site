-- Migration 037: welcome email marker, and the cutoff for existing accounts.
--
-- The API middleware sends one welcome email per account once its address is
-- verified: an email signup after its verification link, a Google or LinkedIn
-- signup at its first authenticated request (app/functions/_lib/welcome-email.js,
-- docs/welcome-email.md). users.welcome_email_sent_at records it:
--   NULL            due; only records created after the backfill below
--   a timestamp     claimed right before sending, and kept once Resend accepted
--                   the email or its outcome was ambiguous: never sent twice
--   'rejected'      Resend rejected the request (400 or 422)
--   'existing'      the Firebase account predates the cutoff; its record only
--                   appeared later
--   'backfill-037'  the record existed when the backfill ran
--
-- No existing account is ever emailed. The backfill marks every record that
-- exists when it runs, and the cutoff records that moment. A Firebase account
-- can still have no users record yet (production creates the record at the
-- first verified request only from this release on): when it appears later,
-- the sender reads the account's creation time from Firebase and marks it
-- 'existing' instead of emailing it when it predates the cutoff.
--
-- Operator order, each step with the owner's approval: apply to dev, then QA,
-- before the code that reads these is deployed there; apply to production
-- right before the release merge into main. Run the statements one at a time,
-- in this order. Code that runs before this migration sends nothing (with the
-- switch on, it logs schema_outdated once per isolate). WELCOME_EMAIL_ENABLED
-- stays unset (off) until the environment has been checked.
--
-- The ALTER runs once per database (SQLite has no ADD COLUMN IF NOT EXISTS).
-- Everything after it is safe to run again: it marks only records still NULL
-- and moves the cutoff forward. Run those statements again right before
-- turning WELCOME_EMAIL_ENABLED on, so every account created while it was off
-- (including any the old checkout email already welcomed) counts as existing.
--
-- Verify:
--   npx wrangler d1 execute <db> --remote --command="SELECT COUNT(*) FROM users WHERE welcome_email_sent_at IS NULL;"
--   npx wrangler d1 execute <db> --remote --command="SELECT existing_before FROM welcome_email_cutoff;"

ALTER TABLE users ADD COLUMN welcome_email_sent_at TEXT;

UPDATE users SET welcome_email_sent_at = 'backfill-037' WHERE welcome_email_sent_at IS NULL;

CREATE TABLE IF NOT EXISTS welcome_email_cutoff (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  existing_before TEXT NOT NULL
);

INSERT INTO welcome_email_cutoff (id, existing_before)
  VALUES (1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  ON CONFLICT (id) DO UPDATE SET existing_before = excluded.existing_before;

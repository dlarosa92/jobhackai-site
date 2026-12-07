-- Migration 037: welcome email marker, and the cutoff for existing accounts.
--
-- The API middleware sends one welcome email per account in this database
-- once its address is verified: an email signup after its verification link,
-- a Google or LinkedIn signup at its first authenticated request
-- (app/functions/_lib/welcome-email.js, docs/welcome-email.md).
-- users.welcome_email_sent_at records it:
--   NULL            due; only records created after the backfill below
--   a timestamp     claimed right before sending, and kept once Resend accepted
--                   the email or its outcome was ambiguous: never sent twice
--                   from this database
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
-- The marker is per database, not per Firebase account. Dev and QA serve one
-- Firebase project (js/firebase-config.js) but each has its own database, so
-- an account used on both gets one welcome from each while the switch is on
-- in both. Operator rule: while dev and QA share a Firebase project,
-- WELCOME_EMAIL_ENABLED may be 'true' in at most one of the dev and QA Pages
-- projects at a time. Turn it off in one, and wait until that deployment is
-- live, before turning it on in the other. Step 2 below then moves the cutoff
-- past the creation of every account the other environment could have
-- welcomed, so no account gets a second welcome across dev and QA. The Resend
-- Idempotency-Key, welcome/<Firebase project>/<SHA-256 of the UID>, is the
-- same in dev and QA: for 24 hours Resend refuses the second environment's
-- send with 409, which keeps its claim. That backs the rule up for 24 hours
-- and does not replace it. Production has its own Firebase project and is
-- independent.
--
-- A deployment that still has the old checkout welcome sender (develop and
-- main until they carry this release) counts as switch on for that rule,
-- whatever its WELCOME_EMAIL_ENABLED says: it welcomes at checkout without
-- reading this marker. So turn the switch on in dev only once QA is live on
-- this release with the switch unset (and run step 2 in dev after that), or,
-- while QA still has the old sender, test dev only with accounts that are
-- never used on QA.
--
-- Applying it, each step with the owner's approval: apply to dev, then QA,
-- before the code that reads these is deployed there; apply to production
-- right before the release merge into main. Run the statements one at a time,
-- in this order. Code that runs before this migration sends nothing (with the
-- switch on, it logs schema_outdated once per isolate).
--
-- The ALTER runs once per database (SQLite has no ADD COLUMN IF NOT EXISTS).
-- Everything after it is safe to run again: it marks only records still NULL
-- and moves the cutoff forward.
--
-- Turning WELCOME_EMAIL_ENABLED on, every time and in each environment, in
-- this order:
--   1. Deploy the release that no longer sends the welcome email from
--      checkout, with WELCOME_EMAIL_ENABLED unset (off). Never turn it on in
--      that release deployment itself. Once it is deployed, a later switch on
--      starts at step 2.
--   2. Once that deployment is live there (and, in dev or QA, once the switch
--      is off in the other and that deployment is live too), run the backfill
--      UPDATE and the cutoff INSERT below again, so every account created
--      until then (including any the old checkout email already welcomed)
--      counts as existing.
--   3. Only then, once the environment has been checked, set
--      WELCOME_EMAIL_ENABLED to true and redeploy: Pages variables apply at
--      the next deployment.
--
-- Rollback rule: never roll an environment back past this release while
-- WELCOME_EMAIL_ENABLED is true there. An older deployment still has the
-- checkout welcome sender, which neither reads nor sets this marker, so an
-- account it welcomes stays NULL here and the next deployment with the switch
-- on welcomes it a second time. If it happened, roll forward only to a
-- deployment with the switch unset, rerun step 2 once that deployment is live,
-- and only then turn the switch on (step 3).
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

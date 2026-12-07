# Welcome email

One welcome email per account in each environment's database, once its address is verified:

* Email and password signups: after the verification link is applied. The action page (`js/auth-action.js`) refreshes the Firebase ID token before it leaves, as `js/verify-email.js` already did, so the next API request carries the verified address.
* Google and LinkedIn signups: at the first authenticated API request.
* Never to an account that existed before migration 037, and at most once per account in each environment's database. Dev and QA share one Firebase project, so an account used on both could get one from each; the operator rule below prevents that. A deployment that still has the old checkout welcome sender can also cause a second one, in its own environment after a rollback or in the other of dev and QA; the rollback rule and the operator rule below prevent that.
* Never to an account being deleted, including a deletion requested while the send is being prepared.

Checkout no longer sends a welcome email of its own.

## How it works

The API middleware (`app/functions/api/_middleware.js`) reads `users.welcome_email_sent_at` in the identity sync it already runs, and only when the switch is on and the token qualifies, so an account that was already welcomed costs no extra statement. For a due account it queues `app/functions/_lib/welcome-email.js` as background work of the request's account operation, which:

1. claims the marker with one atomic `UPDATE ... RETURNING`: still NULL, the record's address equal to the token's verified address, no deletion tombstone and no deletion in progress. Only the request that claims it goes on;
2. reads the account's creation time from Firebase. An account created before the cutoff that migration 037 recorded is marked `existing` and gets nothing;
3. right before the send, runs one more guarded `UPDATE ... RETURNING` that asserts this attempt still holds its own claim and that there is still no deletion tombstone and no deletion in progress. The lookup can take seconds, and a deletion requested meanwhile leaves no row: nothing is sent, the claim is kept (never released) and the line logs `withdrawn`. A database error there also sends nothing and keeps the claim, and logs `recheck_failed`;
4. sends through Resend with `Idempotency-Key: welcome/<Firebase project id>/<SHA-256 of the UID, lowercase hex>` and a 10 second timeout. The project id is `FIREBASE_PROJECT_ID`, the binding the middleware verifies tokens against; the key never carries the UID, the address or `users.id`.

A token qualifies when `email_verified` is `true`. A LinkedIn sign in (`oidc.linkedin.com`) whose token carries no `email_verified` claim also qualifies; a claim that is present always decides.

| `welcome_email_sent_at` | Meaning |
| --- | --- |
| NULL | due |
| a timestamp | claimed for a send; kept once Resend accepted it, whenever the outcome is unknown, and when the check right before the send stopped it, because a missing welcome is better than a second one |
| `rejected` | Resend rejected the request (400 or 422); never retried |
| `existing` | the Firebase account predates the cutoff |
| `backfill-037` | the record existed when migration 037 ran |

A refused API key (401 or 403) or an unreachable Firebase releases the claim back to NULL, and that isolate stops sending for ten minutes; the lookup logs `lookup_failed` with `"reason":"unavailable"`. A Firebase answer that cannot be used, such as an account without a valid creation time (missing, null, or not whole epoch milliseconds), is handled the same way but logs `"reason":"invalid_response"`, so it can never make an existing account look new and the log tells it from an outage. A Firebase lookup that finds no account also releases it, without the pause, and logs `"reason":"not_found"`.

Logs: one `[WELCOME-EMAIL]` line per attempt with the outcome only, never an address, UID, key or provider response. Outcomes: `sent`, `not_claimed`, `existing`, `withdrawn`, `recheck_failed`, `rejected`, `refused`, `ambiguous`, `lookup_failed`, `schema_outdated`, `config_invalid`, `unavailable`, `invalid_request`, `failed`. `config_invalid` carries `"reason":"project_id_missing"` when `FIREBASE_PROJECT_ID` is missing or blank. `schema_outdated`, `config_invalid` and `unavailable` are logged once per isolate for each reason.

## Rollout, each step with the owner's approval

1. Dev: apply migration 037 to `jobhackai-dev-db` before this code reaches `dev0`.
2. QA: apply it to `jobhackai-qa-db` before the code reaches `develop`.
3. Production: apply it to `jobhackai-prod-db` right before the release merge into `main`.

D1 keeps no migrations ledger. Run the four statements of `app/db/migrations/037_welcome_email_marker.sql` one at a time, in order, for example with `wrangler d1 execute <db> --remote --command="<statement>"`. The `ALTER` runs once per database; the other three are safe to run again. Then check:

```sh
wrangler d1 execute <db> --remote --command="SELECT COUNT(*) FROM users WHERE welcome_email_sent_at IS NULL;"
wrangler d1 execute <db> --remote --command="SELECT existing_before FROM welcome_email_cutoff;"
```

Code that runs before the migration sends nothing (with the switch on, it logs `schema_outdated`).

## Configuration and kill switch

Every environment needs, as the deletion and inactivity notices already do: `ENVIRONMENT` (dev, qa or prod), `FRONTEND_URL` equal to that environment's frontend (`https://dev.jobhackai.io`, `https://qa.jobhackai.io` or `https://app.jobhackai.io`), `RESEND_API_KEY`, `FIREBASE_PROJECT_ID` and `FIREBASE_SERVICE_ACCOUNT_JSON`. Anything missing or mismatched sends nothing and logs `config_invalid`. Nothing is claimed then, so the account stays due. Without `FIREBASE_PROJECT_ID` there is no Idempotency-Key to send with, and the line names it with `"reason":"project_id_missing"`.

`WELCOME_EMAIL_ENABLED` is the kill switch: only the exact value `true` sends, and unset means off. Pages variables apply at the next deployment, so every change to it, on or off, takes effect only once a new deployment is live. Leave it unset until the environment has been checked.

## Turning it on

Every time the switch is turned on, in each environment, with the owner's approval, in this order:

1. Deploy the release that no longer sends a welcome email from checkout, with `WELCOME_EMAIL_ENABLED` unset. Never turn the switch on in that release deployment itself. Once it is deployed, a later switch on starts at step 2.
2. Once that deployment is live in that environment, run the backfill and cutoff statements of migration 037 again (the second and the fourth). Every account created until then counts as existing, including any the old checkout email already welcomed; running them before the old checkout code is gone would leave a gap in which it could still welcome a new account that then gets a second email. In dev or QA, also wait until the switch is off in the other one and that deployment is live (see below) before running them.
3. Then set `WELCOME_EMAIL_ENABLED=true` and redeploy, a separate deployment after the release. The switch is on only once this deployment is live.

Rollback rule: never roll an environment back past this release while `WELCOME_EMAIL_ENABLED` is `true` there. An older deployment still has the checkout welcome sender, which neither reads nor sets the marker, so an account it welcomes stays due, and the next deployment with the switch on welcomes it a second time from the same database. If it happened, roll forward only to a deployment with the switch unset, rerun step 2 (the backfill and the cutoff) once that deployment is live, and only then turn the switch on (step 3).

## Dev and QA share a Firebase project

`js/firebase-config.js` serves the dev Firebase project (`jobhackai-90558`) on both `dev.jobhackai.io` and `qa.jobhackai.io`, so one Firebase account, with one UID, can sign in to both. Dev and QA still have separate D1 databases (`jobhackai-dev-db` and `jobhackai-qa-db`), and the `users.welcome_email_sent_at` marker and the cutoff live in them. So the guarantee is once per account in each environment's database, and an account used on both dev and QA would get one welcome email from each while the switch is on in both.

Operator rule: while dev and QA share a Firebase project, `WELCOME_EMAIL_ENABLED` may be `true` in at most one of the dev and QA Pages projects at a time. Turn it off in one, and wait until that deployment is live, before turning it on in the other. Step 2 above then moves the other environment's cutoff past the creation of every account the first one could have welcomed, so those accounts count as existing there and no account gets a second welcome across dev and QA.

Any deployment that still has the old checkout welcome sender (`develop` and `main` until they carry this release) counts as switch on for this rule, whatever its `WELCOME_EMAIL_ENABLED` says: it welcomes at checkout without reading the marker. So turn the switch on in dev only once QA is live on this release with the switch unset (and run step 2 in dev after that), or, while QA still has the old sender, test dev only with accounts that are never used on QA.

The Idempotency-Key backs this rule up for 24 hours and does not replace it. It is built from the Firebase project and a hash of the UID, so dev and QA send the same key for the same account. Resend keeps a key for 24 hours and refuses a later request with the same key and a different payload with 409 (dev and QA payloads differ, because each links its own frontend). The sender treats that 409 as ambiguous and keeps the claim, so that environment sends nothing more for the account. After 24 hours Resend has forgotten the key, and only the rule and the rerun of step 2 prevent a second welcome.

Production uses its own Firebase project (`jobhackai-prod-510a4`) and its own database, so it is independent of this rule: its switch can be on whatever dev and QA do, and its keys carry its own project id, so they never match a dev or QA key.

## Expected volume

One email per new account with a verified address, so at most the number of new signups in that environment, and none for existing accounts. Each send also costs one Firebase token exchange and one account lookup. Dev, QA and production share one Resend account: test signups in dev and QA draw on the same quota and sending reputation, so use addresses you control.

# Welcome email

One welcome email per account, once its address is verified:

* Email and password signups: after the verification link is applied. The action page (`js/auth-action.js`) refreshes the Firebase ID token before it leaves, as `js/verify-email.js` already did, so the next API request carries the verified address.
* Google and LinkedIn signups: at the first authenticated API request.
* Never to an account that existed before migration 037, and never twice.

Checkout no longer sends a welcome email of its own.

## How it works

The API middleware (`app/functions/api/_middleware.js`) reads `users.welcome_email_sent_at` in the identity sync it already runs, and only when the switch is on and the token qualifies, so an account that was already welcomed costs no extra statement. For a due account it queues `app/functions/_lib/welcome-email.js` as background work of the request's account operation, which:

1. claims the marker with one atomic `UPDATE ... RETURNING`: still NULL, the record's address equal to the token's verified address, no deletion tombstone and no deletion in progress. Only the request that claims it goes on;
2. reads the account's creation time from Firebase. An account created before the cutoff that migration 037 recorded is marked `existing` and gets nothing;
3. sends through Resend with `Idempotency-Key: welcome/<environment>/<users.id>` and a 10 second timeout.

A token qualifies when `email_verified` is `true`. A LinkedIn sign in (`oidc.linkedin.com`) whose token carries no `email_verified` claim also qualifies; a claim that is present always decides.

| `welcome_email_sent_at` | Meaning |
| --- | --- |
| NULL | due |
| a timestamp | claimed for a send; kept once Resend accepted it and whenever the outcome is unknown, because a missing welcome is better than a second one |
| `rejected` | Resend rejected the request (400 or 422); never retried |
| `existing` | the Firebase account predates the cutoff |
| `backfill-037` | the record existed when migration 037 ran |

A refused API key (401 or 403) or an unreachable Firebase releases the claim back to NULL, and that isolate stops sending for ten minutes. A Firebase lookup that finds no account also releases it, without the pause.

Logs: one `[WELCOME-EMAIL]` line per attempt with the outcome only, never an address, UID, key or provider response. Outcomes: `sent`, `not_claimed`, `existing`, `rejected`, `refused`, `ambiguous`, `lookup_failed`, `schema_outdated`, `config_invalid`, `unavailable`, `invalid_request`, `failed`. `schema_outdated`, `config_invalid` and `unavailable` are logged once per isolate.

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

Every environment needs, as the deletion and inactivity notices already do: `ENVIRONMENT` (dev, qa or prod), `FRONTEND_URL` equal to that environment's frontend (`https://dev.jobhackai.io`, `https://qa.jobhackai.io` or `https://app.jobhackai.io`), `RESEND_API_KEY`, `FIREBASE_PROJECT_ID` and `FIREBASE_SERVICE_ACCOUNT_JSON`. Anything missing or mismatched sends nothing and logs `config_invalid`.

`WELCOME_EMAIL_ENABLED` is the kill switch: only the exact value `true` sends, and unset means off. Pages variables apply at the next deployment. Leave it unset until the environment has been checked. Right before turning it on, run the backfill and cutoff statements of migration 037 again (the second and the fourth), so that every account created while it was off counts as existing, including any the old checkout email already welcomed.

## Expected volume

One email per new account with a verified address, so at most the number of new signups in that environment, and none for existing accounts. Each send also costs one Firebase token exchange and one account lookup. Dev, QA and production share one Resend account: test signups in dev and QA draw on the same quota and sending reputation, so use addresses you control.

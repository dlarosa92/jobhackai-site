# Reconcile a stopped account operation

Use this procedure when an `active` or `uncertain` operation claim prevents account deletion or exclusive maintenance after the originating invocation has stopped. The operator tool shares the private inspect/plan/apply/receipt workflow described in [deletion-execution-reconciliation.md](deletion-execution-reconciliation.md). Use `--operation=OPERATION_ID` instead of `--job`. These target modes are mutually exclusive. Production application of this evidence procedure remains held for every target. The one exception so far, the single retention claim the owner approved on 2026-12-07, was released that day and its allowlist entry removed; see [Approved production release of one retention claim](#approved-production-release-of-one-retention-claim) below. No recovery mode is enabled by this draft. The bulk release of stranded API claims below has its own production procedure.

Every admitted operation now records its purpose and emits an opaque operation reference for correlation with the platform invocation. The receipt carries purpose/owner/event identifiers and evidence references; it contains no address, credential, transcript, campaign payload or provider response. A claim's age is never evidence that work stopped.

## Determine the outcome from authoritative evidence

Verify the exact invocation is terminal, including registered background work, and that external requests are no longer outstanding. Correlate `account-operation started` with Cloudflare's terminal invocation result. If logs are missing or a provider outcome remains unresolved, retain the hold unless the delivery-only suppression procedure below applies. Use the same private evidence references, observation ordering and 30-minute freshness bound as the deletion execution procedure. For operation mode, `evidence.invocation.executionToken` is the operation ID.

Choose one of these dispositions in the reviewed JSON:

| Disposition | Applies to | Required evidence and behavior |
| --- | --- | --- |
| `verified` | API, webhook, maintenance, or already recorded terminal delivery | Verify the request's provider and local effects, including partial failures, against its actual purpose. Billing requires correct Stripe account/mode, affected object/request IDs, event ledger, entitlements and cache state. Do not infer correctness from an event being present or an HTTP status. `providers.status` must be `settled`. The command records review and finishes the hold without changing provider or financial state. |
| `retry_storage` | Retention only | Verify the retention invocation and its KV/D1 requests are terminal. Review remaining references and ownership. `providers.status` may be `storage_only` or `settled`. Release the hold for the normal retention worker to re-evaluate ownership/eligibility and repeat idempotent cleanup. This is not a receipt of completed retention and does not advance its cursor. |
| `suppress_delivery` | Analytics, voice follow-up, inactivity warning only | Verify the invocation and provider requests have stopped. Delivery may remain unknown, represented by `providers.status: "settled_unknown"`; `pendingRequests` must still be false. Atomically preserve uncertainty, prevent future sending and finish the account hold. Never use this to dismiss an unresolved charge, checkout or subscription mutation. |

For any partial billing/account state, complete the appropriate reviewed repair first, then make a fresh inspection. The tool neither performs that repair nor automatically trusts a provider response. No external request is made by the reconciliation itself. Evidence validation checks structure, correlation, ordering and the exact current snapshot; it cannot prove that an operator's attestation is true.

Additional delivery rules:

- An Analytics `verified` disposition requires an already terminal local record. `accepted_unverified` stays unverified; no Google receipt or revenue is invented. Both verified and suppressed event receipts prevent admission for the same event key even if someone resets the outbox or substitutes another UID. Financial payments/refunds are untouched.
- A follow-up `verified` disposition requires its marker and reviewed `providers.deliveryOutcome: "accepted"` evidence. Suppression preserves or stamps its no-resend marker. Every reconciled follow-up remains fenced even if that marker is later cleared; ordinary account requests still work.
- An inactivity warning is verified only when its accepted receipt, operation ID and user notice timestamp agree. Suppression keeps the warning `needs_review`, does not start a notice period and suppresses future automatic inactivity work for that UID. The user can still explicitly request deletion. Do not remove the suppression to start another notice cycle without separate reviewed evidence and authorization.
- A completion-notification outbox record has no account-operation claim because erasure has already completed. It follows its own no-resend and address-expiry rules; do not invent an operation ID to repair it here.

## Commands

Use a private directory and a new filename for each report:

```sh
node app/scripts/deletion-execution-reconcile.mjs \
  --env=qa --operation=OPERATION_ID --report=/private/path/inspection.json
```

Copy the inspection to a review file, preserve its snapshot, set `disposition` as above, and fill the evidence fields from the actual incident record. The inspection contains no email address or content. Reuse the evidence format in the deletion-execution procedure, with the operation ID as `invocation.executionToken`.

```sh
# Preview only: current-state reads plus a guarded SQL plan.
node app/scripts/deletion-execution-reconcile.mjs \
  --env=qa --operation=OPERATION_ID --review=/private/path/review.json \
  --report=/private/path/plan.json

# Apply the reviewed nonproduction outcome, then verify its audit receipt.
node app/scripts/deletion-execution-reconcile.mjs \
  --env=qa --operation=OPERATION_ID --review=/private/path/review.json --apply \
  --report=/private/path/application.json

# If the apply response is lost, look up its saved ID; do not re-submit.
node app/scripts/deletion-execution-reconcile.mjs \
  --env=qa --operation=OPERATION_ID --receipt=RECONCILIATION_ID \
  --report=/private/path/receipt.json
```

One guarded INSERT and trigger atomically record the evidence, settle exactly the selected hold and preserve any required delivery suppression. A changed claim, owner or related marker/receipt aborts the statement, with no partial audit or release. A late or replayed plan cannot release a new operation. The evidence hash and receipt survive later removal of completed claims, so deleting a claim cannot authorize a resend. The tool never expires a live claim or labels incomplete deletion complete.

## Before activation

Real SQLite tests and worker fixtures must verify each disposition, rollback, concurrent changes, no-resend fences and subsequent normal recovery. Then validate the reviewed candidate in QA with disposable authorized fixtures, including platform-log correlation and actual request termination. These tests do not establish real provider termination. Independent Firebase/Stripe writers, active voice-session handling, scheduled runtime bounds and final deployment review remain release gates.

## Bulk release of stranded API claims

Approved by the owner on 2026-12-06. Before PR #1309, a reload, a cancelled fetch or a closed tab between admission and settlement cancelled the request and stranded its claim as `active`. QA held 1,260 such claims and production 437 across 5 accounts. Their platform logs had aged out, so the evidence procedure above could not release them, and each one permanently blocked deletion and exclusive maintenance (retention, inactivity) for its account.

This one class may be released in bulk, with one receipt per claim (migration 036, table `account_operation_stale_releases`):

- kind `account`, purpose `api`, state `active`;
- created at least 24 hours earlier. Cloudflare cancels a request's work no later than 30 seconds after its client disconnects, and since PR #1309 a cancelled request settles its own claim inside that window;
- on an account with no voice provider call that is not `closed`;
- on an account with no unfinished billing claim.

Everything else stays on the evidence procedure above: billing, webhook, analytics, follow-up, retention, inactivity and maintenance claims, and every `uncertain` claim. An account with an unfinished billing claim keeps all of its API claims held until that billing claim is reconciled.

The rule does not depend on when a claim was stranded. A claim stranded after PR #1309 (replayed through dev0 as #1314), by an isolate killed outright or by a handler still running 30 seconds after its client left, is released the same way once it meets every condition above.

The migration's trigger checks every condition again when each receipt is written and settles exactly that claim; any mismatch aborts the whole statement. A claim can be receipted only once.

```sh
# Apply the migration to the target database first.
wrangler d1 execute jobhackai-qa-db --remote --file=app/db/migrations/036_stale_api_claim_releases.sql

# Preview, read only: releasable claims and why the rest stay held (counts only).
node app/scripts/stale-api-claim-release.mjs --env=qa

# Apply: one receipt per released claim, at most 500 per atomic statement.
node app/scripts/stale-api-claim-release.mjs --env=qa --apply --batch=qa-YYYYMMDD-1 --operator=NAME
```

Every run of this tool, a preview included, needs the owner's go ahead under rule 5 of AGENTS.md and CLAUDE.md: dev, then QA, then production, each with the owner's approval. Previews and dev and QA applies take no `--production-approval` argument; only a production apply also records the owner's approval on its receipts. See [Production](#production) below.

A read that fails is tried once more after 10 seconds, because D1 has failed a read right after an apply statement and then answered it normally; a second failure stops the run with `reconciliation_database_request_failed`. An apply statement is never retried: if it fails, the run stops at once, and the receipts check shows what it wrote.

Use a new `--batch` for every run, so that a batch's receipts belong to one run. Before any read, the tool refuses an apply whose `--batch` or `--operator` is not a reference of letters, digits and `:/._-` that starts with a letter or digit (`stale_release_reference_invalid`). To review an apply:

- Every receipt in the batch points to a claim that is now `finished`, with the same owner, receipted at least 24 hours after the claim was created, unless a completed deletion has removed the claim since: the query below returns `0` for `not_finished`, `under_24_hours`, `owner_mismatch` and `removed_without_deletion`.
- `claim_removed` counts the receipts whose claim no longer exists. A release lets a deletion that was waiting for the claim go ahead, and a completed deletion removes the account's finished claims, so `claim_removed` can be above `0` for a correct run at any time after the apply. `removed_without_deletion` counts the removed claims whose account has no completed deletion job; it must be `0`.
- `receipts.released` is what the run released. It can be higher than `before.releasable_claims`, because the tool checks again before every round and also releases a claim that turns 24 hours old during the run.
- `after.releasable_claims` is `0`, unless a claim turned 24 hours old after the last round.
- The `held_*` counts are information only. Live requests, voice calls and billing claims change them during normal traffic, so a correct run does not leave them unchanged.

```sql
SELECT COUNT(*) AS receipts,
  COUNT(CASE WHEN c.id IS NOT NULL AND c.state IS NOT 'finished' THEN 1 END) AS not_finished,
  COUNT(CASE WHEN julianday(r.created_at) - julianday(r.claim_created_at) < 1 THEN 1 END) AS under_24_hours,
  COUNT(CASE WHEN c.id IS NOT NULL AND c.auth_id IS NOT r.auth_id THEN 1 END) AS owner_mismatch,
  COUNT(CASE WHEN c.id IS NULL THEN 1 END) AS claim_removed,
  COUNT(CASE WHEN c.id IS NULL AND NOT EXISTS (SELECT 1 FROM account_deletion_jobs j
    WHERE j.auth_id = r.auth_id AND j.phase = 'complete') THEN 1 END) AS removed_without_deletion
FROM account_operation_stale_releases r
LEFT JOIN account_operation_claims c ON c.id = r.operation_id
WHERE r.batch_ref = 'qa-YYYYMMDD-1';
```

### Production

Production runs only after the release that ships this tool, and only with the owner's explicit approval. Every guard above applies unchanged: the minimum age of 24 hours, at most 500 receipts per atomic statement, the trigger's checks and the counts only output.

A production preview takes no `--production-approval` argument; like every run, it still needs the owner's go ahead. A production apply also needs `--production-approval=REFERENCE`, where REFERENCE names the record of the owner's approval: `issue-` or `ledger-` and its number, optionally followed by `/` and one segment of letters, digits and `._-`, for example `issue-NNNN/comment-NNNN` with the numbers filled in. Its `--operator` is one plain name of letters, digits and `._-`, with no `/` or `:`. Every receipt of a production apply records the approval: its `operator_ref` is `NAME/approval:REFERENCE`, with exactly one `/approval:`, at most 200 characters in all.

Before any read, the tool refuses a production apply:

- without an approval reference (`production_release_approval_required`), or with one in another form, such as a word like `yes` (`production_release_approval_invalid`);
- with a placeholder from this page left in: `NAME`, `REFERENCE`, `YYYYMMDD` or `NNNN` (`production_release_placeholder`);
- with an operator that is not one plain name (`stale_release_reference_invalid`).

After one read of the receipts, and before any write, it also refuses a production apply:

- under a batch that already has receipts (`stale_release_batch_used`);
- under an approval whose receipts already span two batches, the apply and its rerun (`production_release_approval_used`). Batches are counted from their receipts, so a run that released nothing does not count.

Dev and QA refuse the argument (`production_release_approval_unexpected`).

1. **Preview.** Migration 036 is applied to the production database at release, schema before code, with the owner's approval; the preview fails until it is. With the owner's go ahead, run the preview and keep its output.
2. **Owner approval.** The owner reviews the preview counts and records the approval, with those counts, in the ledger or an issue. The approval covers the apply in step 3 and the rerun in step 5. Pass that record's reference as REFERENCE.
3. **Apply with the approval reference**, under a new batch, with every placeholder replaced. The output repeats the reference as `approval`.
4. **Receipts check.** Review the apply output as above, and run the query below with the batch and `NAME/approval:REFERENCE` of the run filled in. `receipts` must equal `receipts.released` from the apply output, and every other count except `claim_removed` must be `0`. Add the apply output and the check to the approval record.
5. **Rerun after 24 hours.** A claim stranded less than 24 hours before step 1, such as one stranded just before the release, was counted as `held_too_recent` and is still active. At least 24 hours after the first apply, repeat steps 1, 3 and 4 with a new batch and the same REFERENCE. Any further production run needs a new approval: the tool refuses a third batch under the same REFERENCE.

```sh
# 1. Preview, read only (counts only). It takes no --production-approval argument,
#    and like every run it needs the owner's go ahead.
node app/scripts/stale-api-claim-release.mjs --env=prod

# 3. Apply under the owner's approval, with every placeholder replaced: the tool
#    refuses NAME, REFERENCE, YYYYMMDD and NNNN. The rerun in step 5 uses a new batch name.
node app/scripts/stale-api-claim-release.mjs --env=prod --apply --batch=prod-YYYYMMDD-1 \
  --operator=NAME --production-approval=REFERENCE
```

```sql
-- 4. Receipts check for one production batch: every count except receipts and claim_removed is 0.
SELECT COUNT(*) AS receipts,
  COUNT(CASE WHEN c.id IS NOT NULL AND c.state IS NOT 'finished' THEN 1 END) AS not_finished,
  COUNT(CASE WHEN julianday(r.created_at) - julianday(r.claim_created_at) < 1 THEN 1 END) AS under_24_hours,
  COUNT(CASE WHEN c.id IS NOT NULL AND c.auth_id IS NOT r.auth_id THEN 1 END) AS owner_mismatch,
  COUNT(CASE WHEN c.id IS NULL THEN 1 END) AS claim_removed,
  COUNT(CASE WHEN c.id IS NULL AND NOT EXISTS (SELECT 1 FROM account_deletion_jobs j
    WHERE j.auth_id = r.auth_id AND j.phase = 'complete') THEN 1 END) AS removed_without_deletion,
  COUNT(CASE WHEN r.operator_ref IS NOT 'NAME/approval:REFERENCE' THEN 1 END) AS approval_not_recorded
FROM account_operation_stale_releases r
LEFT JOIN account_operation_claims c ON c.id = r.operation_id
WHERE r.batch_ref = 'prod-YYYYMMDD-1';
```

## Approved production release of one retention claim

**Status: done.** The claim was released on 2026-12-07 after the same commands passed on dev and QA with disposable fixture claims. Its receipt is the audit record, the claim is `finished`, and the allowlist in `app/scripts/deletion-execution-reconcile.mjs` is empty again, so every production apply is held. This section stays as the record of what was approved and how it was done, and as the pattern for a future approval. The commands below no longer apply anything on production.

Approved by the owner on 2026-12-07. Production held one stuck claim: operation `2ef87063-5a64-42e2-82a1-6655a06b988f`, kind `maintenance`, purpose `retention`, state `active`, created 2026-11-01 02:13:31 UTC. It refused every signed in API call for its account with 503 `account_operation_busy` and blocked that account's deletion.

The evidence procedure above correlates the claim with its invocation in the platform logs. Those logs have aged out, so that correlation is not available. The platform limits bound the invocation instead. Only the retention cleaner's scheduled handler admits a retention claim, and Cloudflare documents a maximum wall time of 15 minutes per Cron Trigger invocation and up to 20 minutes for existing work to finish during a runtime update ([Workers limits](https://developers.cloudflare.com/workers/platform/limits/)). An invocation that started 36 days earlier is therefore terminal. This bound stands in for the logs for this claim only. Everywhere else, a claim's age is still not evidence that its work stopped.

The disposition is `retry_storage`. It releases the hold so that the normal retention worker re-evaluates ownership and eligibility and repeats its idempotent cleanup. It does not advance the retention cursor and is not a receipt of completed retention.

For the release, the tool admitted this operation, and only this one, through a frozen allowlist in `app/scripts/deletion-execution-reconcile.mjs`. A production apply passed only with `--operation` set to this ID, a review whose disposition is `retry_storage`, a current row whose kind is `maintenance` and purpose is `retention`, and `evidence.operatorRef` set to exactly `owner-approval-2026-12-07-retention-claim`. The tool checks the target when it parses the arguments, and checks all of it again against the plan and the current row right before dispatch. Every other production apply, including every `--job`, `--voice-call` and `--voice-legacy` target, still fails with `production_reconciliation_held`, so every other production claim stays held. Every other guard is unchanged: the snapshot check, the evidence validation with its 30 minute freshness bound, the one guarded INSERT and its trigger, the `apply_pending` report written before dispatch and the receipt confirmation.

Fill the review's evidence as follows. Set `invocation.status` to `terminated`, `invocation.executionToken` to the operation ID, `invocation.observedAt` to the time you confirm the platform bound and `invocation.reference` to `developers.cloudflare.com/workers/platform/limits`. Set `providers.status` to `storage_only` and `pendingRequests` to `false`. Set `providers.reference` to the private record of the storage review, which covers the account's ownership and remaining references. Set `providers.observedAt` to when that review was made. It must not be earlier than `invocation.observedAt` or more than 30 minutes before the apply.

The plan refuses evidence whose times do not fit: `invocation.observedAt` must be at or after the claim's `created_at`, `providers.observedAt` must be at or after `invocation.observedAt`, not in the future, and at most 30 minutes old when the apply runs. If the storage review cannot be completed, or any of it is unresolved, stop: the hold stays and nothing is applied.

After the receipt was confirmed, the entry was removed from `PRODUCTION_RELEASES` in a follow up change, so that production application is held for every target again. The entry cannot release anything twice (a finished claim is not releasable), but an empty allowlist is the resting state.

Every step needs the owner's go ahead under rule 5 of AGENTS.md and CLAUDE.md. Follow them in this order:

1. **Dev.** Insert one disposable active retention maintenance claim for a made up auth_id that matches no account, created two hours earlier. Run the commands below with `--env=dev` and the fixture's ID, using the same review shape and the same approval reference. Confirm that the fixture claim is `finished` and its receipt exists, then remove the fixture. On dev and QA the allowlist is not consulted, so these runs validate the exact commands and review rather than the production guard.
2. **QA.** Repeat step 1 with `--env=qa` and a new disposable fixture claim.
3. **Production.** Run inspect, review, preview, apply and then the receipt lookup below. Afterwards, inspect again to a new report file and confirm that `snapshot.state` is `finished`.

```sh
# Inspect, read only.
node app/scripts/deletion-execution-reconcile.mjs \
  --env=prod --operation=2ef87063-5a64-42e2-82a1-6655a06b988f \
  --report=/private/path/inspection.json

# Review: copy inspection.json to review.json, keep its snapshot, set
# "disposition": "retry_storage" and fill "evidence" as described above.

# Preview, read only: the guarded SQL plan.
node app/scripts/deletion-execution-reconcile.mjs \
  --env=prod --operation=2ef87063-5a64-42e2-82a1-6655a06b988f \
  --review=/private/path/review.json --report=/private/path/plan.json

# Apply, within 30 minutes of providers.observedAt.
node app/scripts/deletion-execution-reconcile.mjs \
  --env=prod --operation=2ef87063-5a64-42e2-82a1-6655a06b988f \
  --review=/private/path/review.json --apply \
  --report=/private/path/application.json

# Receipt lookup with the ID from application.json. If the apply response was
# lost, use the ID in its apply_pending report and do not apply again.
node app/scripts/deletion-execution-reconcile.mjs \
  --env=prod --operation=2ef87063-5a64-42e2-82a1-6655a06b988f \
  --receipt=RECONCILIATION_ID --report=/private/path/receipt.json
```

Admitting any other production claim needs a new owner approval and a code change that goes through dev0, develop and main.

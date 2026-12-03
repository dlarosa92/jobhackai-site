# Operating assignment and owner handoff

This contract adds to the existing dashboard D1 database. It does not replace the work queue, create another production database, send messages, deploy product changes, or authorize spending. Apply additive migration `014-operating-handoff.sql` before deploying this Worker. The migration is independent of optional inbox-verification migration 013. Existing execution receipts and draft decisions remain unchanged.

## Overall cycle

A workflow run records one stage of work. A cycle records the current assignment, required stage identities, consolidated update, and observed delivery to Captain. A finished stage alone cannot finish a cycle.

- `GET /api/operating-cycles`: all unfinished cycles, the newest 100 completed cycles, production reviews, decision snapshot version/digest, and allowed destination thread IDs.
- `GET /api/operating-cycles/:cycleId`: `{cycle,currentReport,deliveryObservation,productionReviews,decisionSnapshotVersion,decisionSnapshotDigest}`. `cycle` contains `cycleId`, `version`, `state`, `assignment`, `requiredStages`, `stageBindings`, `stageBindingHistory`, `trigger`, `scheduledSlot`, `origin`, `checkpoint`, `reportRevision`, `currentReport`, and timestamps. Delivery observation is the immutable native D1 row, or null.
- `POST /api/operating-cycles/start` (`prepare`): `{cycleId,assignment,trigger,scheduledSlot,origin}`. Origin is `manual` or `scheduled`. Future slots are rejected. A retry must have the identical assignment and slot. Different assignments cannot replace the current one. The server freezes preparation/reconciliation requirements and coordination when the existing workflow policy says it is due. Daily coordination assignment eligibility begins at its actual slot; health grace controls lateness alerts and cannot defer that slot's work.
- `POST /api/workflow/start` accepts optional `cycleId` with the existing `workflow` field. It persists the owning cycle in the run baseline. Scheduled source/work stage periods derive from the cycle's original slot, including delayed execution. Cycle-bound scheduled coordination uses `coordination:<cycleId>` for its attempt identity; its one daily artifact remains bound to the real Eastern `coordinationPeriod`. A later cycle that froze a due huddle while an earlier attempt was running can revalidate the same daily artifact through its own stage after the live lease clears. It cannot borrow the earlier cycle's run or create a second daily huddle. With an explicit daily-slot policy, coordination health counts only the logical date of the last due Eastern daily slot, including its configured grace; finishing an older artifact late cannot satisfy a newer day. Without daily slots, the existing configured freshness window remains unchanged. Manual stages use `manual:<cycleId>` and never substitute for scheduled deadline success. Existing active-run and actor guards remain in force. A coordination stage also returns `coordinationPeriod`, its real Eastern daily artifact date. Use that date, never `manual:<cycleId>`, for the daily assessment. An exact existing assessment ID/document can be explicitly revalidated into a cycle-owned stage without rewriting it or creating another daily huddle.
- `POST /api/operating-cycles/bind-stage` (`prepare`): `{cycleId,expectedVersion,runId}`. Bind each started run before doing its work. The run must match the cycle, actor, workflow and expected period. The binding is immutable. If a start response or bind response is lost, read the existing run and retry; do not create another assignment. For an expired bound running attempt, inspect actual side effects and record its exact existing `/api/workflow/recover` acknowledgment first. Then `/api/workflow/start` may take `retryOf` with that exact run and the same cycle/workflow. Live, foreign, completed, uninspected or uncertain attempts cannot be retried. Bind the new attempt; it appends history and supersedes the old attempt only for that stage. Old attempts and evidence remain untouched. Reports require the latest bound attempt for every stage. A retry is never permission to repeat a verified send or release.
- `POST /api/operating-cycles/checkpoint` (`prepare`): `{cycleId,expectedVersion,checkpoint}`. Stores progress only while running. It cannot change the assignment or declare completion. Reread after conversation compaction before continuing work.
- `POST /api/operating-cycles/report` (`prepare`): `{cycleId,expectedVersion,markdown,sourceEvidence,requiredWorkflowOutcomes,decisionSnapshotVersion,hasBlocks}`. The exact complete set of bound, finished native stage outcomes is required. Each reference is `{runId,outcome}` with `advanced`, `checked`, `blocked`, or `failed`. Missing, borrowed or unfinished stages are rejected. Blocked/failed stages require `hasBlocks:true`.

`sourceEvidence` includes `checkedAt` and exactly one entry for each of `local_research`, `core_prospects`, `marketing`, `product`, `retrospective`, `lessons`, `monthly_report`. Each workflow entry identifies `scope` (`Core`, `Local`, or `Core and Local`), `outcome` (`progressed`, `blocked`, `not_due`, `preserved`), `whatChanged`, `nextAction`, and source `evidence` entries `{reference,fact,observedAt}`. An inaccessible source may use an empty evidence array only with an explicit blocked outcome and blocker. `not_due` requires a future `nextDue`. Source check/observation times cannot be in the future. Additional source and independent-review metadata is retained. Every still-pending production-review item ID must be present in the rendered update, including genuine dashboard links of the form `https://dashboard.jobhackai.io/#review-ITEMID`. Coverage requires an exact complete identifier or exact review-link fragment; a longer identifier or a word in an unrelated URL does not satisfy another pending decision.

Preparing a report creates immutable revision history and leaves the cycle `awaiting_delivery`. Its SHA256 digest binds UTF8 text after replacing CRLF/CR with LF, Unicode NFC normalization, and trimming outside whitespace only. Internal wording, spaces and punctuation remain exact. Retrying identical content/evidence/decision state preserves the same revision. A changed decision or source snapshot invalidates an undelivered report; prepare a new revision under the same cycle. Old revisions remain evidence.

## Independent destination observation

`POST /api/operating-cycles/confirm-delivery` (`reconcile`) takes:

```json
{
  "cycleId": "stable-cycle",
  "reportRevision": 1,
  "digest": "sha256-of-normalized-report",
  "destinationThreadId": "allowed-native-thread-id",
  "messageId": "native-assistant-message-id",
  "observedText": "Exact persisted final assistant text",
  "observedAt": "2026-12-03T18:00:00.000Z",
  "observationSource": "persisted_transcript"
}
```

`app_read_thread` is the other supported observation source. Optional `turnId`, `finalizedAt`, `sourceCursor`, and `observationEvidence` are retained. The allowlist is the nonsecret JSON-array Worker variable `OPERATING_DESTINATION_THREAD_IDS`. Production allows only the existing Captain thread; development and QA use distinct test IDs. A missing allowlist fails closed.

The independent local observer must read an actual completed assistant final response from the allowed destination, with native message/turn identity and evidence after the prepared cursor. Generation, a local report file, `delivered:true`, or a request to post is insufficient. Exact message text/digest, current report revision and pending-decision version are checked again by the API and atomic D1 insert guards. An outdated observation cannot overwrite the current cycle or count as completion. After the observed message is committed, the state becomes `completed` or `finished_with_blocks`. The latter proves delivery of a truthful blocked update, not complete source coverage.

Both executables use existing scoped credentials. Independent executable/readback checks are not separate cryptographic principals. The server cannot itself query the desktop app; acceptance also requires independently inspecting the actual Captain destination. The receipt proves observed persisted assistant output, not a phone notification or that the owner read it. A later owner decision does not rewrite an already-observed historical message. Exact delivery retries preserve the original receipt and historical snapshot even when today's decision version has advanced.

## Production reviews

Production review is separate from draft approval. `GET /api/production-reviews` exposes current packets, decisions and every source item with accepted QA. QA-ready items lacking a packet remain `needs_packet`; changed source snapshots remain `source_changed`. Neither is silently dropped or presented as ready for owner approval. Executed releases remain historical `production_recorded`. Earlier development/QA-deployed candidates without an accepted-QA receipt are not new production requests.

`POST /api/production-reviews/prepare` (`prepare`) takes `{itemId,expectedVersion,packet}`. Packet fields:

- `title`, `product` (`core` or `local`), `before`, `after`, `recommendation`;
- `qaCandidate` and `qaReceiptEventId`, bound to the exact native accepted-QA receipt;
- `productionReviewHead`, a separate exact commit found in the saved source snapshot;
- `sourceSnapshotRevision`, `sourceCheckedAt`, bound to that native snapshot/check;
- `requestedAt` (ISO timestamp or explicit null), `requestTimeBasis`;
- `evidence:[{reference,fact}]`, `lineage:{summary,evidence:[{reference,fact}]}`.

The saved source check time describes historical evidence. It is not a fresh production-status check. Unknown request time stays null; never replace it with a source-check or copy time. Preparation may version a packet, but a changed packet resets it to pending and preserves all earlier versions/decisions. An identical retry does not erase an existing decision.

`POST /api/production-reviews/decide` is owner-only and takes `{itemId,expectedVersion,action,note}`. Actions are `approve`, `changes`, or `decline`; requested changes require a note. This binds the exact production packet and preserves its distinct QA source. Machines cannot call this route or record an owner decision. Recording a decision does not deploy; existing native release receipts still require actual deployment evidence and the normal development, QA and production sequence. A source observation or machine receipt is not a fabricated owner approval.

## Monthly report projection

`GET /api/workflow` retains calendar period/identity and adds `calendarDue`, `deliveryStatus`, `completedRevisions`, `pendingRevisions`, and `resendAllowed:false`. A completed native monthly record clears `due` only when its immutable sent receipt matches the exact payload/provider, stored delivery/inbox evidence, exact attachment hash, and saved snapshot. Accepted/sent-only, malformed or mismatched records remain verification-required. A completed period does not hide a pending correction revision. This projection neither sends nor repeats a monthly report.

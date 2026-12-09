# Account deletion billing guard

The previous self-service handler deleted Firebase authentication before attempting subscription cancellation. A Stripe outage could leave a subscription running after the customer lost access to cancel it.

The handler now completes a strict billing scan and confirms cancellation before removing authentication. It reads both D1 and KV customer mappings, searches stored and token emails, follows customer/subscription pagination, and checks all owned duplicate customers. Email alone cannot authorize cancellation. Conflicting customer/subscription metadata or D1 ownership, unavailable dependencies, unknown subscription states, and incomplete pagination stop deletion with sign-in access intact. All candidate ownership checks finish before cancellation begins. Every nonterminal subscription is canceled, including paused and incomplete subscriptions; existing invoice obligations and past payments are not refunded.

Cancellation is not transactional across Stripe subscriptions. If one succeeds and another fails, the response explicitly says some subscriptions may have been canceled and allows retry. Firebase failure likewise reports completed cancellation accurately. The confirmation email runs after KV/tombstone attempts and discloses cleanup failures instead of promising universal data removal.

Validation: 23 focused tests exercise paging, duplicate customers, cross-account conflicts, service failures, partial cancellation/retry, handler ordering, and cleanup email outcomes. No live customer deletion or Stripe mutation was performed for this change.

## Remaining release gates

This is a bounded billing-order fix, not a complete durable erasure workflow. Cleanup after Firebase removal still uses best-effort steps without an authenticated retry or persistent recovery job. A coordinated deletion lock is also needed to prevent concurrent checkout/webhook activity during deletion, including pending Checkout Sessions. The inactive-account cleanup worker has its own deletion flow and has not been made equivalent by this patch. Legacy customers without a verifiable UID require support review rather than destructive guessing. Old customers under an unrelated former email with neither stored mapping nor current email are not globally discoverable by this scan. Production deployment and real account-deletion validation remain held.

Review follow-up: the existing Stripe environment/key mode guard now runs before all lookups. Any foreign active subscription blocks the entire deletion; unstamped nonproduction subscriptions also require support review. This preserves shared dev/QA Firebase access instead of merely skipping the foreign subscription and deleting its identity. Production legacy unstamped subscriptions retain support only with a verified live-mode key. Mode and stamp regression tests use the actual shared helpers.

## Unpaid invoices in an owner deletion (owner decision O9, 2026-12-09)

Before this change an unpaid invoice held a requested deletion indefinitely: canceling a subscription turns off Stripe's automatic collection but leaves its open invoice payable. The owner decided that a deletion the owner asks for forgives that balance, and that the dialog shows the amount first.

* **What is forgiven.** Only invoices of customers stamped with the account and passing the cross-account check, and only those stamped for this environment (dev and QA share one Stripe test account; production also accepts legacy unstamped invoices). Open and uncollectible invoices are voided; a one-off draft is deleted; a subscription draft cannot be deleted, so its automatic collection is turned off.
* **Order.** Every candidate is validated before the first write. Checkouts are expired, subscriptions canceled, then the invoices are read again, the payment check is repeated, and each is settled. A final scan must find nothing unpaid but such inert drafts.
* **Payments in progress.** The waiting payment of a voidable invoice (requires payment method, confirmation or action) moves no money; voiding cancels it. A processing or authorized payment, a partly paid invoice, an open invoice payment that is not a PaymentIntent, or a payment stamped for another account or environment holds the deletion with no write.
* **Confirmation.** Each void, delete or collection change is confirmed by its answer or, when the answer is lost or refused, by a fresh read. There is no idempotency key, so that a refused void is retried for real; a repeat finds the invoice already void and writes nothing.
* **Held requests.** The renewal stop also turns off automatic collection of owned open invoices, so nothing is collected while the request waits. It never voids.
* **Preview.** `GET /api/user/delete-preview` sums the amount remaining of the invoices the deletion would void, by currency. It only reads, returns amounts without identifiers, and answers "unknown" when anything cannot be read.
* **API version.** Invoice and invoice payment requests name `Stripe-Version: 2025-03-31.basil`, so the invoice parent and its payments have one known shape.
* **Unchanged.** The inactivity cleaner never writes to billing; subscription schedules still hold for reconciliation; earlier valid purchases are never refunded by this path.

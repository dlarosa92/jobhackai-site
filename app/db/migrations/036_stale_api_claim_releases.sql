-- Release API operation claims stranded before the client-disconnect fix.
--
-- Before PR #1309 a reload, a cancelled fetch or a closed tab between admission
-- and settlement cancelled the request and left its claim 'active' forever. An
-- unfinished claim blocks account deletion and exclusive maintenance (retention,
-- inactivity) for that account, and its platform logs age out, so the
-- evidence-based procedure in docs/account-operation-reconciliation.md can no
-- longer release it.
--
-- The owner approved (2026-12-06) releasing exactly this class, one receipt per
-- claim: kind 'account', purpose 'api', state 'active', created at least 24
-- hours earlier, on an account with no voice provider call that is not
-- 'closed' and no unfinished billing claim. Cloudflare cancels a request's work
-- at most 30 seconds after its client disconnects, so such a claim has no live
-- invocation behind it. Billing, webhook, analytics, follow-up, retention,
-- inactivity and maintenance claims, and every 'uncertain' claim, stay on the
-- evidence-based procedure. Receipts hold no customer content.
CREATE TABLE IF NOT EXISTS account_operation_stale_releases (
  id TEXT PRIMARY KEY NOT NULL,
  operation_id TEXT NOT NULL UNIQUE,
  auth_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind='account'),
  purpose TEXT NOT NULL CHECK (purpose='api'),
  state_before TEXT NOT NULL CHECK (state_before='active'),
  claim_created_at TEXT NOT NULL,
  updated_before TEXT NOT NULL,
  rule_version TEXT NOT NULL CHECK (rule_version='stale-api-v1'),
  min_age_hours INTEGER NOT NULL CHECK (min_age_hours>=24),
  batch_ref TEXT NOT NULL,
  operator_ref TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_stale_release_owner
  ON account_operation_stale_releases(auth_id);
CREATE INDEX IF NOT EXISTS idx_stale_release_batch
  ON account_operation_stale_releases(batch_ref);

-- Every condition is checked again at write time, inside the same statement,
-- and exactly the receipted claim is settled. Any mismatch aborts the whole
-- statement, so a stale preview or a concurrent change never releases a claim.
CREATE TRIGGER IF NOT EXISTS release_stale_api_claim
AFTER INSERT ON account_operation_stale_releases BEGIN
  UPDATE account_operation_claims SET state='finished', updated_at=datetime('now')
  WHERE id=NEW.operation_id AND auth_id=NEW.auth_id AND kind='account' AND purpose='api'
    AND state='active' AND created_at=NEW.claim_created_at AND updated_at=NEW.updated_before
    AND julianday(created_at) <= julianday('now', '-' || NEW.min_age_hours || ' hours')
    AND NOT EXISTS (SELECT 1 FROM voice_provider_calls v
      WHERE v.auth_id=NEW.auth_id AND v.state<>'closed')
    AND NOT EXISTS (SELECT 1 FROM account_operation_claims b
      WHERE b.auth_id=NEW.auth_id AND b.kind='billing' AND b.state<>'finished');
  SELECT CASE WHEN changes()<>1 THEN RAISE(ABORT,'stale_release_conflict') END;
END;

-- Evidence only: never rewrite a send or perform an external action.
CREATE TABLE IF NOT EXISTS work_verifications (
  event_id TEXT PRIMARY KEY,
  item_id TEXT NOT NULL REFERENCES work_items(id),
  receipt_event_id TEXT NOT NULL REFERENCES work_receipts(event_id),
  candidate TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind='inbox_delivery'),
  native_id TEXT NOT NULL,
  evidence_url TEXT NOT NULL,
  summary TEXT NOT NULL,
  observed_at TEXT NOT NULL,
  recorded_at TEXT NOT NULL,
  run_id TEXT NOT NULL REFERENCES workflow_runs(id),
  UNIQUE(receipt_event_id,kind),
  UNIQUE(native_id,kind)
);
CREATE TRIGGER IF NOT EXISTS verifications_no_update BEFORE UPDATE ON work_verifications
BEGIN SELECT RAISE(ABORT,'Verification evidence is immutable'); END;
CREATE TRIGGER IF NOT EXISTS verifications_no_delete BEFORE DELETE ON work_verifications
BEGIN SELECT RAISE(ABORT,'Verification evidence is immutable'); END;
CREATE TRIGGER IF NOT EXISTS board_changed_work_verifications_insert AFTER INSERT ON work_verifications
BEGIN UPDATE board_revision SET revision=revision+1 WHERE id=1; END;

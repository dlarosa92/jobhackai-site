CREATE TABLE IF NOT EXISTS monthly_costs (
  month TEXT PRIMARY KEY,
  amount_cents INTEGER NOT NULL CHECK (amount_cents >= 0),
  complete INTEGER NOT NULL DEFAULT 0 CHECK (complete IN (0, 1)),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS campaign_items (
  id TEXT PRIMARY KEY,
  channel TEXT NOT NULL,
  title TEXT NOT NULL,
  detail TEXT NOT NULL,
  review_url TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('pending', 'approved', 'sent', 'scheduled', 'published', 'hold')),
  evidence TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  sort_order INTEGER NOT NULL,
  impact TEXT NOT NULL DEFAULT 'campaign' CHECK (impact IN ('customer', 'prospect', 'campaign')),
  next_action TEXT NOT NULL DEFAULT '',
  gmail_thread_id TEXT
);

CREATE TABLE IF NOT EXISTS gmail_sync_state (
  id INTEGER PRIMARY KEY CHECK (id=1), sync_id TEXT NOT NULL, mailbox TEXT NOT NULL, label_id TEXT NOT NULL,
  started_at TEXT NOT NULL, completed_at TEXT NOT NULL, received_at TEXT NOT NULL, thread_count INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS gmail_threads (
  thread_id TEXT PRIMARY KEY, last_message_id TEXT NOT NULL, sender TEXT NOT NULL, subject TEXT NOT NULL,
  preview TEXT NOT NULL, state TEXT NOT NULL CHECK (state IN ('needs_review', 'waiting')), last_message_at TEXT NOT NULL,
  impact TEXT NOT NULL DEFAULT 'prospect' CHECK (impact IN ('customer', 'prospect')),
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0,1)), seen_sync_id TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS outreach_messages (
  id TEXT PRIMARY KEY, business_key TEXT NOT NULL, recipient TEXT NOT NULL,
  revision TEXT NOT NULL, packet TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'review' CHECK(state IN ('review','queued','sending','sent','uncertain')),
  approved_revision TEXT, approved_at TEXT,
  history TEXT, history_at TEXT, routing TEXT, routing_at TEXT,
  attempt_id TEXT UNIQUE, sent_message_id TEXT, sent_thread_id TEXT,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS outreach_business ON outreach_messages(business_key);
CREATE INDEX IF NOT EXISTS outreach_recipient ON outreach_messages(recipient);
CREATE TABLE IF NOT EXISTS outreach_versions (
  message_id TEXT NOT NULL, revision TEXT NOT NULL, packet TEXT NOT NULL, created_at TEXT NOT NULL,
  PRIMARY KEY(message_id, revision)
);
CREATE TABLE IF NOT EXISTS outreach_blocks (
  recipient TEXT PRIMARY KEY, reason TEXT NOT NULL, evidence_id TEXT NOT NULL, recorded_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS outreach_events (
  event_id TEXT PRIMARY KEY, message_id TEXT NOT NULL, revision TEXT NOT NULL,
  kind TEXT NOT NULL, evidence TEXT NOT NULL, recorded_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS outreach_relay_state (
  id INTEGER PRIMARY KEY CHECK(id=1), checked_at TEXT NOT NULL, can_send INTEGER NOT NULL CHECK(can_send IN(0,1))
);

CREATE TABLE IF NOT EXISTS board_resolutions (
  item_id TEXT NOT NULL,
  revision TEXT NOT NULL,
  handled_at TEXT NOT NULL,
  reopened_at TEXT,
  PRIMARY KEY (item_id, revision)
);
-- Additive, dashboard D1 only. Source records, decisions and delivery restrictions survive.
CREATE TABLE IF NOT EXISTS work_items (
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  source_id TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  document TEXT NOT NULL,
  priority INTEGER NOT NULL DEFAULT 1000,
  mutation_id TEXT,
  snapshot_revision TEXT,
  source_revision TEXT,
  native_state TEXT NOT NULL DEFAULT 'unknown',
  checked_at TEXT,
  updated_at TEXT NOT NULL,
  UNIQUE(source, source_id)
);
CREATE TABLE IF NOT EXISTS work_snapshots (
  item_id TEXT NOT NULL REFERENCES work_items(id),
  revision TEXT NOT NULL,
  payload TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY(item_id, revision)
);
CREATE TABLE IF NOT EXISTS work_decisions (
  id TEXT PRIMARY KEY,
  item_id TEXT NOT NULL REFERENCES work_items(id),
  revision TEXT NOT NULL,
  action TEXT NOT NULL CHECK(action IN ('approve','changes','decline')),
  note TEXT NOT NULL,
  actor TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS work_decision_revision ON work_decisions(item_id, revision, created_at);
CREATE TABLE IF NOT EXISTS work_contributions (
  item_id TEXT NOT NULL REFERENCES work_items(id),
  department TEXT NOT NULL CHECK(department IN ('marketing','sales','product')),
  version INTEGER NOT NULL,
  document TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY(item_id, department)
);
CREATE TABLE IF NOT EXISTS source_health (
  source TEXT PRIMARY KEY,
  version INTEGER NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('current','unavailable','incomplete')),
  checked_at TEXT NOT NULL,
  last_success_at TEXT,
  evidence_url TEXT NOT NULL,
  detail TEXT NOT NULL,
  max_age_minutes INTEGER NOT NULL,
  requires_mac INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS coordination_runs (
  id TEXT PRIMARY KEY,
  cadence TEXT NOT NULL CHECK(cadence IN ('hourly','daily','weekly','lesson')),
  period TEXT NOT NULL,
  document TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(cadence, period)
);

CREATE TABLE IF NOT EXISTS outreach_feedback (
  message_id TEXT NOT NULL REFERENCES outreach_messages(id),
  revision TEXT NOT NULL,
  action TEXT NOT NULL CHECK(action IN ('changes','decline')),
  note TEXT NOT NULL,
  recorded_at TEXT NOT NULL,
  PRIMARY KEY(message_id, revision)
);
CREATE TRIGGER IF NOT EXISTS work_dependencies_update BEFORE UPDATE OF document ON work_items
BEGIN
  SELECT RAISE(ABORT,'Unknown dependency') WHERE EXISTS (
    SELECT 1 FROM json_each(NEW.document,'$.dependencies') d WHERE NOT EXISTS(SELECT 1 FROM work_items WHERE id=d.value));
  SELECT RAISE(ABORT,'Dependency cycle') WHERE EXISTS (
    WITH RECURSIVE descendants(id) AS (
      SELECT value FROM json_each(NEW.document,'$.dependencies')
      UNION SELECT j.value FROM descendants d JOIN work_items w ON w.id=d.id JOIN json_each(w.document,'$.dependencies') j
    ) SELECT 1 FROM descendants WHERE id=NEW.id);
END;

CREATE TABLE IF NOT EXISTS source_cache (
  source TEXT PRIMARY KEY,
  payload TEXT NOT NULL,
  checked_at TEXT NOT NULL
);

-- Additive dashboard-only execution receipts. Never change approvals or native sends.
CREATE TABLE IF NOT EXISTS work_handoffs (
  decision_id TEXT PRIMARY KEY REFERENCES work_decisions(id),
  item_id TEXT NOT NULL REFERENCES work_items(id),
  revision TEXT NOT NULL,
  action TEXT NOT NULL,
  note TEXT NOT NULL,
  department TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','claimed','blocked','completed','superseded')),
  version INTEGER NOT NULL DEFAULT 1,
  claimed_by TEXT,
  lease_until TEXT,
  due_at TEXT NOT NULL,
  next_check_at TEXT,
  result TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS work_handoffs_pending ON work_handoffs(status,due_at);
CREATE TRIGGER IF NOT EXISTS decision_handoff AFTER INSERT ON work_decisions
BEGIN
  UPDATE work_handoffs SET status='superseded', version=version+1, updated_at=NEW.created_at
    WHERE item_id=NEW.item_id AND status IN ('pending','claimed','blocked');
  INSERT INTO work_handoffs(decision_id,item_id,revision,action,note,department,due_at,created_at,updated_at)
    SELECT NEW.id,NEW.item_id,NEW.revision,NEW.action,NEW.note,json_extract(document,'$.department'),
      strftime('%Y-%m-%dT%H:%M:%fZ',NEW.created_at,'+2 hours'),NEW.created_at,NEW.created_at
    FROM work_items WHERE id=NEW.item_id AND NEW.action IN ('approve','changes');
END;
-- Recover the latest unresolved decisions once, including owner comments saved before this release.
INSERT OR IGNORE INTO work_handoffs(decision_id,item_id,revision,action,note,department,due_at,created_at,updated_at)
  SELECT d.id,d.item_id,d.revision,d.action,d.note,json_extract(w.document,'$.department'),
    strftime('%Y-%m-%dT%H:%M:%fZ',d.created_at,'+2 hours'),d.created_at,d.created_at
  FROM work_decisions d JOIN work_items w ON w.id=d.item_id AND w.snapshot_revision=d.revision
  WHERE d.action IN ('approve','changes') AND w.native_state NOT IN ('sent','published','closed','scheduled')
    AND NOT EXISTS(SELECT 1 FROM work_decisions later WHERE later.item_id=d.item_id
      AND (later.created_at>d.created_at OR (later.created_at=d.created_at AND later.id>d.id)));

CREATE TABLE IF NOT EXISTS workflow_policies (
  id TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  max_age_minutes INTEGER NOT NULL,
  created_at TEXT NOT NULL
);
INSERT OR IGNORE INTO workflow_policies VALUES
  ('preparation','Content and approval preparation',90,strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ('reconciliation','Source reconciliation',45,strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ('coordination','Daily department coordination',1560,strftime('%Y-%m-%dT%H:%M:%fZ','now'));
CREATE TABLE IF NOT EXISTS workflow_runs (
  id TEXT PRIMARY KEY,
  workflow TEXT NOT NULL REFERENCES workflow_policies(id),
  period TEXT NOT NULL,
  actor TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'running' CHECK(status IN ('running','advanced','checked','blocked','failed')),
  started_at TEXT NOT NULL,
  finished_at TEXT,
  lease_until TEXT NOT NULL,
  baseline TEXT NOT NULL,
  result TEXT,
  UNIQUE(workflow,period)
);
CREATE INDEX IF NOT EXISTS workflow_runs_recent ON workflow_runs(workflow,started_at DESC);
CREATE TABLE IF NOT EXISTS workflow_alerts (
  id TEXT PRIMARY KEY,
  detail TEXT NOT NULL,
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  resolved_at TEXT
);
CREATE TABLE IF NOT EXISTS analytics_reports (
  id TEXT PRIMARY KEY,
  checked_at TEXT NOT NULL,
  payload TEXT NOT NULL
);
-- Attribute successful writes to their own active executor run, never a concurrent workflow.
CREATE TABLE IF NOT EXISTS workflow_run_writes (
  run_id TEXT NOT NULL REFERENCES workflow_runs(id),
  kind TEXT NOT NULL CHECK(kind IN ('item','source','coordination')),
  reference TEXT NOT NULL,
  version INTEGER NOT NULL,
  result TEXT NOT NULL,
  recorded_at TEXT NOT NULL,
  PRIMARY KEY(run_id,kind,reference,version)
);

-- Dashboard only. Execution evidence is separate from editable preparation notes.
CREATE TABLE IF NOT EXISTS work_receipts (
  event_id TEXT PRIMARY KEY,
  item_id TEXT NOT NULL REFERENCES work_items(id),
  candidate TEXT NOT NULL,
  stage TEXT NOT NULL CHECK(stage IN ('dev_deployed','dev_verified','qa_deployed','qa_verified','production_deployed','production_verified','published','sent')),
  evidence_url TEXT NOT NULL,
  summary TEXT NOT NULL,
  occurred_at TEXT NOT NULL,
  recorded_at TEXT NOT NULL,
  UNIQUE(item_id,stage)
);
CREATE TABLE IF NOT EXISTS board_revision (id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL);
INSERT OR IGNORE INTO board_revision VALUES(1,0);
CREATE TRIGGER IF NOT EXISTS board_changed_work_items_insert AFTER INSERT ON work_items
BEGIN UPDATE board_revision SET revision=revision+1 WHERE id=1; END;
CREATE TRIGGER IF NOT EXISTS board_changed_work_items_update AFTER UPDATE ON work_items
BEGIN UPDATE board_revision SET revision=revision+1 WHERE id=1; END;
CREATE TRIGGER IF NOT EXISTS board_changed_work_items_delete AFTER DELETE ON work_items
BEGIN UPDATE board_revision SET revision=revision+1 WHERE id=1; END;
CREATE TRIGGER IF NOT EXISTS board_changed_work_decisions_insert AFTER INSERT ON work_decisions
BEGIN UPDATE board_revision SET revision=revision+1 WHERE id=1; END;
CREATE TRIGGER IF NOT EXISTS board_changed_work_decisions_update AFTER UPDATE ON work_decisions
BEGIN UPDATE board_revision SET revision=revision+1 WHERE id=1; END;
CREATE TRIGGER IF NOT EXISTS board_changed_work_decisions_delete AFTER DELETE ON work_decisions
BEGIN UPDATE board_revision SET revision=revision+1 WHERE id=1; END;
CREATE TRIGGER IF NOT EXISTS board_changed_work_contributions_insert AFTER INSERT ON work_contributions
BEGIN UPDATE board_revision SET revision=revision+1 WHERE id=1; END;
CREATE TRIGGER IF NOT EXISTS board_changed_work_contributions_update AFTER UPDATE ON work_contributions
BEGIN UPDATE board_revision SET revision=revision+1 WHERE id=1; END;
CREATE TRIGGER IF NOT EXISTS board_changed_work_contributions_delete AFTER DELETE ON work_contributions
BEGIN UPDATE board_revision SET revision=revision+1 WHERE id=1; END;
CREATE TRIGGER IF NOT EXISTS board_changed_source_health_insert AFTER INSERT ON source_health
BEGIN UPDATE board_revision SET revision=revision+1 WHERE id=1; END;
CREATE TRIGGER IF NOT EXISTS board_changed_source_health_update AFTER UPDATE ON source_health
BEGIN UPDATE board_revision SET revision=revision+1 WHERE id=1; END;
CREATE TRIGGER IF NOT EXISTS board_changed_source_health_delete AFTER DELETE ON source_health
BEGIN UPDATE board_revision SET revision=revision+1 WHERE id=1; END;
CREATE TRIGGER IF NOT EXISTS board_changed_work_handoffs_insert AFTER INSERT ON work_handoffs
BEGIN UPDATE board_revision SET revision=revision+1 WHERE id=1; END;
CREATE TRIGGER IF NOT EXISTS board_changed_work_handoffs_update AFTER UPDATE ON work_handoffs
BEGIN UPDATE board_revision SET revision=revision+1 WHERE id=1; END;
CREATE TRIGGER IF NOT EXISTS board_changed_work_handoffs_delete AFTER DELETE ON work_handoffs
BEGIN UPDATE board_revision SET revision=revision+1 WHERE id=1; END;
CREATE TRIGGER IF NOT EXISTS board_changed_workflow_runs_insert AFTER INSERT ON workflow_runs
BEGIN UPDATE board_revision SET revision=revision+1 WHERE id=1; END;
CREATE TRIGGER IF NOT EXISTS board_changed_workflow_runs_update AFTER UPDATE ON workflow_runs
BEGIN UPDATE board_revision SET revision=revision+1 WHERE id=1; END;
CREATE TRIGGER IF NOT EXISTS board_changed_workflow_runs_delete AFTER DELETE ON workflow_runs
BEGIN UPDATE board_revision SET revision=revision+1 WHERE id=1; END;
CREATE TRIGGER IF NOT EXISTS board_changed_workflow_alerts_insert AFTER INSERT ON workflow_alerts
BEGIN UPDATE board_revision SET revision=revision+1 WHERE id=1; END;
CREATE TRIGGER IF NOT EXISTS board_changed_workflow_alerts_update AFTER UPDATE ON workflow_alerts
BEGIN UPDATE board_revision SET revision=revision+1 WHERE id=1; END;
CREATE TRIGGER IF NOT EXISTS board_changed_workflow_alerts_delete AFTER DELETE ON workflow_alerts
BEGIN UPDATE board_revision SET revision=revision+1 WHERE id=1; END;
CREATE TRIGGER IF NOT EXISTS board_changed_workflow_run_writes_insert AFTER INSERT ON workflow_run_writes
BEGIN UPDATE board_revision SET revision=revision+1 WHERE id=1; END;
CREATE TRIGGER IF NOT EXISTS board_changed_workflow_run_writes_update AFTER UPDATE ON workflow_run_writes
BEGIN UPDATE board_revision SET revision=revision+1 WHERE id=1; END;
CREATE TRIGGER IF NOT EXISTS board_changed_workflow_run_writes_delete AFTER DELETE ON workflow_run_writes
BEGIN UPDATE board_revision SET revision=revision+1 WHERE id=1; END;
CREATE TRIGGER IF NOT EXISTS board_changed_coordination_runs_insert AFTER INSERT ON coordination_runs
BEGIN UPDATE board_revision SET revision=revision+1 WHERE id=1; END;
CREATE TRIGGER IF NOT EXISTS board_changed_coordination_runs_update AFTER UPDATE ON coordination_runs
BEGIN UPDATE board_revision SET revision=revision+1 WHERE id=1; END;
CREATE TRIGGER IF NOT EXISTS board_changed_coordination_runs_delete AFTER DELETE ON coordination_runs
BEGIN UPDATE board_revision SET revision=revision+1 WHERE id=1; END;
CREATE TRIGGER IF NOT EXISTS board_changed_campaign_items_insert AFTER INSERT ON campaign_items
BEGIN UPDATE board_revision SET revision=revision+1 WHERE id=1; END;
CREATE TRIGGER IF NOT EXISTS board_changed_campaign_items_update AFTER UPDATE ON campaign_items
BEGIN UPDATE board_revision SET revision=revision+1 WHERE id=1; END;
CREATE TRIGGER IF NOT EXISTS board_changed_campaign_items_delete AFTER DELETE ON campaign_items
BEGIN UPDATE board_revision SET revision=revision+1 WHERE id=1; END;
CREATE TRIGGER IF NOT EXISTS board_changed_gmail_threads_insert AFTER INSERT ON gmail_threads
BEGIN UPDATE board_revision SET revision=revision+1 WHERE id=1; END;
CREATE TRIGGER IF NOT EXISTS board_changed_gmail_threads_update AFTER UPDATE ON gmail_threads
BEGIN UPDATE board_revision SET revision=revision+1 WHERE id=1; END;
CREATE TRIGGER IF NOT EXISTS board_changed_gmail_threads_delete AFTER DELETE ON gmail_threads
BEGIN UPDATE board_revision SET revision=revision+1 WHERE id=1; END;
CREATE TRIGGER IF NOT EXISTS board_changed_gmail_sync_state_insert AFTER INSERT ON gmail_sync_state
BEGIN UPDATE board_revision SET revision=revision+1 WHERE id=1; END;
CREATE TRIGGER IF NOT EXISTS board_changed_gmail_sync_state_update AFTER UPDATE ON gmail_sync_state
BEGIN UPDATE board_revision SET revision=revision+1 WHERE id=1; END;
CREATE TRIGGER IF NOT EXISTS board_changed_gmail_sync_state_delete AFTER DELETE ON gmail_sync_state
BEGIN UPDATE board_revision SET revision=revision+1 WHERE id=1; END;
CREATE TRIGGER IF NOT EXISTS board_changed_outreach_messages_insert AFTER INSERT ON outreach_messages
BEGIN UPDATE board_revision SET revision=revision+1 WHERE id=1; END;
CREATE TRIGGER IF NOT EXISTS board_changed_outreach_messages_update AFTER UPDATE ON outreach_messages
BEGIN UPDATE board_revision SET revision=revision+1 WHERE id=1; END;
CREATE TRIGGER IF NOT EXISTS board_changed_outreach_messages_delete AFTER DELETE ON outreach_messages
BEGIN UPDATE board_revision SET revision=revision+1 WHERE id=1; END;
CREATE TRIGGER IF NOT EXISTS board_changed_outreach_feedback_insert AFTER INSERT ON outreach_feedback
BEGIN UPDATE board_revision SET revision=revision+1 WHERE id=1; END;
CREATE TRIGGER IF NOT EXISTS board_changed_outreach_feedback_update AFTER UPDATE ON outreach_feedback
BEGIN UPDATE board_revision SET revision=revision+1 WHERE id=1; END;
CREATE TRIGGER IF NOT EXISTS board_changed_outreach_feedback_delete AFTER DELETE ON outreach_feedback
BEGIN UPDATE board_revision SET revision=revision+1 WHERE id=1; END;
CREATE TRIGGER IF NOT EXISTS board_changed_outreach_events_insert AFTER INSERT ON outreach_events
BEGIN UPDATE board_revision SET revision=revision+1 WHERE id=1; END;
CREATE TRIGGER IF NOT EXISTS board_changed_outreach_events_update AFTER UPDATE ON outreach_events
BEGIN UPDATE board_revision SET revision=revision+1 WHERE id=1; END;
CREATE TRIGGER IF NOT EXISTS board_changed_outreach_events_delete AFTER DELETE ON outreach_events
BEGIN UPDATE board_revision SET revision=revision+1 WHERE id=1; END;
CREATE TRIGGER IF NOT EXISTS board_changed_board_resolutions_insert AFTER INSERT ON board_resolutions
BEGIN UPDATE board_revision SET revision=revision+1 WHERE id=1; END;
CREATE TRIGGER IF NOT EXISTS board_changed_board_resolutions_update AFTER UPDATE ON board_resolutions
BEGIN UPDATE board_revision SET revision=revision+1 WHERE id=1; END;
CREATE TRIGGER IF NOT EXISTS board_changed_board_resolutions_delete AFTER DELETE ON board_resolutions
BEGIN UPDATE board_revision SET revision=revision+1 WHERE id=1; END;
CREATE TRIGGER IF NOT EXISTS board_changed_source_cache_insert AFTER INSERT ON source_cache
BEGIN UPDATE board_revision SET revision=revision+1 WHERE id=1; END;
CREATE TRIGGER IF NOT EXISTS board_changed_source_cache_update AFTER UPDATE ON source_cache
BEGIN UPDATE board_revision SET revision=revision+1 WHERE id=1; END;
CREATE TRIGGER IF NOT EXISTS board_changed_source_cache_delete AFTER DELETE ON source_cache
BEGIN UPDATE board_revision SET revision=revision+1 WHERE id=1; END;
CREATE TRIGGER IF NOT EXISTS board_changed_analytics_reports_insert AFTER INSERT ON analytics_reports
BEGIN UPDATE board_revision SET revision=revision+1 WHERE id=1; END;
CREATE TRIGGER IF NOT EXISTS board_changed_analytics_reports_update AFTER UPDATE ON analytics_reports
BEGIN UPDATE board_revision SET revision=revision+1 WHERE id=1; END;
CREATE TRIGGER IF NOT EXISTS board_changed_analytics_reports_delete AFTER DELETE ON analytics_reports
BEGIN UPDATE board_revision SET revision=revision+1 WHERE id=1; END;
CREATE TRIGGER IF NOT EXISTS board_changed_work_receipts_insert AFTER INSERT ON work_receipts
BEGIN UPDATE board_revision SET revision=revision+1 WHERE id=1; END;
CREATE TRIGGER IF NOT EXISTS board_changed_work_receipts_update AFTER UPDATE ON work_receipts
BEGIN UPDATE board_revision SET revision=revision+1 WHERE id=1; END;
CREATE TRIGGER IF NOT EXISTS board_changed_work_receipts_delete AFTER DELETE ON work_receipts
BEGIN UPDATE board_revision SET revision=revision+1 WHERE id=1; END;

CREATE TRIGGER IF NOT EXISTS receipts_no_update BEFORE UPDATE ON work_receipts
BEGIN SELECT RAISE(ABORT,'Execution receipts are immutable'); END;
CREATE TRIGGER IF NOT EXISTS receipts_no_delete BEFORE DELETE ON work_receipts
BEGIN SELECT RAISE(ABORT,'Execution receipts are immutable'); END;
CREATE TRIGGER IF NOT EXISTS board_changed_outreach_blocks_insert AFTER INSERT ON outreach_blocks
BEGIN UPDATE board_revision SET revision=revision+1 WHERE id=1; END;
CREATE TRIGGER IF NOT EXISTS board_changed_outreach_blocks_update AFTER UPDATE ON outreach_blocks
BEGIN UPDATE board_revision SET revision=revision+1 WHERE id=1; END;
CREATE TRIGGER IF NOT EXISTS board_changed_outreach_blocks_delete AFTER DELETE ON outreach_blocks
BEGIN UPDATE board_revision SET revision=revision+1 WHERE id=1; END;
CREATE TRIGGER IF NOT EXISTS board_changed_outreach_relay_state_insert AFTER INSERT ON outreach_relay_state
BEGIN UPDATE board_revision SET revision=revision+1 WHERE id=1; END;
CREATE TRIGGER IF NOT EXISTS board_changed_outreach_relay_state_update AFTER UPDATE ON outreach_relay_state
BEGIN UPDATE board_revision SET revision=revision+1 WHERE id=1; END;
CREATE TRIGGER IF NOT EXISTS board_changed_outreach_relay_state_delete AFTER DELETE ON outreach_relay_state
BEGIN UPDATE board_revision SET revision=revision+1 WHERE id=1; END;

CREATE TABLE IF NOT EXISTS stripe_checks (
  id TEXT PRIMARY KEY,
  checked_at TEXT NOT NULL,
  payload TEXT NOT NULL
);
CREATE TRIGGER IF NOT EXISTS board_changed_stripe_checks_insert AFTER INSERT ON stripe_checks
BEGIN UPDATE board_revision SET revision=revision+1 WHERE id=1; END;
-- Owner-only operational notices. No contact list, arbitrary-recipient API or send authorization.
CREATE TABLE IF NOT EXISTS owner_notifications (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK(kind IN ('brief','failure','recovery')),
  environment TEXT NOT NULL CHECK(environment IN ('dev','qa','prod','unconfigured')),
  subject TEXT NOT NULL CHECK(length(subject)<=160),
  body TEXT NOT NULL CHECK(length(body)<=4000),
  created_at TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','sending','accepted','delivered','failed','uncertain')),
  attempts INTEGER NOT NULL DEFAULT 0,
  first_attempt_at TEXT,
  next_attempt_at TEXT NOT NULL,
  lease_until TEXT,
  token TEXT,
  provider_id TEXT,
  accepted_at TEXT,
  delivered_at TEXT,
  poll_attempts INTEGER NOT NULL DEFAULT 0,
  delivery_poll_attempts INTEGER NOT NULL DEFAULT 0,
  next_poll_at TEXT,
  last_reason TEXT,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS owner_notifications_due ON owner_notifications(state,next_attempt_at);
CREATE TRIGGER IF NOT EXISTS owner_notification_content_immutable
BEFORE UPDATE OF id,kind,environment,subject,body,created_at ON owner_notifications
WHEN NEW.id<>OLD.id OR NEW.kind<>OLD.kind OR NEW.environment<>OLD.environment OR NEW.subject<>OLD.subject OR NEW.body<>OLD.body OR NEW.created_at<>OLD.created_at
BEGIN SELECT RAISE(ABORT,'Owner notification content is immutable'); END;
-- Append-only acknowledgment after inspecting an expired run's native side effects.
-- Original attempts, results and writes remain untouched. Dashboard D1 only.
CREATE TABLE IF NOT EXISTS workflow_recoveries (
  run_id TEXT PRIMARY KEY REFERENCES workflow_runs(id),
  actor TEXT NOT NULL,
  expected_actor TEXT NOT NULL,
  expected_started_at TEXT NOT NULL,
  expected_lease_until TEXT NOT NULL,
  resolution TEXT NOT NULL CHECK(resolution IN ('no_external_action','verified_side_effects')),
  summary TEXT NOT NULL,
  evidence TEXT NOT NULL,
  recorded_at TEXT NOT NULL
);
CREATE TRIGGER IF NOT EXISTS workflow_recoveries_no_update BEFORE UPDATE ON workflow_recoveries
BEGIN SELECT RAISE(ABORT, 'Workflow recovery evidence is immutable'); END;
CREATE TRIGGER IF NOT EXISTS workflow_recoveries_no_delete BEFORE DELETE ON workflow_recoveries
BEGIN SELECT RAISE(ABORT, 'Workflow recovery evidence is immutable'); END;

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

-- Overall operating cycles and production decisions are independent of draft approvals and stage receipts.
CREATE TABLE IF NOT EXISTS operating_state(id INTEGER PRIMARY KEY CHECK(id=1),decision_version INTEGER NOT NULL DEFAULT 0);
INSERT OR IGNORE INTO operating_state(id) VALUES(1);
CREATE TABLE IF NOT EXISTS production_review_versions(
 item_id TEXT NOT NULL REFERENCES work_items(id),version INTEGER NOT NULL,packet TEXT NOT NULL CHECK(json_valid(packet)),digest TEXT NOT NULL,
 prepared_by TEXT NOT NULL,prepared_at TEXT NOT NULL,PRIMARY KEY(item_id,version)
);
CREATE TABLE IF NOT EXISTS production_reviews(
 item_id TEXT PRIMARY KEY REFERENCES work_items(id),version INTEGER NOT NULL,status TEXT NOT NULL CHECK(status IN ('pending','approved','changes_requested','declined')),
 decision_id TEXT,updated_at TEXT NOT NULL,FOREIGN KEY(item_id,version) REFERENCES production_review_versions(item_id,version)
);
CREATE TABLE IF NOT EXISTS production_review_decisions(
 id TEXT PRIMARY KEY,item_id TEXT NOT NULL,version INTEGER NOT NULL,action TEXT NOT NULL CHECK(action IN ('approve','changes','decline')),note TEXT NOT NULL,
 actor TEXT NOT NULL,created_at TEXT NOT NULL,UNIQUE(item_id,version),FOREIGN KEY(item_id,version) REFERENCES production_review_versions(item_id,version)
);
CREATE TABLE IF NOT EXISTS operating_cycles(
 id TEXT PRIMARY KEY,version INTEGER NOT NULL DEFAULT 1,state TEXT NOT NULL CHECK(state IN ('running','awaiting_delivery','completed','finished_with_blocks')),
 assignment TEXT NOT NULL CHECK(json_valid(assignment)),required_stages TEXT NOT NULL CHECK(json_valid(required_stages)),trigger TEXT NOT NULL,scheduled_slot TEXT NOT NULL,origin TEXT NOT NULL CHECK(origin IN ('manual','scheduled')),
 checkpoint TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(checkpoint)),report_revision INTEGER NOT NULL DEFAULT 0,
 created_by TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,UNIQUE(origin,scheduled_slot)
);
CREATE TABLE IF NOT EXISTS operating_stage_bindings(
 cycle_id TEXT NOT NULL REFERENCES operating_cycles(id),workflow TEXT NOT NULL,run_id TEXT NOT NULL UNIQUE REFERENCES workflow_runs(id),
 expected_cycle_version INTEGER NOT NULL,expected_period TEXT NOT NULL,supersedes_run_id TEXT REFERENCES workflow_runs(id),bound_by TEXT NOT NULL,bound_at TEXT NOT NULL,PRIMARY KEY(cycle_id,workflow,run_id)
);
CREATE TRIGGER IF NOT EXISTS operating_stage_guard BEFORE INSERT ON operating_stage_bindings BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM operating_cycles c JOIN workflow_runs r ON r.id=NEW.run_id WHERE c.id=NEW.cycle_id AND c.state='running' AND c.version=NEW.expected_cycle_version AND c.created_by=NEW.bound_by AND r.actor=NEW.bound_by AND r.workflow=NEW.workflow AND (r.period=NEW.expected_period OR r.period=NEW.expected_period||':retry:'||NEW.supersedes_run_id) AND json_extract(r.baseline,'$.operatingCycleId')=c.id AND json_extract(r.baseline,'$.retryOf') IS NEW.supersedes_run_id AND EXISTS(SELECT 1 FROM json_each(c.required_stages) j WHERE json_extract(j.value,'$.workflow')=NEW.workflow AND json_extract(j.value,'$.period')=NEW.expected_period)) THEN RAISE(ABORT,'Stage does not belong to this operating assignment') END;
 SELECT CASE WHEN (NEW.supersedes_run_id IS NULL AND EXISTS(SELECT 1 FROM operating_stage_bindings WHERE cycle_id=NEW.cycle_id AND workflow=NEW.workflow)) OR (NEW.supersedes_run_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM operating_stage_bindings b JOIN workflow_runs r ON r.id=b.run_id JOIN workflow_recoveries a ON a.run_id=r.id WHERE b.cycle_id=NEW.cycle_id AND b.workflow=NEW.workflow AND b.run_id=NEW.supersedes_run_id AND b.rowid=(SELECT MAX(rowid) FROM operating_stage_bindings WHERE cycle_id=NEW.cycle_id AND workflow=NEW.workflow) AND r.status='running' AND r.lease_until<=NEW.bound_at AND r.actor=NEW.bound_by AND a.resolution IN ('no_external_action','verified_side_effects'))) THEN RAISE(ABORT,'Stage retry requires exact inspected recovery') END;
END;
CREATE TRIGGER IF NOT EXISTS operating_stage_current AFTER INSERT ON operating_stage_bindings BEGIN UPDATE operating_cycles SET version=version+1,updated_at=NEW.bound_at WHERE id=NEW.cycle_id; END;
CREATE TRIGGER IF NOT EXISTS operating_stage_no_update BEFORE UPDATE ON operating_stage_bindings BEGIN SELECT RAISE(ABORT,'Operating evidence is immutable'); END;
CREATE TRIGGER IF NOT EXISTS operating_stage_no_delete BEFORE DELETE ON operating_stage_bindings BEGIN SELECT RAISE(ABORT,'Operating evidence is immutable'); END;
CREATE TABLE IF NOT EXISTS operating_reports(
 cycle_id TEXT NOT NULL REFERENCES operating_cycles(id),revision INTEGER NOT NULL,expected_cycle_version INTEGER NOT NULL,markdown TEXT NOT NULL,digest TEXT NOT NULL,
 decision_version INTEGER NOT NULL,decision_snapshot TEXT NOT NULL CHECK(json_valid(decision_snapshot)),source_evidence TEXT NOT NULL CHECK(json_valid(source_evidence)),
 required_outcomes TEXT NOT NULL CHECK(json_valid(required_outcomes)),has_blocks INTEGER NOT NULL CHECK(has_blocks IN (0,1)),prepared_by TEXT NOT NULL,prepared_at TEXT NOT NULL,
 PRIMARY KEY(cycle_id,revision)
);
CREATE TABLE IF NOT EXISTS operating_delivery_observations(
 cycle_id TEXT NOT NULL,report_revision INTEGER NOT NULL,digest TEXT NOT NULL,decision_version INTEGER NOT NULL,destination_thread_id TEXT NOT NULL,message_id TEXT NOT NULL,
 observed_text TEXT NOT NULL,observed_at TEXT NOT NULL,observation_source TEXT NOT NULL CHECK(observation_source IN ('persisted_transcript','app_read_thread')),
 observation_metadata TEXT NOT NULL CHECK(json_valid(observation_metadata)),recorded_by TEXT NOT NULL,recorded_at TEXT NOT NULL,
 PRIMARY KEY(cycle_id,report_revision),UNIQUE(destination_thread_id,message_id),FOREIGN KEY(cycle_id,report_revision) REFERENCES operating_reports(cycle_id,revision)
);
CREATE TRIGGER IF NOT EXISTS production_version_guard BEFORE INSERT ON production_review_versions BEGIN
 SELECT CASE WHEN NEW.version != COALESCE((SELECT version+1 FROM production_reviews WHERE item_id=NEW.item_id),1) THEN RAISE(ABORT,'Production review changed') END;
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM work_receipts WHERE item_id=NEW.item_id AND stage='qa_verified' AND event_id=json_extract(NEW.packet,'$.qaReceiptEventId') AND candidate=json_extract(NEW.packet,'$.qaCandidate')) THEN RAISE(ABORT,'QA evidence changed') END;
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM work_items WHERE id=NEW.item_id AND snapshot_revision=json_extract(NEW.packet,'$.sourceSnapshotRevision')) THEN RAISE(ABORT,'Source snapshot changed') END;
 SELECT CASE WHEN EXISTS(SELECT 1 FROM work_receipts WHERE item_id=NEW.item_id AND stage IN ('production_deployed','production_verified')) THEN RAISE(ABORT,'Production already recorded') END;
END;
CREATE TRIGGER IF NOT EXISTS production_version_current AFTER INSERT ON production_review_versions BEGIN
 INSERT INTO production_reviews(item_id,version,status,updated_at) VALUES(NEW.item_id,NEW.version,'pending',NEW.prepared_at)
 ON CONFLICT(item_id) DO UPDATE SET version=NEW.version,status='pending',decision_id=NULL,updated_at=NEW.prepared_at;
 UPDATE operating_state SET decision_version=decision_version+1 WHERE id=1;
END;
CREATE TRIGGER IF NOT EXISTS production_decision_guard BEFORE INSERT ON production_review_decisions BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM production_reviews r JOIN production_review_versions v ON v.item_id=r.item_id AND v.version=r.version JOIN work_items w ON w.id=r.item_id WHERE r.item_id=NEW.item_id AND r.version=NEW.version AND r.status='pending' AND w.snapshot_revision=json_extract(v.packet,'$.sourceSnapshotRevision')) THEN RAISE(ABORT,'Production review changed') END;
END;
CREATE TRIGGER IF NOT EXISTS production_decision_current AFTER INSERT ON production_review_decisions BEGIN
 UPDATE production_reviews SET status=CASE NEW.action WHEN 'approve' THEN 'approved' WHEN 'changes' THEN 'changes_requested' ELSE 'declined' END,decision_id=NEW.id,updated_at=NEW.created_at WHERE item_id=NEW.item_id AND version=NEW.version;
 UPDATE operating_state SET decision_version=decision_version+1 WHERE id=1;
END;
CREATE TRIGGER IF NOT EXISTS operating_report_guard BEFORE INSERT ON operating_reports BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM operating_cycles WHERE id=NEW.cycle_id AND version=NEW.expected_cycle_version AND report_revision+1=NEW.revision AND state IN ('running','awaiting_delivery')) THEN RAISE(ABORT,'Operating cycle changed') END;
 SELECT CASE WHEN NEW.decision_version != (SELECT decision_version FROM operating_state WHERE id=1) THEN RAISE(ABORT,'Production decisions changed') END;
 SELECT CASE WHEN EXISTS(SELECT 1 FROM operating_cycles c,json_each(c.required_stages) j WHERE c.id=NEW.cycle_id AND NOT EXISTS(SELECT 1 FROM operating_stage_bindings b JOIN workflow_runs r ON r.id=b.run_id JOIN json_each(NEW.required_outcomes) o ON json_extract(o.value,'$.runId')=r.id AND json_extract(o.value,'$.outcome')=r.status WHERE b.cycle_id=c.id AND b.workflow=json_extract(j.value,'$.workflow') AND b.rowid=(SELECT MAX(rowid) FROM operating_stage_bindings WHERE cycle_id=c.id AND workflow=b.workflow) AND r.status IN ('advanced','checked','blocked','failed') AND r.finished_at IS NOT NULL AND (NEW.has_blocks=1 OR r.status IN ('advanced','checked')))) THEN RAISE(ABORT,'Required operating stages are incomplete') END;
END;
CREATE TRIGGER IF NOT EXISTS operating_report_current AFTER INSERT ON operating_reports BEGIN
 UPDATE operating_cycles SET state='awaiting_delivery',report_revision=NEW.revision,version=version+1,updated_at=NEW.prepared_at WHERE id=NEW.cycle_id;
END;
CREATE TRIGGER IF NOT EXISTS operating_delivery_guard BEFORE INSERT ON operating_delivery_observations BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM operating_cycles c JOIN operating_reports r ON r.cycle_id=c.id AND r.revision=c.report_revision WHERE c.id=NEW.cycle_id AND c.state='awaiting_delivery' AND c.report_revision=NEW.report_revision AND r.digest=NEW.digest AND r.markdown=NEW.observed_text AND r.decision_version=NEW.decision_version) THEN RAISE(ABORT,'Report changed before observation') END;
 SELECT CASE WHEN NEW.decision_version != (SELECT decision_version FROM operating_state WHERE id=1) THEN RAISE(ABORT,'Production decisions changed before observation') END;
END;
CREATE TRIGGER IF NOT EXISTS operating_delivery_complete AFTER INSERT ON operating_delivery_observations BEGIN
 UPDATE operating_cycles SET state=CASE (SELECT has_blocks FROM operating_reports WHERE cycle_id=NEW.cycle_id AND revision=NEW.report_revision) WHEN 1 THEN 'finished_with_blocks' ELSE 'completed' END,version=version+1,updated_at=NEW.recorded_at WHERE id=NEW.cycle_id;
END;
CREATE TRIGGER IF NOT EXISTS operating_decisions_receipt AFTER INSERT ON work_receipts WHEN NEW.stage IN ('qa_verified','production_deployed','production_verified') BEGIN UPDATE operating_state SET decision_version=decision_version+1 WHERE id=1; END;
CREATE TRIGGER IF NOT EXISTS operating_decisions_snapshot AFTER UPDATE OF snapshot_revision ON work_items WHEN NEW.snapshot_revision IS NOT OLD.snapshot_revision AND EXISTS(SELECT 1 FROM work_receipts WHERE item_id=NEW.id AND stage='qa_verified') BEGIN UPDATE operating_state SET decision_version=decision_version+1 WHERE id=1; END;
CREATE TRIGGER IF NOT EXISTS production_review_versions_no_update BEFORE UPDATE ON production_review_versions BEGIN SELECT RAISE(ABORT,'Operating evidence is immutable'); END;
CREATE TRIGGER IF NOT EXISTS production_review_versions_no_delete BEFORE DELETE ON production_review_versions BEGIN SELECT RAISE(ABORT,'Operating evidence is immutable'); END;
CREATE TRIGGER IF NOT EXISTS production_review_decisions_no_update BEFORE UPDATE ON production_review_decisions BEGIN SELECT RAISE(ABORT,'Operating evidence is immutable'); END;
CREATE TRIGGER IF NOT EXISTS production_review_decisions_no_delete BEFORE DELETE ON production_review_decisions BEGIN SELECT RAISE(ABORT,'Operating evidence is immutable'); END;
CREATE TRIGGER IF NOT EXISTS operating_reports_no_update BEFORE UPDATE ON operating_reports BEGIN SELECT RAISE(ABORT,'Operating evidence is immutable'); END;
CREATE TRIGGER IF NOT EXISTS operating_reports_no_delete BEFORE DELETE ON operating_reports BEGIN SELECT RAISE(ABORT,'Operating evidence is immutable'); END;
CREATE TRIGGER IF NOT EXISTS operating_delivery_observations_no_update BEFORE UPDATE ON operating_delivery_observations BEGIN SELECT RAISE(ABORT,'Operating evidence is immutable'); END;
CREATE TRIGGER IF NOT EXISTS operating_delivery_observations_no_delete BEFORE DELETE ON operating_delivery_observations BEGIN SELECT RAISE(ABORT,'Operating evidence is immutable'); END;

CREATE TRIGGER IF NOT EXISTS production_versions_board_changed AFTER INSERT ON production_review_versions BEGIN UPDATE board_revision SET revision=revision+1 WHERE id=1; END;
CREATE TRIGGER IF NOT EXISTS production_decisions_board_changed AFTER INSERT ON production_review_decisions BEGIN UPDATE board_revision SET revision=revision+1 WHERE id=1; END;

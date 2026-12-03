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

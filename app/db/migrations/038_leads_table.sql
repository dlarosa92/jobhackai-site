-- Record the leads table that /api/lead-magnet creates at runtime.
--
-- lead-magnet.js runs this same CREATE TABLE IF NOT EXISTS on its first
-- request, so the table existed only in databases that had served one.
-- Production already has it with exactly this definition. Applied to dev and
-- QA on 2026-12-06 (14:27 UTC) so that all three schemas match. The statement
-- is idempotent and keeps the runtime text byte for byte, so the schema parity
-- check sees one definition everywhere. lead-magnet.js keeps its own ensure
-- step; this file is the record.

CREATE TABLE IF NOT EXISTS leads (
         id INTEGER PRIMARY KEY AUTOINCREMENT,
         email TEXT NOT NULL,
         asset TEXT NOT NULL,
         source TEXT,
         created_at TEXT NOT NULL DEFAULT (datetime('now'))
       );

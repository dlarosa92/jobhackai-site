-- JobHackAI D1 Database Schema
-- Resume Feedback with persistent per-user history
--
-- This schema is used for DEV, QA, and PROD environments.
-- Each environment has its own D1 database bound as `env.DB`.

-- ============================================================
-- USERS TABLE
-- Stores user records linked to Firebase auth
-- ============================================================
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  auth_id TEXT UNIQUE NOT NULL,          -- Firebase UID
  email TEXT,                            -- User email (from Firebase)
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now')),
  -- Plan & billing (migration 007)
  plan TEXT DEFAULT 'free',
  stripe_customer_id TEXT,
  stripe_subscription_id TEXT,
  subscription_status TEXT,
  trial_ends_at TEXT,
  current_period_end TEXT,
  cancel_at TEXT,                        -- Set when cancel_at_period_end is true
  scheduled_plan TEXT,                   -- Plan that will activate at scheduled_at
  scheduled_at TEXT,                     -- ISO 8601 datetime
  plan_updated_at TEXT,
  -- UI flags
  has_seen_welcome_modal INTEGER NOT NULL DEFAULT 0,
  has_seen_upgrade_popup INTEGER NOT NULL DEFAULT 0,
  -- Billing history (migration 014)
  has_ever_paid INTEGER NOT NULL DEFAULT 0,
  -- Activity tracking for retention policy (migration 015)
  last_login_at TEXT,
  last_activity_at TEXT,
  deletion_warning_sent_at TEXT,
  -- Voice mock interview entitlements (migration 020)
  -- Written only by Stripe webhooks / server code; clients have no write path.
  voice_sessions_remaining INTEGER NOT NULL DEFAULT 0,
  free_session_used INTEGER NOT NULL DEFAULT 0,
  pack_expires_at TEXT,
  voice_followup_email_sent_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_users_auth_id ON users(auth_id);

-- ============================================================
-- RESUME_SESSIONS TABLE
-- Each resume uploaded/analyzed by a user
-- ============================================================
CREATE TABLE IF NOT EXISTS resume_sessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  title TEXT,                            -- User-friendly label (e.g., "Senior Data Engineer Resume")
  role TEXT,                             -- Target role (jobTitle from request)
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now')),  -- Refreshed on ATS upserts so retention cleaner sees activity
  raw_text_location TEXT,                -- Pointer to KV key (e.g., "resume:${resumeId}") or null
  ats_score INTEGER,                     -- Overall ATS score (0-100) for quick history display
  ats_ready INTEGER NOT NULL DEFAULT 0,  -- Explicit ATS readiness flag (1 = ready, 0 = not ready)
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

-- Migration: Add ats_score column if table already exists
-- Run this on existing databases:
-- ALTER TABLE resume_sessions ADD COLUMN ats_score INTEGER;

CREATE INDEX IF NOT EXISTS idx_resume_sessions_user_id ON resume_sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_resume_sessions_created_at ON resume_sessions(created_at DESC);

-- ============================================================
-- FEEDBACK_SESSIONS TABLE
-- Each feedback run linked to a resume session
-- ============================================================
CREATE TABLE IF NOT EXISTS feedback_sessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  resume_session_id INTEGER NOT NULL,
  feedback_json TEXT NOT NULL,           -- Full structured feedback from OpenAI (JSON string)
  created_at TEXT DEFAULT (datetime('now')),
  FOREIGN KEY (resume_session_id) REFERENCES resume_sessions(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_feedback_sessions_resume_session_id ON feedback_sessions(resume_session_id);
CREATE INDEX IF NOT EXISTS idx_feedback_sessions_created_at ON feedback_sessions(created_at DESC);

-- ============================================================
-- USAGE_EVENTS TABLE
-- Logs usage for metering and analytics
-- ============================================================
CREATE TABLE IF NOT EXISTS usage_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  feature TEXT NOT NULL,                 -- e.g., 'resume_feedback', 'resume_rewrite'
  tokens_used INTEGER,                   -- Token count from OpenAI (nullable)
  meta_json TEXT,                        -- Additional metadata (JSON string, nullable)
  created_at TEXT DEFAULT (datetime('now')),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_usage_events_user_id ON usage_events(user_id);
CREATE INDEX IF NOT EXISTS idx_usage_events_feature ON usage_events(feature);
CREATE INDEX IF NOT EXISTS idx_usage_events_created_at ON usage_events(created_at DESC);

-- ============================================================
-- INTERVIEW_QUESTION_SETS TABLE
-- Stores generated question sets with selected questions for mock interviews
-- ============================================================
CREATE TABLE IF NOT EXISTS interview_question_sets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,                -- Foreign key to users.id
  role TEXT NOT NULL,                      -- Target role (e.g., "Software Engineer")
  seniority TEXT,                          -- Level (e.g., "Senior", "Mid", "Junior")
  types_json TEXT NOT NULL,                -- JSON array of selected types (e.g., ["behavioral","technical"])
  questions_json TEXT NOT NULL,            -- Full questions array [{id,q,hint,example}, ...]
  selected_ids_json TEXT NOT NULL,         -- JSON array of selected indices [0,1,2]
  jd TEXT,                                 -- Optional job description for context
  created_at TEXT DEFAULT (datetime('now')),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_interview_question_sets_user_id ON interview_question_sets(user_id);
CREATE INDEX IF NOT EXISTS idx_interview_question_sets_created_at ON interview_question_sets(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_interview_question_sets_role ON interview_question_sets(role);

-- ============================================================
-- MOCK_INTERVIEW_SESSIONS TABLE
-- Stores completed mock interview sessions with scoring results
-- ============================================================
CREATE TABLE IF NOT EXISTS mock_interview_sessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,                -- Foreign key to users.id
  role TEXT NOT NULL,                      -- Target role (e.g., "Data Engineer")
  seniority TEXT NOT NULL,                 -- Level (e.g., "Senior", "Mid", "Junior")
  interview_style TEXT NOT NULL,           -- Style: "mixed", "behavioral", "technical", "leadership"
  question_set_id INTEGER,                 -- FK to interview_question_sets.id (nullable if AI-generated)
  question_set_name TEXT,                  -- Display name ("AI-generated" if null/generated)
  
  -- Overall scoring
  overall_score INTEGER NOT NULL,          -- Total score 0-100
  
  -- Rubric breakdown (denormalized for fast queries)
  relevance_score INTEGER NOT NULL,        -- Out of 30
  structure_score INTEGER NOT NULL,        -- Out of 25
  clarity_score INTEGER NOT NULL,          -- Out of 20
  insight_score INTEGER NOT NULL,          -- Out of 15
  grammar_score INTEGER NOT NULL,          -- Out of 10
  
  -- S+A=O analysis (percentages)
  situation_pct REAL NOT NULL,             -- Situation percentage (target ~5%)
  action_pct REAL NOT NULL,                -- Action percentage (target ~10%)
  outcome_pct REAL NOT NULL,               -- Outcome percentage (target ~85%)
  
  -- Full session data (JSON)
  qa_pairs_json TEXT NOT NULL,             -- Array of {q, a} pairs (truncated answers)
  feedback_json TEXT NOT NULL,             -- Full AI feedback: rubric notes, strengths, improvements, per-question
  
  -- Metadata
  created_at TEXT DEFAULT (datetime('now')),
  
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  FOREIGN KEY (question_set_id) REFERENCES interview_question_sets(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_mock_interview_sessions_user_id ON mock_interview_sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_mock_interview_sessions_created_at ON mock_interview_sessions(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_mock_interview_sessions_role ON mock_interview_sessions(role);

-- ============================================================
-- MOCK_INTERVIEW_USAGE TABLE
-- Tracks monthly session usage for quota enforcement
-- ============================================================
CREATE TABLE IF NOT EXISTS mock_interview_usage (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,                -- Foreign key to users.id
  month TEXT NOT NULL,                     -- Format: "2025-12" (YYYY-MM)
  sessions_used INTEGER NOT NULL DEFAULT 0, -- Number of sessions this month
  last_reset_at TEXT,                      -- When the month quota was last reset
  
  UNIQUE(user_id, month),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_mock_interview_usage_user_month ON mock_interview_usage(user_id, month);

-- ============================================================
-- DELETED_AUTH_IDS TABLE (migration 017, extended in 018)
-- Tombstone for deleted users; prevents Stripe webhooks from
-- recreating rows when KV tombstone is unavailable.
-- email column (migration 018) enables isTrialEligible to block
-- trial re-use when a returning user registers under a new Firebase UID.
-- It holds 'sha256:' + hex SHA-256 of the trimmed lowercase address
-- (app/functions/_lib/tombstone-email.js), never the address itself.
-- Older raw values are converted by the inactive account cleaner.
-- ============================================================
CREATE TABLE IF NOT EXISTS deleted_auth_ids (
  auth_id TEXT PRIMARY KEY,
  email TEXT,
  deleted_at TEXT DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_deleted_auth_ids_deleted_at ON deleted_auth_ids(deleted_at);
CREATE INDEX IF NOT EXISTS idx_deleted_auth_ids_email ON deleted_auth_ids(email);

-- ============================================================
-- FIRST_RESUME_SNAPSHOTS TABLE
-- Stores the initial resume snapshot per user for progress tracking
-- ============================================================
CREATE TABLE IF NOT EXISTS first_resume_snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  resume_session_id INTEGER NOT NULL,
  snapshot_json TEXT NOT NULL,
  created_at TEXT DEFAULT (datetime('now')),
  UNIQUE(user_id),
  FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_first_snapshot_user_id ON first_resume_snapshots(user_id);

-- ============================================================
-- STRIPE_EVENT_LOG TABLE (migration 020)
-- Hard idempotency for credit-granting webhook events.
-- ============================================================
CREATE TABLE IF NOT EXISTS stripe_event_log (
  event_id TEXT PRIMARY KEY,
  type TEXT,
  processed_at TEXT DEFAULT (datetime('now'))
);

-- ============================================================
-- VOICE_SESSIONS TABLE (migration 020)
-- Voice mock interview lifecycle, transcript, scorecard, and
-- per-session model cost for unit economics tracking.
-- ============================================================
CREATE TABLE IF NOT EXISTS voice_sessions (
  id TEXT PRIMARY KEY,                          -- UUID minted server-side
  user_id INTEGER NOT NULL,
  role TEXT,
  seniority TEXT,
  jd_excerpt TEXT,                              -- first ~2k chars of pasted JD
  status TEXT NOT NULL DEFAULT 'created',       -- created | active | completed | abandoned
  entitlement_mode TEXT,                        -- free | pack | subscription
  started_at TEXT DEFAULT (datetime('now')),
  ended_at TEXT,
  end_reason TEXT,                              -- see VOICE_END_REASONS in _lib/voice-interviewer.js
  duration_seconds INTEGER,
  transcript_json TEXT,
  scorecard_json TEXT,
  model TEXT,
  input_tokens INTEGER,
  output_tokens INTEGER,
  cost_usd REAL,                                -- historical incomplete client estimate, not billed cost
  usage_details_json TEXT,                     -- bounded observed usage; never billing authority
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now')),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_voice_sessions_user ON voice_sessions(user_id, started_at);
CREATE INDEX IF NOT EXISTS idx_voice_sessions_status ON voice_sessions(status);

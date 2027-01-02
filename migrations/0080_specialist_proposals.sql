-- Quiet background specialist proposals: zero-LLM-token detectors that stay
-- silent unless high-signal, reuse agent_action_plans for reversible actions,
-- track dismissal snoozes, auto-expire when resolved, and record real outcomes.
CREATE TABLE IF NOT EXISTS specialist_proposals (
  id TEXT PRIMARY KEY,
  specialist TEXT NOT NULL CHECK (specialist IN ('inbox_decay', 'places_unnamed', 'idea_threads', 'body_baseline', 'money_baseline')),
  fingerprint TEXT NOT NULL,
  priority INTEGER NOT NULL DEFAULT 50,
  title TEXT NOT NULL,
  detail TEXT NOT NULL,
  scope_label TEXT NOT NULL,
  space TEXT NOT NULL,
  plan_id TEXT,
  payload_json TEXT,
  open_target_json TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'acted', 'dismissed', 'expired', 'undone')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  acted_at TEXT,
  dismissed_at TEXT,
  snooze_until TEXT
);

CREATE INDEX IF NOT EXISTS idx_specialist_proposals_status
  ON specialist_proposals(status, priority DESC, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_specialist_proposals_fp
  ON specialist_proposals(specialist, fingerprint, created_at DESC);

CREATE TABLE IF NOT EXISTS specialist_runs (
  specialist TEXT PRIMARY KEY,
  last_run_at TEXT NOT NULL,
  last_signal_at TEXT,
  last_status TEXT NOT NULL CHECK (last_status IN ('silent', 'proposed', 'error')),
  baseline_json TEXT,
  detail TEXT
);

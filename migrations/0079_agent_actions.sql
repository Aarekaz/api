-- Private agent action plans for preview, confirm, execute, and undo across OS spaces.
-- AI never mutates user tables during planning; plans persist here until confirmed, cancelled, or undone.
CREATE TABLE IF NOT EXISTS agent_action_plans (
  id TEXT PRIMARY KEY,
  prompt TEXT NOT NULL,
  model TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed', 'executed', 'partial', 'undone', 'cancelled')),
  steps_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  executed_at TEXT,
  undone_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_agent_action_plans_created_at
  ON agent_action_plans(created_at DESC);

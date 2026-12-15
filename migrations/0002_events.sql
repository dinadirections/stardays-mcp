-- Anonymous usage log: one row per tool call or connect-page step. No names, emails, IPs or locations.
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,          -- milliseconds since epoch
  kind TEXT NOT NULL,           -- tool | connect_page | account_created | reconnect | connect_cancel | reviewer_signin
  tool TEXT,                    -- tool name when kind = tool
  user_id TEXT,                 -- random account id (null before an account exists)
  client TEXT,                  -- chatgpt | claude | openai-portal | local | other | unknown
  ok INTEGER                    -- 1 success, 0 refused or failed (tool calls only)
);
CREATE INDEX IF NOT EXISTS events_ts ON events (ts);
CREATE INDEX IF NOT EXISTS events_user ON events (user_id, ts);

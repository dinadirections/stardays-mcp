-- Adds detail to the anonymous usage log. Still no prompts, names, emails, IPs or locations.
-- ms: how long a tool call took. day_offset: for add/remove, how many days before today the starred day was.
-- agent: a coarse label for known bots and directory checkers (e.g. "glama"); never set for people.
ALTER TABLE events ADD COLUMN ms INTEGER;
ALTER TABLE events ADD COLUMN day_offset INTEGER;
ALTER TABLE events ADD COLUMN agent TEXT;
CREATE INDEX IF NOT EXISTS events_kind_ts ON events (kind, ts);

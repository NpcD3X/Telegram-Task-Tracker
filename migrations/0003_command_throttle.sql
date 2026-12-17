-- Per-user command throttle for member commands. Ten commands per UTC minute.
-- A small row per user and minute; old rows are cleaned up by the daily purge.

CREATE TABLE command_usage (
  user_id INTEGER NOT NULL,
  window_minute INTEGER NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, window_minute)
);

CREATE INDEX idx_command_usage_minute ON command_usage(window_minute);

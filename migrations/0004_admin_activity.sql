-- 0004: admin roles, activity log, imports and confirm tokens. Additive only:
-- CREATE ... IF NOT EXISTS, no drops and no renames. The owner applies this to
-- the live database through the agreed schema route; the code also tolerates a
-- database where this migration has not run yet.

CREATE TABLE IF NOT EXISTS admins (
  user_id     INTEGER PRIMARY KEY,
  role        TEXT NOT NULL DEFAULT 'admin',
  permissions TEXT NOT NULL DEFAULT '',
  added_by    INTEGER,
  added_at    INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS import_batches (
  id          TEXT PRIMARY KEY,
  source      TEXT NOT NULL,
  created_by  INTEGER,
  created_at  INTEGER NOT NULL,
  status      TEXT NOT NULL DEFAULT 'dry_run',
  counts      TEXT NOT NULL DEFAULT '{}'
);

CREATE TABLE IF NOT EXISTS activity_log (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  ts          INTEGER NOT NULL,
  actor_id    INTEGER,
  actor_role  TEXT,
  kind        TEXT NOT NULL,
  action      TEXT,
  target      TEXT,
  outcome     TEXT NOT NULL,
  reason      TEXT
);

CREATE INDEX IF NOT EXISTS activity_log_ts ON activity_log (ts);
CREATE INDEX IF NOT EXISTS activity_log_actor ON activity_log (actor_id, ts);

CREATE TABLE IF NOT EXISTS admin_confirms (
  id          TEXT PRIMARY KEY,
  user_id     INTEGER NOT NULL,
  action      TEXT NOT NULL,
  target      TEXT,
  created_at  INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL,
  used        INTEGER NOT NULL DEFAULT 0
);

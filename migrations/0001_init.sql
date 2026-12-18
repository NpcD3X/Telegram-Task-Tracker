-- Schema for the Telegram task tracker.
--
-- All days are UTC ISO dates (YYYY-MM-DD). All times are Unix seconds.
-- Message text is never stored; only ids, times, links, reasons and settings.

CREATE TABLE settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

INSERT INTO settings (key, value) VALUES
  ('duplicate_notice_enabled', 'true'),
  ('notify_wrong_type', 'false'),
  ('profile_only_x_counts', 'false'),
  ('bare_chat_link_counts', 'false'),
  ('shortened_links_count', 'false'),
  ('dedupe_scope', 'all'),
  ('army_average', 'mean_of_members'),
  ('task_own_link_counts', 'false'),
  ('supergroup_chat_id', ''),
  ('outbox_last_run', '0');

CREATE TABLE armies (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE
);

INSERT INTO armies (id, name) VALUES
  (1, 'Global'),
  (2, 'Vietnamese'),
  (3, 'Persian'),
  (4, 'Turkish'),
  (5, 'Russian');

CREATE TABLE army_topics (
  chat_id INTEGER NOT NULL,
  topic_id INTEGER NOT NULL,
  army_id INTEGER NOT NULL REFERENCES armies(id),
  PRIMARY KEY (chat_id, topic_id)
);

CREATE TABLE setters (
  user_id INTEGER PRIMARY KEY,
  added_by INTEGER,
  added_at INTEGER NOT NULL
);

CREATE TABLE members (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER UNIQUE,
  username TEXT,
  x_username TEXT,
  created_at INTEGER NOT NULL
);

CREATE UNIQUE INDEX idx_members_pending_username
  ON members(username) WHERE user_id IS NULL AND username IS NOT NULL;

CREATE INDEX idx_members_username ON members(username);
CREATE INDEX idx_members_user ON members(user_id);

CREATE TABLE memberships (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  member_id INTEGER NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  army_id INTEGER NOT NULL REFERENCES armies(id),
  active_from_day TEXT NOT NULL,
  active_to_day TEXT,
  CHECK (length(active_from_day) = 10),
  CHECK (active_to_day IS NULL OR length(active_to_day) = 10),
  CHECK (active_to_day IS NULL OR active_to_day >= active_from_day)
);

CREATE INDEX idx_memberships_member ON memberships(member_id, active_from_day);
CREATE INDEX idx_memberships_army_day ON memberships(army_id, active_from_day, active_to_day);

CREATE TRIGGER trg_memberships_no_overlap_insert
BEFORE INSERT ON memberships
BEGIN
  SELECT CASE WHEN EXISTS (
    SELECT 1 FROM memberships m
    WHERE m.member_id = NEW.member_id
      AND m.active_from_day < COALESCE(NEW.active_to_day, '9999-12-31')
      AND COALESCE(m.active_to_day, '9999-12-31') > NEW.active_from_day
  ) THEN RAISE(ABORT, 'membership rows overlap') END;
END;

CREATE TRIGGER trg_memberships_no_overlap_update
BEFORE UPDATE OF member_id, active_from_day, active_to_day ON memberships
BEGIN
  SELECT CASE WHEN EXISTS (
    SELECT 1 FROM memberships m
    WHERE m.id <> NEW.id
      AND m.member_id = NEW.member_id
      AND m.active_from_day < COALESCE(NEW.active_to_day, '9999-12-31')
      AND COALESCE(m.active_to_day, '9999-12-31') > NEW.active_from_day
  ) THEN RAISE(ABORT, 'membership rows overlap') END;
END;

CREATE TABLE tasks (
  chat_id INTEGER NOT NULL,
  message_id INTEGER NOT NULL,
  topic_id INTEGER NOT NULL,
  army_id INTEGER NOT NULL REFERENCES armies(id),
  setter_id INTEGER NOT NULL,
  posted_at INTEGER NOT NULL,
  posted_day TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('X', 'CHAT', 'unrecognised')),
  voided_at INTEGER,
  voided_by INTEGER,
  void_reason TEXT,
  edited_at INTEGER,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (chat_id, message_id)
);

CREATE INDEX idx_tasks_army_day ON tasks(army_id, posted_day, chat_id, message_id);
CREATE INDEX idx_tasks_day ON tasks(posted_day, chat_id, message_id);
CREATE INDEX idx_tasks_type ON tasks(type, posted_at);

CREATE TABLE replies (
  chat_id INTEGER NOT NULL,
  message_id INTEGER NOT NULL,
  reply_to_message_id INTEGER NOT NULL,
  sender_user_id INTEGER NOT NULL,
  posted_at INTEGER NOT NULL,
  posted_day TEXT NOT NULL,
  edited_at INTEGER,
  PRIMARY KEY (chat_id, message_id)
);

CREATE INDEX idx_replies_target ON replies(chat_id, reply_to_message_id, sender_user_id);
CREATE INDEX idx_replies_target_msg ON replies(chat_id, reply_to_message_id, message_id);
CREATE INDEX idx_replies_user ON replies(sender_user_id, posted_day);
CREATE INDEX idx_replies_posted ON replies(posted_at);

CREATE TABLE links (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id INTEGER NOT NULL,
  message_id INTEGER NOT NULL,
  origin TEXT NOT NULL CHECK (origin IN ('task', 'reply')),
  identity TEXT NOT NULL,
  key TEXT,
  kind TEXT NOT NULL,
  url TEXT NOT NULL,
  link_time INTEGER NOT NULL,
  link_day TEXT NOT NULL,
  link_month TEXT NOT NULL,
  removed_at INTEGER,
  UNIQUE (chat_id, message_id, origin, identity)
);

CREATE INDEX idx_links_key_time
  ON links(key, link_time, message_id, chat_id) WHERE key IS NOT NULL;
CREATE INDEX idx_links_message ON links(chat_id, message_id, origin);
CREATE INDEX idx_links_kind ON links(kind, origin, chat_id, message_id);
CREATE INDEX idx_links_url ON links(url);
CREATE INDEX idx_links_removed ON links(removed_at) WHERE removed_at IS NOT NULL;

CREATE TABLE notices (
  reply_chat_id INTEGER NOT NULL,
  reply_message_id INTEGER NOT NULL,
  notice_chat_id INTEGER,
  notice_message_id INTEGER,
  status TEXT NOT NULL CHECK (status IN ('pending', 'duplicate', 'counted', 'combined', 'wrong_type', 'failed')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (reply_chat_id, reply_message_id)
);

CREATE INDEX idx_notices_status ON notices(status, updated_at);

CREATE TABLE duplicate_overrides (
  reply_chat_id INTEGER NOT NULL,
  reply_message_id INTEGER NOT NULL,
  reason TEXT NOT NULL,
  created_by INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (reply_chat_id, reply_message_id)
);

CREATE TABLE reply_exclusions (
  chat_id INTEGER NOT NULL,
  message_id INTEGER NOT NULL,
  reason TEXT NOT NULL,
  created_by INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (chat_id, message_id)
);

CREATE TABLE manual_completions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_chat_id INTEGER NOT NULL,
  task_message_id INTEGER NOT NULL,
  member_id INTEGER NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  reason TEXT NOT NULL,
  created_by INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  removed_at INTEGER,
  removed_by INTEGER
);

CREATE UNIQUE INDEX idx_manual_active
  ON manual_completions(task_chat_id, task_message_id, member_id)
  WHERE removed_at IS NULL;
CREATE INDEX idx_manual_task ON manual_completions(task_chat_id, task_message_id);

CREATE TABLE outbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  method TEXT NOT NULL,
  params_json TEXT NOT NULL,
  dedupe_key TEXT UNIQUE,
  notice_reply_chat_id INTEGER,
  notice_reply_message_id INTEGER,
  send_after INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  sent_at INTEGER,
  created_at INTEGER NOT NULL
);

CREATE INDEX idx_outbox_due ON outbox(send_after, id) WHERE sent_at IS NULL;

CREATE TABLE failed_updates (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  update_json TEXT NOT NULL,
  received_at INTEGER NOT NULL,
  last_error TEXT NOT NULL,
  retried_at INTEGER,
  resolved_at INTEGER
);

CREATE INDEX idx_failed_updates_open ON failed_updates(resolved_at, received_at);
CREATE INDEX idx_failed_updates_received ON failed_updates(received_at);

CREATE TABLE audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  actor_user_id INTEGER NOT NULL,
  action TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id TEXT NOT NULL,
  reason TEXT,
  details_json TEXT
);

CREATE INDEX idx_audit_at ON audit_log(at, id);

CREATE TRIGGER trg_audit_no_update
BEFORE UPDATE ON audit_log
BEGIN
  SELECT RAISE(ABORT, 'audit log is append-only');
END;

CREATE TRIGGER trg_audit_no_delete
BEFORE DELETE ON audit_log
BEGIN
  SELECT RAISE(ABORT, 'audit log is append-only');
END;

CREATE TABLE bot_state (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

INSERT INTO bot_state (key, value) VALUES
  ('last_update_at', '0'),
  ('last_cron_at', '0'),
  ('last_health_at', '0'),
  ('last_backup_at', '0'),
  ('last_digest_at', '0'),
  ('db_size_bytes', '0'),
  ('storage_warned', 'false');

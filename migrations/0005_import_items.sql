-- 0005: parsed import items for the resumable import pipeline. Additive only.
-- Items hold ids, timestamps, links and state, never message text.

CREATE TABLE IF NOT EXISTS import_items (
  batch_id    TEXT NOT NULL,
  seq         INTEGER NOT NULL,
  chat_id     INTEGER,
  message_id  INTEGER,
  posted_at   INTEGER,
  topic_id    INTEGER,
  sender_id   INTEGER,
  kind        TEXT NOT NULL,
  reply_to    INTEGER,
  links_json  TEXT NOT NULL,
  state       TEXT NOT NULL DEFAULT 'pending',
  error       TEXT,
  PRIMARY KEY (batch_id, seq)
);

CREATE INDEX IF NOT EXISTS import_items_state ON import_items (batch_id, state, seq);

-- Outbox metadata for notice sending and later edits. Kept separate from the
-- first migration so the first one stays stable.

ALTER TABLE outbox ADD COLUMN notice_kind TEXT;

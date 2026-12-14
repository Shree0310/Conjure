-- Link each build run to the assistant reply it produced, so the chat can
-- show that reply's token usage after a page refresh.
-- Run this once in the Supabase SQL Editor (after 003). Safe to re-run.

ALTER TABLE build_runs
  ADD COLUMN IF NOT EXISTS message_id UUID NULL REFERENCES chat_messages(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_build_runs_message_id ON build_runs(message_id);

-- Backfill runs recorded before this column existed: the reply is saved just
-- before its build run, so link each run to the latest assistant message in
-- the same session from the minute before it.
UPDATE build_runs b
SET message_id = (
  SELECT m.id
  FROM chat_messages m
  WHERE m.session_id = b.session_id
    AND m.role = 'assistant'
    AND m.created_at <= b.created_at
    AND m.created_at > b.created_at - interval '1 minute'
  ORDER BY m.created_at DESC
  LIMIT 1
)
WHERE b.message_id IS NULL;

-- Phase 0: save the chat and every version of the site.
-- Run this once in the Supabase SQL Editor (after supabase-schema.sql).
-- Safe to re-run.

-- Chat history, so a page refresh doesn't lose the conversation
CREATE TABLE IF NOT EXISTS chat_messages (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  session_id TEXT NOT NULL REFERENCES user_sessions(session_id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
  content TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_chat_messages_session_created
  ON chat_messages(session_id, created_at);

-- One row per GitHub commit the builder made: the basis for history and restore
CREATE TABLE IF NOT EXISTS project_versions (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  session_id TEXT NOT NULL REFERENCES user_sessions(session_id) ON DELETE CASCADE,
  repo_name TEXT NOT NULL,
  commit_sha TEXT NOT NULL,
  -- The assistant reply that produced this version (if it was a chat change)
  message_id UUID NULL REFERENCES chat_messages(id) ON DELETE SET NULL,
  prompt TEXT NOT NULL,
  summary TEXT NULL,
  files_changed TEXT[] NOT NULL DEFAULT '{}',
  files_deleted TEXT[] NOT NULL DEFAULT '{}',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (repo_name, commit_sha)
);

CREATE INDEX IF NOT EXISTS idx_project_versions_session_created
  ON project_versions(session_id, created_at DESC);

-- Only the server (service role) touches these tables
ALTER TABLE chat_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE project_versions ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Service role can do everything on chat_messages" ON chat_messages;
CREATE POLICY "Service role can do everything on chat_messages"
  ON chat_messages FOR ALL TO service_role USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS "Service role can do everything on project_versions" ON project_versions;
CREATE POLICY "Service role can do everything on project_versions"
  ON project_versions FOR ALL TO service_role USING (true) WITH CHECK (true);

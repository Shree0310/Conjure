-- Supabase Schema for AI Website Builder
-- Run this in your Supabase SQL Editor to create the necessary tables
-- Later migrations live in supabase/migrations/ (run them in order after this file)

-- Enable UUID extension (if not already enabled)
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";

-- User Sessions Table
-- Tracks each user session (cookie-based, can be linked to auth later)
CREATE TABLE IF NOT EXISTS user_sessions (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  session_id TEXT NOT NULL UNIQUE,
  user_id UUID NULL, -- For future auth integration
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- Index for fast session lookups
CREATE INDEX IF NOT EXISTS idx_user_sessions_session_id ON user_sessions(session_id);
CREATE INDEX IF NOT EXISTS idx_user_sessions_user_id ON user_sessions(user_id);

-- GitHub Repositories Table
-- Tracks each repository created for a user session
CREATE TABLE IF NOT EXISTS github_repositories (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  session_id TEXT NOT NULL UNIQUE, -- One repo per session
  repo_name TEXT NOT NULL,
  repo_url TEXT NOT NULL,
  initial_prompt TEXT NOT NULL,
  sandbox_id TEXT NULL,
  last_synced_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW(),

  -- Foreign key to user_sessions
  CONSTRAINT fk_session
    FOREIGN KEY (session_id)
    REFERENCES user_sessions(session_id)
    ON DELETE CASCADE
);

-- Indexes for fast lookups
CREATE INDEX IF NOT EXISTS idx_github_repositories_session_id ON github_repositories(session_id);
CREATE INDEX IF NOT EXISTS idx_github_repositories_sandbox_id ON github_repositories(sandbox_id);
CREATE INDEX IF NOT EXISTS idx_github_repositories_created_at ON github_repositories(created_at);

-- Function to automatically update updated_at timestamp
CREATE OR REPLACE FUNCTION update_updated_at_column()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- Triggers to auto-update updated_at
CREATE TRIGGER update_user_sessions_updated_at
  BEFORE UPDATE ON user_sessions
  FOR EACH ROW
  EXECUTE FUNCTION update_updated_at_column();

CREATE TRIGGER update_github_repositories_updated_at
  BEFORE UPDATE ON github_repositories
  FOR EACH ROW
  EXECUTE FUNCTION update_updated_at_column();

-- Enable Row Level Security (RLS)
ALTER TABLE user_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE github_repositories ENABLE ROW LEVEL SECURITY;

-- RLS Policies (Allow service role full access, can add user policies later)
CREATE POLICY "Service role can do everything on user_sessions"
  ON user_sessions
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

CREATE POLICY "Service role can do everything on github_repositories"
  ON github_repositories
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

-- Optional: Add policy for authenticated users (for future auth integration)
-- CREATE POLICY "Users can read their own sessions"
--   ON user_sessions
--   FOR SELECT
--   TO authenticated
--   USING (user_id = auth.uid());

-- CREATE POLICY "Users can read their own repositories"
--   ON github_repositories
--   FOR SELECT
--   TO authenticated
--   USING (
--     session_id IN (
--       SELECT session_id FROM user_sessions WHERE user_id = auth.uid()
--     )
--   );

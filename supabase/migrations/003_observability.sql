-- Observability: AI usage per Claude call, and timings/outcome per build.
-- Run this once in the Supabase SQL Editor (after 002). Safe to re-run.

-- One row per chat request: how long each step took and how it ended
CREATE TABLE IF NOT EXISTS build_runs (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  session_id TEXT NOT NULL REFERENCES user_sessions(session_id) ON DELETE CASCADE,
  prompt TEXT NOT NULL,
  -- success: preview updated | chat_only: reply without site changes
  -- preview_error: changes failed to apply | truncated: reply hit max_tokens
  -- error: the request failed
  status TEXT NOT NULL CHECK (status IN ('success', 'chat_only', 'preview_error', 'truncated', 'error')),
  error TEXT NULL,
  sandbox_mode TEXT NULL CHECK (sandbox_mode IN ('reused', 'created')),
  files_changed INT NOT NULL DEFAULT 0,
  files_deleted INT NOT NULL DEFAULT 0,
  -- Step timings in milliseconds; NULL means the step didn't run
  claude_ms INT NULL,
  sandbox_ms INT NULL,
  write_ms INT NULL,
  install_ms INT NULL,
  dev_server_ms INT NULL,
  repo_ms INT NULL,
  total_ms INT NULL,
  -- The background GitHub push (filled in after the response)
  sync_status TEXT NULL CHECK (sync_status IN ('pending', 'success', 'failed')),
  sync_ms INT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_build_runs_session_created ON build_runs(session_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_build_runs_created ON build_runs(created_at DESC);

-- One row per Claude API call: tokens, estimated cost, latency
CREATE TABLE IF NOT EXISTS ai_requests (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  session_id TEXT NOT NULL REFERENCES user_sessions(session_id) ON DELETE CASCADE,
  build_run_id UUID NULL REFERENCES build_runs(id) ON DELETE SET NULL,
  model TEXT NOT NULL,
  stop_reason TEXT NULL,
  input_tokens INT NOT NULL DEFAULT 0,
  output_tokens INT NOT NULL DEFAULT 0,
  cache_read_tokens INT NOT NULL DEFAULT 0,
  cache_write_tokens INT NOT NULL DEFAULT 0,
  cost_usd NUMERIC(12, 6) NOT NULL DEFAULT 0,
  ttft_ms INT NULL,      -- time to first token
  duration_ms INT NULL,  -- whole call
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_ai_requests_session_created ON ai_requests(session_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_ai_requests_created ON ai_requests(created_at DESC);

ALTER TABLE build_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_requests ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Service role can do everything on build_runs" ON build_runs;
CREATE POLICY "Service role can do everything on build_runs"
  ON build_runs FOR ALL TO service_role USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS "Service role can do everything on ai_requests" ON ai_requests;
CREATE POLICY "Service role can do everything on ai_requests"
  ON ai_requests FOR ALL TO service_role USING (true) WITH CHECK (true);

-- Quick summaries to open in the Supabase Table Editor / SQL Editor
-- (until there's an admin page). Days are in UTC.

-- AI usage and estimated cost per day
CREATE OR REPLACE VIEW ai_usage_daily
WITH (security_invoker = true) AS
SELECT
  date_trunc('day', created_at)::date AS day,
  COUNT(*) AS requests,
  COUNT(DISTINCT session_id) AS sessions,
  SUM(input_tokens) AS input_tokens,
  SUM(output_tokens) AS output_tokens,
  SUM(cache_read_tokens) AS cache_read_tokens,
  SUM(cache_write_tokens) AS cache_write_tokens,
  ROUND(SUM(cost_usd), 4) AS cost_usd,
  ROUND(AVG(ttft_ms)) AS avg_ttft_ms,
  ROUND(AVG(duration_ms)) AS avg_duration_ms
FROM ai_requests
GROUP BY 1
ORDER BY 1 DESC;

-- Build outcomes and step timings per day
CREATE OR REPLACE VIEW build_health_daily
WITH (security_invoker = true) AS
SELECT
  date_trunc('day', created_at)::date AS day,
  COUNT(*) AS builds,
  COUNT(*) FILTER (WHERE status = 'success') AS success,
  COUNT(*) FILTER (WHERE status = 'chat_only') AS chat_only,
  COUNT(*) FILTER (WHERE status IN ('preview_error', 'truncated', 'error')) AS failed,
  COUNT(*) FILTER (WHERE sync_status = 'failed') AS sync_failed,
  PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY total_ms)::int AS p50_total_ms,
  PERCENTILE_CONT(0.95) WITHIN GROUP (ORDER BY total_ms)::int AS p95_total_ms,
  ROUND(AVG(claude_ms)) AS avg_claude_ms,
  ROUND(AVG(sandbox_ms)) AS avg_sandbox_ms,
  ROUND(AVG(install_ms)) AS avg_install_ms,
  ROUND(AVG(dev_server_ms)) AS avg_dev_server_ms,
  ROUND(AVG(sync_ms)) AS avg_sync_ms
FROM build_runs
GROUP BY 1
ORDER BY 1 DESC;

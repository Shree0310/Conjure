import "server-only";
import type Anthropic from "@anthropic-ai/sdk";
import { supabase } from "./supabase";

/**
 * Anthropic list prices in USD per million tokens (checked 2026-12).
 * A cache write (5-minute TTL) costs 1.25x the input price.
 * Update this when you change models or prices change.
 */
const PRICES_PER_MTOK: Record<string, { input: number; output: number; cacheRead: number; cacheWrite: number }> = {
  "claude-sonnet-5-5": { input: 2.0, output: 10.0, cacheRead: 0.1, cacheWrite: 2.5 },
};

/** Spend allowed per session over a rolling 24 hours (override with AI_DAILY_COST_LIMIT_USD) */
export function dailyCostLimitUsd(): number {
  const fromEnv = Number(process.env.AI_DAILY_COST_LIMIT_USD);
  return Number.isFinite(fromEnv) && fromEnv > 0 ? fromEnv : 3;
}

export function estimateCostUsd(model: string, usage: Anthropic.Usage): number {
  const price = PRICES_PER_MTOK[model];
  if (!price) {
    console.warn(`[Observability] No price for model ${model}; recording cost as 0`);
    return 0;
  }
  const cost =
    (usage.input_tokens * price.input +
      usage.output_tokens * price.output +
      (usage.cache_read_input_tokens ?? 0) * price.cacheRead +
      (usage.cache_creation_input_tokens ?? 0) * price.cacheWrite) /
    1_000_000;
  return Math.round(cost * 1_000_000) / 1_000_000;
}

/** Estimated AI spend for a session over the last 24 hours */
export async function getSessionCostLast24h(sessionId: string): Promise<number> {
  const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  const { data, error } = await supabase
    .from("ai_requests")
    .select("cost_usd")
    .eq("session_id", sessionId)
    .gte("created_at", since);

  if (error) throw new Error(`Failed to read AI usage: ${error.message}`);
  return (data ?? []).reduce((sum, row) => sum + Number(row.cost_usd), 0);
}

export type BuildStatus = "success" | "chat_only" | "preview_error" | "truncated" | "error";

export interface BuildRun {
  id: string;
  sessionId: string;
  /** The saved assistant reply this request produced, if any */
  messageId: string | null;
  prompt: string;
  status: BuildStatus;
  error: string | null;
  sandboxMode: "reused" | "created" | null;
  filesChanged: number;
  filesDeleted: number;
  timings: {
    claudeMs?: number;
    sandboxMs?: number;
    writeMs?: number;
    installMs?: number;
    devServerMs?: number;
    repoMs?: number;
    totalMs?: number;
  };
  syncStatus: "pending" | null;
}

export async function recordBuildRun(run: BuildRun): Promise<void> {
  const { error } = await supabase.from("build_runs").insert({
    id: run.id,
    session_id: run.sessionId,
    ...(run.messageId ? { message_id: run.messageId } : {}),
    prompt: run.prompt.substring(0, 2000),
    status: run.status,
    error: run.error?.substring(0, 2000) ?? null,
    sandbox_mode: run.sandboxMode,
    files_changed: run.filesChanged,
    files_deleted: run.filesDeleted,
    claude_ms: run.timings.claudeMs ?? null,
    sandbox_ms: run.timings.sandboxMs ?? null,
    write_ms: run.timings.writeMs ?? null,
    install_ms: run.timings.installMs ?? null,
    dev_server_ms: run.timings.devServerMs ?? null,
    repo_ms: run.timings.repoMs ?? null,
    total_ms: run.timings.totalMs ?? null,
    sync_status: run.syncStatus,
  });
  if (error) throw new Error(`Failed to record build run: ${error.message}`);
}

export async function recordSyncResult(buildRunId: string, ok: boolean, syncMs: number): Promise<void> {
  const { error } = await supabase
    .from("build_runs")
    .update({ sync_status: ok ? "success" : "failed", sync_ms: syncMs })
    .eq("id", buildRunId);
  if (error) throw new Error(`Failed to record sync result: ${error.message}`);
}

export async function recordAiRequest(request: {
  sessionId: string;
  buildRunId: string | null;
  model: string;
  stopReason: string | null;
  usage: Anthropic.Usage;
  ttftMs: number | null;
  durationMs: number;
}): Promise<void> {
  const { usage } = request;
  const { error } = await supabase.from("ai_requests").insert({
    session_id: request.sessionId,
    build_run_id: request.buildRunId,
    model: request.model,
    stop_reason: request.stopReason,
    input_tokens: usage.input_tokens,
    output_tokens: usage.output_tokens,
    cache_read_tokens: usage.cache_read_input_tokens ?? 0,
    cache_write_tokens: usage.cache_creation_input_tokens ?? 0,
    cost_usd: estimateCostUsd(request.model, usage),
    ttft_ms: request.ttftMs,
    duration_ms: request.durationMs,
  });
  if (error) throw new Error(`Failed to record AI request: ${error.message}`);
}

/** Runs a step and returns how long it took */
export async function timed<T>(step: () => Promise<T>): Promise<{ result: T; ms: number }> {
  const start = Date.now();
  const result = await step();
  return { result, ms: Date.now() - start };
}

/** Token usage shown under a reply in the chat */
export interface MessageUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd: number;
  durationMs: number | null;
}

export function toMessageUsage(model: string, usage: Anthropic.Usage, durationMs: number | null): MessageUsage {
  return {
    inputTokens: usage.input_tokens,
    outputTokens: usage.output_tokens,
    cacheReadTokens: usage.cache_read_input_tokens ?? 0,
    cacheWriteTokens: usage.cache_creation_input_tokens ?? 0,
    costUsd: estimateCostUsd(model, usage),
    durationMs,
  };
}

/** Usage for saved assistant replies, keyed by chat message id (replies without usage are left out) */
export async function getUsageForMessages(sessionId: string, messageIds: string[]): Promise<Record<string, MessageUsage>> {
  if (messageIds.length === 0) return {};

  const { data: runs, error: runsError } = await supabase
    .from("build_runs")
    .select("id, message_id")
    .eq("session_id", sessionId)
    .in("message_id", messageIds);
  if (runsError) throw new Error(`Failed to read build runs: ${runsError.message}`);
  if (!runs || runs.length === 0) return {};

  const messageByRun = new Map(runs.map((r) => [r.id as string, r.message_id as string]));
  const { data: calls, error: callsError } = await supabase
    .from("ai_requests")
    .select("build_run_id, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_usd, duration_ms")
    .eq("session_id", sessionId)
    .in("build_run_id", [...messageByRun.keys()]);
  if (callsError) throw new Error(`Failed to read AI usage: ${callsError.message}`);

  const usage: Record<string, MessageUsage> = {};
  for (const call of calls ?? []) {
    const messageId = messageByRun.get(call.build_run_id);
    if (!messageId) continue;
    usage[messageId] = {
      inputTokens: call.input_tokens,
      outputTokens: call.output_tokens,
      cacheReadTokens: call.cache_read_tokens,
      cacheWriteTokens: call.cache_write_tokens,
      costUsd: Number(call.cost_usd),
      durationMs: call.duration_ms,
    };
  }
  return usage;
}

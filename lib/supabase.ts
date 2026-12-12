import "server-only";
import { createClient } from "@supabase/supabase-js";

// Supabase client configuration
const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

if (!supabaseUrl || !supabaseServiceKey) {
  throw new Error("Missing Supabase environment variables. Please set NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY");
}

// Create a single supabase client for server-side operations
// Using service role key for admin access
export const supabase = createClient(supabaseUrl, supabaseServiceKey, {
  auth: {
    autoRefreshToken: false,
    persistSession: false,
  },
});

// Database types
export interface UserSession {
  id: string; // UUID primary key
  session_id: string; // Unique session identifier (from cookie)
  user_id: string | null; // For future auth integration
  created_at: string;
  updated_at: string;
}

export interface GitHubRepository {
  id: string; // UUID primary key
  session_id: string; // Links to user_sessions.session_id
  repo_name: string; // GitHub repo name
  repo_url: string; // Full GitHub URL
  initial_prompt: string; // User's first prompt
  sandbox_id: string | null; // Vercel sandbox ID
  last_synced_at: string | null; // Last successful sync timestamp
  created_at: string;
  updated_at: string;
}

/**
 * Get or create a session record
 */
export async function getOrCreateSession(sessionId: string): Promise<UserSession> {
  // Try to get existing session
  const { data: existing, error: fetchError } = await supabase
    .from("user_sessions")
    .select("*")
    .eq("session_id", sessionId)
    .single();

  if (existing && !fetchError) {
    return existing;
  }

  // Create new session
  const { data: newSession, error: createError } = await supabase
    .from("user_sessions")
    .insert({
      session_id: sessionId,
    })
    .select()
    .single();

  if (createError) {
    throw new Error(`Failed to create session: ${createError.message}`);
  }

  return newSession;
}

/**
 * Get repository for a session
 */
export async function getRepositoryBySession(sessionId: string): Promise<GitHubRepository | null> {
  const { data, error } = await supabase
    .from("github_repositories")
    .select("*")
    .eq("session_id", sessionId)
    .single();

  if (error && error.code !== "PGRST116") {
    // PGRST116 = no rows returned (expected when no repo exists)
    throw new Error(`Failed to get repository: ${error.message}`);
  }

  return data;
}

/**
 * Create a new repository record
 */
export async function createRepositoryRecord(
  sessionId: string,
  repoName: string,
  repoUrl: string,
  initialPrompt: string,
  sandboxId: string | null
): Promise<GitHubRepository> {
  const { data, error } = await supabase
    .from("github_repositories")
    .insert({
      session_id: sessionId,
      repo_name: repoName,
      repo_url: repoUrl,
      initial_prompt: initialPrompt,
      sandbox_id: sandboxId,
      last_synced_at: new Date().toISOString(),
    })
    .select()
    .single();

  if (error) {
    throw new Error(`Failed to create repository record: ${error.message}`);
  }

  return data;
}

/**
 * Record which sandbox is currently serving this session's preview
 */
export async function updateSandboxId(sessionId: string, sandboxId: string): Promise<void> {
  const { error } = await supabase
    .from("github_repositories")
    .update({
      sandbox_id: sandboxId,
      updated_at: new Date().toISOString(),
    })
    .eq("session_id", sessionId);

  if (error) {
    throw new Error(`Failed to update sandbox id: ${error.message}`);
  }
}

/**
 * Update last sync timestamp for a repository
 */
export async function updateLastSync(sessionId: string): Promise<void> {
  const { error } = await supabase
    .from("github_repositories")
    .update({
      last_synced_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    })
    .eq("session_id", sessionId);

  if (error) {
    throw new Error(`Failed to update last sync: ${error.message}`);
  }
}

export interface ChatMessage {
  id: string;
  session_id: string;
  role: "user" | "assistant";
  content: string;
  created_at: string;
}

export interface ProjectVersion {
  id: string;
  session_id: string;
  repo_name: string;
  commit_sha: string;
  message_id: string | null;
  prompt: string;
  summary: string | null;
  files_changed: string[];
  files_deleted: string[];
  created_at: string;
}

/**
 * Save one finished chat turn (the user's message and the reply).
 * Timestamps are passed in so the two rows always sort in the right order.
 * Returns the assistant message's id so a version can point back to it.
 */
export async function saveChatTurn(
  sessionId: string,
  user: { content: string; createdAt: string },
  assistant: { content: string; createdAt: string }
): Promise<string> {
  const { data, error } = await supabase
    .from("chat_messages")
    .insert([
      { session_id: sessionId, role: "user", content: user.content, created_at: user.createdAt },
      { session_id: sessionId, role: "assistant", content: assistant.content, created_at: assistant.createdAt },
    ])
    .select("id, role");

  if (error) {
    throw new Error(`Failed to save chat messages: ${error.message}`);
  }

  const reply = data.find((row) => row.role === "assistant");
  if (!reply) throw new Error("Failed to save chat messages: no assistant row returned");
  return reply.id;
}

/** The session's chat, oldest first */
export async function getChatMessages(sessionId: string): Promise<ChatMessage[]> {
  const { data, error } = await supabase
    .from("chat_messages")
    .select("*")
    .eq("session_id", sessionId)
    .order("created_at", { ascending: true });

  if (error) {
    throw new Error(`Failed to load chat messages: ${error.message}`);
  }

  return data ?? [];
}

/** Record a commit the builder pushed */
export async function createProjectVersion(version: {
  sessionId: string;
  repoName: string;
  commitSha: string;
  messageId: string | null;
  prompt: string;
  summary: string | null;
  filesChanged: string[];
  filesDeleted: string[];
}): Promise<void> {
  const { error } = await supabase.from("project_versions").insert({
    session_id: version.sessionId,
    repo_name: version.repoName,
    commit_sha: version.commitSha,
    message_id: version.messageId,
    prompt: version.prompt,
    summary: version.summary,
    files_changed: version.filesChanged,
    files_deleted: version.filesDeleted,
  });

  if (error) {
    throw new Error(`Failed to save project version: ${error.message}`);
  }
}

/** The session's versions, newest first */
export async function getProjectVersions(sessionId: string, limit = 100): Promise<ProjectVersion[]> {
  const { data, error } = await supabase
    .from("project_versions")
    .select("*")
    .eq("session_id", sessionId)
    .order("created_at", { ascending: false })
    .limit(limit);

  if (error) {
    throw new Error(`Failed to load versions: ${error.message}`);
  }

  return data ?? [];
}

/** One version, only if it belongs to this session */
export async function getProjectVersion(sessionId: string, versionId: string): Promise<ProjectVersion | null> {
  const { data, error } = await supabase
    .from("project_versions")
    .select("*")
    .eq("session_id", sessionId)
    .eq("id", versionId)
    .maybeSingle();

  if (error) {
    throw new Error(`Failed to load version: ${error.message}`);
  }

  return data;
}

/** Save a single chat message (e.g. a note that the site was restored). Returns its id. */
export async function saveChatMessage(
  sessionId: string,
  role: "user" | "assistant",
  content: string
): Promise<string> {
  const { data, error } = await supabase
    .from("chat_messages")
    .insert({ session_id: sessionId, role, content, created_at: new Date().toISOString() })
    .select("id")
    .single();

  if (error) {
    throw new Error(`Failed to save chat message: ${error.message}`);
  }

  return data.id;
}

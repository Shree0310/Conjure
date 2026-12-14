import { NextResponse } from "next/server";
import { Sandbox } from "@vercel/sandbox";
import { getSessionId } from "@/lib/session";
import { getRepositoryBySession, getChatMessages } from "@/lib/supabase";
import { pullFilesFromRepo } from "@/lib/github-sync";
import { getUsageForMessages, type MessageUsage } from "@/lib/observability";
import { ASTRO_PORT, sandboxCredentials } from "@/lib/preview-sandbox";

/** The preview URL if this session's sandbox is still running, else null */
async function runningPreviewUrl(name: string | null): Promise<string | null> {
  if (!name) return null;
  try {
    const sandbox = await Sandbox.get({ ...sandboxCredentials(), name });
    return sandbox.status === "running" ? sandbox.domain(ASTRO_PORT) : null;
  } catch {
    return null;
  }
}

/**
 * Everything the builder page needs to pick up where this session left off:
 * the chat, the project files (from GitHub, the source of truth), the repo,
 * and the preview if its sandbox is still running.
 */
export async function GET() {
  const noStore = { headers: { "Cache-Control": "no-store" } };

  try {
    const sessionId = await getSessionId();
    if (!sessionId) {
      return NextResponse.json(
        { messages: [], files: {}, repo: null, lastSyncedAt: null, sandboxUrl: null, sandboxId: null, filesError: null },
        noStore
      );
    }

    const [chat, repo] = await Promise.all([getChatMessages(sessionId), getRepositoryBySession(sessionId)]);

    // Token usage per reply; the chat still loads if this can't be read
    const usage: Record<string, MessageUsage> = await getUsageForMessages(
      sessionId,
      chat.filter((m) => m.role === "assistant").map((m) => m.id)
    ).catch((err) => {
      console.error("Failed to load message usage:", err);
      return {};
    });

    let files: Record<string, string> = {};
    let filesError: string | null = null;
    let sandboxUrl: string | null = null;
    if (repo) {
      const [pulled, previewUrl] = await Promise.all([
        pullFilesFromRepo(repo.repo_name).catch((err) => {
          console.error("Failed to restore project files:", err);
          filesError = "Couldn't load your site's files from GitHub.";
          return {};
        }),
        runningPreviewUrl(repo.sandbox_id),
      ]);
      files = pulled;
      sandboxUrl = previewUrl;
    }

    return NextResponse.json(
      {
        messages: chat.map(({ id, role, content }) => ({ role, content, usage: usage[id] ?? null })),
        files,
        repo: repo ? { repoUrl: repo.repo_url, repoName: repo.repo_name } : null,
        lastSyncedAt: repo?.last_synced_at ?? null,
        sandboxUrl,
        sandboxId: sandboxUrl ? repo?.sandbox_id ?? null : null,
        filesError,
      },
      noStore
    );
  } catch (error) {
    console.error("Project restore error:", error);
    return NextResponse.json({ error: "Failed to load your project" }, { status: 500 });
  }
}

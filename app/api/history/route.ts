import { NextResponse } from "next/server";
import { getSessionId } from "@/lib/session";
import { getProjectVersions, getRepositoryBySession } from "@/lib/supabase";

/**
 * This session's version history, newest first.
 * The session comes from the cookie, so a browser can only see its own history.
 */
export async function GET() {
  const noStore = { headers: { "Cache-Control": "no-store" } };

  try {
    const sessionId = await getSessionId();
    if (!sessionId) return NextResponse.json({ versions: [] }, noStore);

    const [versions, repo] = await Promise.all([getProjectVersions(sessionId), getRepositoryBySession(sessionId)]);
    const repoUrl = repo?.repo_url ?? null;

    return NextResponse.json(
      {
        versions: versions.map((v) => ({
          id: v.id,
          commitSha: v.commit_sha,
          prompt: v.prompt,
          summary: v.summary,
          filesChanged: v.files_changed,
          filesDeleted: v.files_deleted,
          createdAt: v.created_at,
          // Only link commits in the session's current repo
          commitUrl: repoUrl && v.repo_name === repo?.repo_name ? `${repoUrl}/commit/${v.commit_sha}` : null,
        })),
      },
      noStore
    );
  } catch (error) {
    console.error("History error:", error);
    return NextResponse.json({ error: "Failed to load history" }, { status: 500 });
  }
}

import { NextResponse } from "next/server";
import { getSessionId } from "@/lib/session";
import { getRepositoryBySession } from "@/lib/supabase";

/**
 * When this session's code was last pushed to GitHub.
 * The browser polls this after a change to find out when the background
 * sync (which runs after the chat response) has finished.
 */
export async function GET() {
  try {
    const sessionId = await getSessionId();
    if (!sessionId) {
      return NextResponse.json({ lastSyncedAt: null });
    }

    const repo = await getRepositoryBySession(sessionId);
    return NextResponse.json(
      { lastSyncedAt: repo?.last_synced_at ?? null },
      { headers: { "Cache-Control": "no-store" } }
    );
  } catch (error) {
    console.error("Sync status error:", error);
    return NextResponse.json({ error: "Failed to read sync status" }, { status: 500 });
  }
}

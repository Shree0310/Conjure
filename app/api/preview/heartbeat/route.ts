import { NextRequest, NextResponse } from "next/server";
import { Sandbox } from "@vercel/sandbox";
import { getSessionId } from "@/lib/session";
import { getRepositoryBySession } from "@/lib/supabase";
import { sandboxCredentials } from "@/lib/preview-sandbox";

// Must match the page's extend interval: each extension covers the time until
// the next one, so a sandbox stops about 10 minutes after the user goes idle.
const HEARTBEAT_EXTEND_MS = 5 * 60 * 1000;

/**
 * Called by the page about once a minute while the preview is showing.
 * Reports whether the session's sandbox is still running, and when the user is
 * active ({ extend: true }), extends its timeout so it doesn't stop while
 * they're looking at it.
 */
export async function POST(request: NextRequest) {
  const noStore = { headers: { "Cache-Control": "no-store" } };

  try {
    const body = await request.json().catch(() => ({}));
    const extend = body?.extend === true;

    const sessionId = await getSessionId();
    const repo = sessionId ? await getRepositoryBySession(sessionId) : null;
    if (!repo?.sandbox_id) return NextResponse.json({ running: false }, noStore);

    let sandbox: Sandbox;
    try {
      sandbox = await Sandbox.get({ ...sandboxCredentials(), name: repo.sandbox_id });
    } catch {
      return NextResponse.json({ running: false }, noStore);
    }

    if (sandbox.status !== "running") return NextResponse.json({ running: false }, noStore);

    if (extend) {
      try {
        await sandbox.extendTimeout(HEARTBEAT_EXTEND_MS);
      } catch (err) {
        // Most likely the plan's maximum sandbox lifetime. It keeps running
        // until then; the page shows "paused" once it stops.
        console.warn("[Heartbeat] Could not extend sandbox:", err instanceof Error ? err.message : err);
      }
    }

    return NextResponse.json({ running: true }, noStore);
  } catch (error) {
    console.error("[Heartbeat] Error:", error);
    return NextResponse.json({ error: "Heartbeat failed" }, { status: 500 });
  }
}

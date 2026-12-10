import { NextResponse } from "next/server";
import { getSessionId } from "@/lib/session";
import { getRepositoryBySession, updateSandboxId } from "@/lib/supabase";
import { pullFilesFromRepo } from "@/lib/github-sync";
import {
  ASTRO_PORT,
  getRunningSandbox,
  createPreviewSandbox,
  writeProjectFiles,
  installDependencies,
  isDevServerUp,
  startDevServer,
} from "@/lib/preview-sandbox";

/**
 * Starts this session's preview again after its sandbox has shut down.
 * The page calls this on load when the site exists but the preview is paused,
 * so the preview is ready by the time the user sends their next change.
 *
 * The files come from GitHub (not from the browser), and the new sandbox is
 * saved on the repo record so the next chat message reuses it.
 */
export async function POST() {
  try {
    const sessionId = await getSessionId();
    const repo = sessionId ? await getRepositoryBySession(sessionId) : null;
    if (!sessionId || !repo) {
      return NextResponse.json({ sandboxUrl: null, sandboxId: null });
    }

    // Already running (e.g. another tab woke it): make sure the server is up.
    const running = await getRunningSandbox(repo.sandbox_id);
    if (running) {
      if (!(await isDevServerUp(running))) await startDevServer(running);
      return NextResponse.json({ sandboxUrl: running.domain(ASTRO_PORT), sandboxId: running.name });
    }

    const files = await pullFilesFromRepo(repo.repo_name);
    if (Object.keys(files).length === 0) {
      return NextResponse.json({ sandboxUrl: null, sandboxId: null });
    }

    console.log(`[Wake] Starting a new preview sandbox for ${repo.repo_name}`);
    const sandbox = await createPreviewSandbox();
    // Save it right away so a chat message sent during the install reuses it
    await updateSandboxId(sessionId, sandbox.name);

    await writeProjectFiles(sandbox, files);
    await installDependencies(sandbox);
    await startDevServer(sandbox);

    const sandboxUrl = sandbox.domain(ASTRO_PORT);
    console.log(`[Wake] Preview ready: ${sandboxUrl}`);
    return NextResponse.json({ sandboxUrl, sandboxId: sandbox.name });
  } catch (error) {
    console.error("[Wake] Failed to start preview:", error);
    return NextResponse.json({ error: "Couldn't start the preview" }, { status: 500 });
  }
}

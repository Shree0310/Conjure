import { NextRequest, NextResponse } from "next/server";
import type { Sandbox } from "@vercel/sandbox";
import { getSessionId } from "@/lib/session";
import {
  getRepositoryBySession,
  getProjectVersion,
  createProjectVersion,
  saveChatMessage,
  updateLastSync,
  updateSandboxId,
} from "@/lib/supabase";
import { getCommitFileShas, getMainSha, pullFilesFromRepo, restoreCommit } from "@/lib/github-sync";
import {
  ASTRO_PORT,
  getRunningSandbox,
  createPreviewSandbox,
  writeProjectFiles,
  installDependencies,
  isDevServerUp,
  startDevServer,
} from "@/lib/preview-sandbox";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function readSandboxFile(sandbox: Sandbox, path: string): Promise<string | null> {
  const result = await sandbox.runCommand({ cmd: "cat", args: ["--", path] });
  return result.exitCode === 0 ? await result.stdout() : null;
}

/**
 * Puts the restored files into the preview: the running sandbox if there is
 * one, otherwise a new one. Returns the preview URL and sandbox name.
 */
async function updatePreview(
  sessionId: string,
  sandboxName: string | null,
  files: Record<string, string>,
  deleted: string[]
): Promise<{ sandboxUrl: string; sandboxId: string }> {
  const running = await getRunningSandbox(sandboxName);

  if (running) {
    const installedPackageJson = await readSandboxFile(running, "package.json");
    // The sandbox can differ from GitHub in the template-owned config files,
    // so write every file rather than only the ones that changed on GitHub.
    await writeProjectFiles(running, files);
    if (deleted.length > 0) await running.runCommand({ cmd: "rm", args: ["-f", "--", ...deleted] });
    if (installedPackageJson !== files["package.json"]) await installDependencies(running);
    if (!(await isDevServerUp(running))) await startDevServer(running);
    return { sandboxUrl: running.domain(ASTRO_PORT), sandboxId: running.name };
  }

  const sandbox = await createPreviewSandbox();
  await updateSandboxId(sessionId, sandbox.name);
  await writeProjectFiles(sandbox, files);
  await installDependencies(sandbox);
  await startDevServer(sandbox);
  return { sandboxUrl: sandbox.domain(ASTRO_PORT), sandboxId: sandbox.name };
}

/**
 * Restores the site to an earlier version.
 *
 * GitHub gets a new commit whose files exactly match that version (nothing is
 * rewritten, so the restore itself can be undone from the history). The
 * preview is updated, and the restore is saved as a version and a chat note.
 */
export async function POST(request: NextRequest) {
  try {
    const body = await request.json().catch(() => ({}));
    const versionId = body?.versionId;
    if (typeof versionId !== "string" || !UUID_PATTERN.test(versionId)) {
      return NextResponse.json({ error: "Invalid version" }, { status: 400 });
    }

    const sessionId = await getSessionId();
    if (!sessionId) return NextResponse.json({ error: "No session" }, { status: 401 });

    const [repo, version] = await Promise.all([
      getRepositoryBySession(sessionId),
      getProjectVersion(sessionId, versionId),
    ]);
    if (!repo || !version || version.repo_name !== repo.repo_name) {
      return NextResponse.json({ error: "Version not found" }, { status: 404 });
    }

    // What restoring changes, compared with main right now
    const mainSha = await getMainSha(repo.repo_name);
    const [currentShas, targetShas] = await Promise.all([
      getCommitFileShas(repo.repo_name, mainSha),
      getCommitFileShas(repo.repo_name, version.commit_sha),
    ]);
    const changed = Object.keys(targetShas).filter((path) => currentShas[path] !== targetShas[path]);
    const deleted = Object.keys(currentShas).filter((path) => !(path in targetShas));

    if (changed.length === 0 && deleted.length === 0) {
      return NextResponse.json({ error: "Your site already matches this version" }, { status: 409 });
    }

    console.log(`[Restore] ${repo.repo_name} -> ${version.commit_sha.substring(0, 7)}: ${changed.length} changed, ${deleted.length} deleted`);

    const promptPreview = version.prompt.length > 80 ? `${version.prompt.substring(0, 80)}...` : version.prompt;
    const commitSha = await restoreCommit(repo.repo_name, version.commit_sha, `Restore: ${version.prompt.substring(0, 50)}`);
    const files = await pullFilesFromRepo(repo.repo_name, version.commit_sha);

    // Record it right away: GitHub has already changed, whatever the preview does.
    const note = `↩️ Restored the site to the version from: "${promptPreview}"`;
    const messageId = await saveChatMessage(sessionId, "assistant", note).catch((err) => {
      console.error("[Restore] Failed to save chat note:", err);
      return null;
    });
    await createProjectVersion({
      sessionId,
      repoName: repo.repo_name,
      commitSha,
      messageId,
      prompt: `Restored: ${version.prompt}`,
      summary: null,
      filesChanged: changed,
      filesDeleted: deleted,
    }).catch((err) => console.error("[Restore] Failed to record version:", err));
    await updateLastSync(sessionId).catch((err) => console.error("[Restore] Failed to update sync time:", err));

    let preview: { sandboxUrl: string; sandboxId: string } | null = null;
    let previewError: string | null = null;
    try {
      preview = await updatePreview(sessionId, repo.sandbox_id, files, deleted);
    } catch (err) {
      console.error("[Restore] Failed to update preview:", err);
      previewError = "Your site was restored, but the preview didn't update. Click Start preview to load it.";
    }

    return NextResponse.json({
      files,
      note,
      sandboxUrl: preview?.sandboxUrl ?? null,
      sandboxId: preview?.sandboxId ?? null,
      previewError,
      lastSyncedAt: new Date().toISOString(),
    });
  } catch (error) {
    console.error("[Restore] Error:", error);
    return NextResponse.json({ error: "Couldn't restore this version. Please try again." }, { status: 500 });
  }
}

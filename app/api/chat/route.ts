import { NextRequest, NextResponse, after } from "next/server";
import Anthropic from "@anthropic-ai/sdk";
import { Sandbox } from "@vercel/sandbox";
import { getOrCreateSessionId } from "@/lib/session";
import { getOrCreateSession, getRepositoryBySession, createRepositoryRecord, updateLastSync, updateSandboxId } from "@/lib/supabase";
import { createUserRepo, pushFilesToRepo, mergeWithTemplates, TEMPLATE_OWNED_PATHS } from "@/lib/github-sync";

const anthropic = new Anthropic({
  apiKey: process.env.ANTHROPIC_API_KEY,
});

// Sandboxes auto-terminate after this long unless a new message extends them,
// so an idle preview stops billing within ~10 minutes.
const SANDBOX_TIMEOUT_MS = 10 * 60 * 1000;
// Each follow-up message on a reused sandbox buys this much more time.
const SANDBOX_EXTEND_MS = 5 * 60 * 1000;
const ASTRO_PORT = 4321;
// Limit on the project files the browser sends back with each message
const MAX_PROJECT_BYTES = 2 * 1024 * 1024;

type ProjectFiles = Record<string, string>;

/** Events streamed to the browser, one JSON object per line (NDJSON) */
type StreamEvent =
  | { type: "status"; message: string }
  | {
      type: "done";
      message: string;
      sandboxUrl: string | null;
      sandboxId: string | null;
      repoUrl: string | null;
      repoName: string | null;
      files: ProjectFiles;
      previewError: string | null;
      // Set when a GitHub push was queued: the sync is done once the repo's
      // last_synced_at (see /api/sync-status) is at or after this time.
      syncRequestedAt: string | null;
    }
  | { type: "error"; error: string };

function sandboxCredentials() {
  return {
    token: process.env.VERCEL_TOKEN!,
    teamId: process.env.VERCEL_TEAM_ID!,
    projectId: process.env.VERCEL_PROJECT_ID!,
  };
}

/**
 * Returns the session's sandbox if it is still running, so we can write the new
 * files into it instead of paying for a fresh VM + full npm install.
 * A sandbox that exists but is no longer running is deleted so it stops
 * holding storage.
 */
async function getRunningSandbox(name: string | null | undefined): Promise<Sandbox | null> {
  if (!name) return null;
  try {
    const sandbox = await Sandbox.get({ ...sandboxCredentials(), name });
    if (sandbox.status === "running") {
      await sandbox.extendTimeout(SANDBOX_EXTEND_MS);
      return sandbox;
    }
    console.log(`Sandbox ${name} is ${sandbox.status}; deleting and creating a new one`);
    await sandbox.delete().catch((err) => console.error(`Failed to delete stale sandbox ${name}:`, err));
  } catch (err) {
    console.log(`Sandbox ${name} not reusable:`, err instanceof Error ? err.message : err);
  }
  return null;
}

async function isDevServerUp(sandbox: Sandbox): Promise<boolean> {
  const check = await sandbox.runCommand({
    cmd: "sh",
    args: ["-c", `curl -s -o /dev/null -w '%{http_code}' http://localhost:${ASTRO_PORT}/ || true`],
  });
  const code = (await check.stdout()).trim();
  return code !== "" && code !== "000";
}

/** Relative project path with no traversal, e.g. "src/pages/index.astro" */
function isSafeProjectPath(path: unknown): path is string {
  return (
    typeof path === "string" &&
    path.length > 0 &&
    path.length <= 200 &&
    !path.startsWith("/") &&
    !path.includes("..") &&
    /^[\w@.\-/ ]+$/.test(path)
  );
}

/** Validates the project files the browser sends back; returns null if invalid */
function parseProjectFiles(value: unknown): ProjectFiles | null {
  if (value === undefined || value === null) return {};
  if (typeof value !== "object" || Array.isArray(value)) return null;
  const files: ProjectFiles = {};
  let total = 0;
  for (const [path, content] of Object.entries(value)) {
    if (!isSafeProjectPath(path) || typeof content !== "string") return null;
    total += content.length;
    files[path] = content;
  }
  return total <= MAX_PROJECT_BYTES ? files : null;
}

const SYSTEM_PROMPT = `You are an expert Astro web developer. When users ask you to build a website, you create complete Astro projects.

Your responses should be conversational and helpful. When you create or change a website, you must output a special JSON block that will be parsed to update the live preview.

IMPORTANT: When creating or changing a website, you MUST include a JSON code block with this exact format:
\`\`\`json
{
  "createSandbox": true,
  "files": {
    "src/pages/index.astro": "..."
  },
  "deleteFiles": []
}
\`\`\`

- "files": maps each file path to that file's COMPLETE content (never a partial snippet or a diff).
- First build (no current project files): include every file: package.json, astro.config.mjs, tsconfig.json, src/pages/index.astro, and any other pages, components, or assets.
- Changes to an existing project: include ONLY the files you create or modify. Do not repeat unchanged files; they are kept as they are.
- "deleteFiles": paths of existing files to remove (optional; omit or leave empty if none).

CRITICAL REQUIREMENTS for astro.config.mjs:
- MUST include: server: { host: "0.0.0.0", port: 4321 }
- MUST include: vite: { server: { allowedHosts: true } }
- Example:
  import { defineConfig } from 'astro/config';
  import tailwind from '@astrojs/tailwind';
  export default defineConfig({
    integrations: [tailwind()],
    server: { host: "0.0.0.0", port: 4321 },
    vite: { server: { allowedHosts: true } }
  });

A new project should contain:
1. package.json - with astro, @astrojs/tailwind, and tailwindcss dependencies
2. astro.config.mjs - MUST have server host 0.0.0.0 and port 4321
3. src/pages/index.astro - The main page with beautiful Tailwind styling
4. tsconfig.json - Standard Astro TypeScript config
5. Any additional pages, components, or assets needed

Always create beautiful, modern designs with Tailwind CSS.

After the JSON block, continue your conversational response explaining what you built or changed.`;

/** Lists the current project so Claude can make targeted edits */
function currentFilesPrompt(files: ProjectFiles): string {
  const paths = Object.keys(files).sort();
  if (paths.length === 0) {
    return "CURRENT PROJECT FILES: none yet. If you build a site, this is a first build: include every file.";
  }
  const body = paths.map((p) => `<file path="${p}">\n${files[p]}\n</file>`).join("\n\n");
  return `CURRENT PROJECT FILES (the live preview is running exactly these). When changing the site, output only the files you create or modify:\n\n${body}`;
}

/** File paths that have started to appear in the streamed JSON block, in order */
function filePathsInProgress(text: string): string[] {
  const start = text.indexOf("```json");
  if (start === -1) return [];
  const paths: string[] = [];
  const keyPattern = /"((?:[\w@.-]+\/)*[\w@.-]+\.[A-Za-z0-9]+)"\s*:\s*"/g;
  for (const match of text.slice(start).matchAll(keyPattern)) {
    if (!paths.includes(match[1])) paths.push(match[1]);
  }
  return paths;
}

function cleanAssistantMessage(message: string): string {
  // Remove the JSON block from the message before sending it to the client
  let clean = message.replace(/```json\s*\n[\s\S]*?\n```/g, "").trim();
  // Also remove any remaining standalone JSON blocks
  clean = clean.replace(/\{\s*"createSandbox"[\s\S]*?\}\s*/g, "").trim();
  return clean.replace(/\n{3,}/g, "\n\n").trim();
}

export async function POST(request: NextRequest) {
  // --- Validate the request and set up the session before streaming starts,
  // so errors here still return a normal JSON error and the session cookie
  // is set on the response.
  let body: { messages?: unknown; files?: unknown };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const { messages } = body;
  if (!messages || !Array.isArray(messages)) {
    return NextResponse.json({ error: "Invalid messages format" }, { status: 400 });
  }

  const currentFiles = parseProjectFiles(body.files);
  if (!currentFiles) {
    return NextResponse.json({ error: "Invalid project files" }, { status: 400 });
  }

  let sessionId: string;
  let existingRepo: Awaited<ReturnType<typeof getRepositoryBySession>>;
  try {
    sessionId = await getOrCreateSessionId();
    await getOrCreateSession(sessionId);
    existingRepo = await getRepositoryBySession(sessionId);
  } catch (error) {
    console.error("Chat API setup error:", error);
    const errorMessage = error instanceof Error ? error.message : "Unknown error";
    return NextResponse.json({ error: `Failed to process request: ${errorMessage}` }, { status: 500 });
  }

  // --- GitHub sync runs after the response finishes. `after` must be
  // registered now, inside the request, so the stream hands it the push job
  // (or null) through this promise once it knows what changed.
  let resolveSyncJob: (job: (() => Promise<void>) | null) => void = () => {};
  const syncJob = new Promise<(() => Promise<void>) | null>((resolve) => {
    resolveSyncJob = resolve;
  });
  after(async () => {
    const job = await syncJob;
    if (job) await job();
  });

  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (event: StreamEvent) => {
        try {
          controller.enqueue(encoder.encode(JSON.stringify(event) + "\n"));
        } catch {
          // The browser disconnected; keep going so sync still completes.
        }
      };

      let pendingSync: (() => Promise<void>) | null = null;
      let syncRequestedAt: string | null = null;

      try {
        // The repo this response links to: the existing one, or one created below.
        let repo: { repoName: string; repoUrl: string; isNew: boolean } | null = existingRepo
          ? { repoName: existingRepo.repo_name, repoUrl: existingRepo.repo_url, isNew: false }
          : null;

        // --- 1. Ask Claude, streaming so we can report which file it is writing
        send({ type: "status", message: "Thinking..." });

        const claudeStream = anthropic.messages.stream({
          model: "claude-sonnet-5-5",
          max_tokens: 32000,
          system: [
            { type: "text", text: SYSTEM_PROMPT, cache_control: { type: "ephemeral" } },
            { type: "text", text: currentFilesPrompt(currentFiles) },
          ],
          messages: messages.map((msg: { role: "user" | "assistant"; content: string }) => ({
            role: msg.role,
            content: msg.content,
          })),
        });

        let streamedText = "";
        let announcedPaths = 0;
        let announcedWriting = false;
        for await (const event of claudeStream) {
          if (event.type !== "content_block_delta" || event.delta.type !== "text_delta") continue;
          streamedText += event.delta.text;

          const paths = filePathsInProgress(streamedText);
          if (paths.length > announcedPaths) {
            announcedPaths = paths.length;
            send({ type: "status", message: `Writing ${paths[paths.length - 1]}...` });
          } else if (!announcedWriting && streamedText.length > 0 && paths.length === 0) {
            announcedWriting = true;
            send({ type: "status", message: "Writing response..." });
          }
        }

        const finalMessage = await claudeStream.finalMessage();
        console.log("Response stop_reason:", finalMessage.stop_reason);
        const message = finalMessage.content
          .filter((block): block is Anthropic.TextBlock => block.type === "text")
          .map((block) => block.text)
          .join("");

        // --- 2. Apply the changed files to the project and the preview
        let sandboxUrl: string | null = null;
        let sandboxId: string | null = null;
        let previewError: string | null = null;
        let projectFiles: ProjectFiles = currentFiles;

        const jsonMatch = message.match(/```json\s*\n([\s\S]*?)\n```/);
        if (finalMessage.stop_reason === "max_tokens") {
          previewError = "The response was too long and got cut off, so the preview was not updated. Try asking for a smaller change.";
        } else if (jsonMatch) {
          try {
            const config = JSON.parse(jsonMatch[1]);

            if (config.createSandbox && config.files) {
              const changed = parseProjectFiles(config.files);
              if (!changed) throw new Error("Claude returned invalid file paths");

              const deleteRequested: unknown[] = Array.isArray(config.deleteFiles) ? config.deleteFiles : [];
              const deleted = deleteRequested.filter(
                (p): p is string => isSafeProjectPath(p) && p in currentFiles && !(p in changed)
              );

              projectFiles = { ...currentFiles, ...changed };
              for (const path of deleted) delete projectFiles[path];

              const changedPaths = Object.keys(changed);
              console.log(`Project update: ${changedPaths.length} changed, ${deleted.length} deleted`);

              // Reuse this session's sandbox if it's still running; otherwise create one.
              send({ type: "status", message: "Preparing preview..." });
              const reused = await getRunningSandbox(existingRepo?.sandbox_id);
              if (!reused) send({ type: "status", message: "Starting a new preview sandbox..." });
              const sandbox =
                reused ??
                (await Sandbox.create({
                  ...sandboxCredentials(),
                  runtime: "node22",
                  ports: [ASTRO_PORT],
                  timeout: SANDBOX_TIMEOUT_MS,
                  // Previews are rebuilt from the generated files, so don't save
                  // disk snapshots: they filled the storage quota before.
                  persistent: false,
                }));

              // Sandbox is identified by name, not id
              sandboxId = sandbox.name;
              console.log(reused ? "Reusing sandbox:" : "Sandbox created with name:", sandboxId);

              // A reused sandbox already has the other files; a new one needs all of them.
              const toWrite = reused ? changed : projectFiles;
              const fileEntries = Object.entries(toWrite).map(([path, content]) => ({
                path,
                content: Buffer.from(content),
              }));

              send({
                type: "status",
                message: `Updating ${fileEntries.length} file${fileEntries.length === 1 ? "" : "s"}...`,
              });
              const dirs = [...new Set(["public", ...fileEntries.map((f) => f.path.split("/").slice(0, -1).join("/"))])]
                .filter(Boolean);
              await sandbox.runCommand({ cmd: "mkdir", args: ["-p", ...dirs] });
              if (fileEntries.length > 0) await sandbox.writeFiles(fileEntries);
              if (reused && deleted.length > 0) {
                await sandbox.runCommand({ cmd: "rm", args: ["-f", "--", ...deleted] });
              }

              // Dependencies only change when package.json does.
              if (!reused || "package.json" in changed) {
                send({ type: "status", message: "Installing dependencies..." });
                const installResult = await sandbox.runCommand({ cmd: "npm", args: ["install"] });
                if (installResult.exitCode !== 0) {
                  throw new Error("npm install failed");
                }
              }

              // A running Astro dev server hot-reloads the new files; only start it
              // on a fresh sandbox or if it has died.
              if (!reused || !(await isDevServerUp(sandbox))) {
                send({ type: "status", message: "Starting the dev server..." });
                await sandbox.runCommand({ cmd: "npm", args: ["run", "dev"], detached: true });

                // Wait for server to start - Astro typically takes 5-10 seconds
                await new Promise((resolve) => setTimeout(resolve, 8000));
              }

              sandboxUrl = sandbox.domain(ASTRO_PORT);
              console.log("Sandbox ready:", sandboxUrl);

              // Remember the new sandbox so the next message reuses it
              if (existingRepo && !reused) {
                await updateSandboxId(sessionId, sandboxId).catch((err) =>
                  console.error("Failed to save sandbox id:", err)
                );
              }

              // --- 3. GitHub: make sure a repo exists now (so the response can
              // link it), and push the changes after the response.
              const userPrompt = String(messages[messages.length - 1]?.content || "Website");
              try {
                if (!repo) {
                  send({ type: "status", message: "Creating GitHub repository..." });
                  const created = await createUserRepo(userPrompt, sessionId);
                  await createRepositoryRecord(sessionId, created.name, created.htmlUrl, userPrompt, sandboxId);
                  repo = { repoName: created.name, repoUrl: created.htmlUrl, isNew: true };
                  console.log(`[AutoSync] Repository created: ${created.htmlUrl}`);
                }
              } catch (repoError) {
                console.error("[AutoSync] Failed to create GitHub repository:", repoError);
              }

              if (repo) {
                const { repoName, isNew } = repo;
                // First commit: the whole project. Later commits: only what changed.
                // Config files always come from the templates, so they're left out of updates.
                const filesToPush = isNew
                  ? mergeWithTemplates(projectFiles, userPrompt)
                  : Object.fromEntries(Object.entries(changed).filter(([p]) => !TEMPLATE_OWNED_PATHS.includes(p)));
                const pathsToDelete = isNew ? [] : deleted.filter((p) => !TEMPLATE_OWNED_PATHS.includes(p));

                if (Object.keys(filesToPush).length > 0 || pathsToDelete.length > 0) {
                  syncRequestedAt = new Date().toISOString();
                  pendingSync = async () => {
                    try {
                      await pushFilesToRepo(
                        repoName,
                        filesToPush,
                        isNew ? "Initial commit from AI Website Builder" : `Update: ${userPrompt.substring(0, 50)}`,
                        pathsToDelete
                      );
                      await updateLastSync(sessionId);
                      console.log("[AutoSync] Successfully synced to GitHub");
                    } catch (syncError) {
                      console.error("[AutoSync] Failed to sync to GitHub:", syncError);
                    }
                  };
                }
              }
            }
          } catch (previewErr) {
            console.error("Failed to parse or create sandbox:", previewErr);
            previewError = "Something went wrong while updating the preview. Please try again.";
          }
        }

        send({
          type: "done",
          message: cleanAssistantMessage(message),
          sandboxUrl,
          sandboxId,
          repoUrl: repo?.repoUrl || null,
          repoName: repo?.repoName || null,
          files: projectFiles,
          previewError,
          syncRequestedAt,
        });
      } catch (error) {
        console.error("Chat API error:", error);
        const errorMessage = error instanceof Error ? error.message : "Unknown error";
        send({ type: "error", error: `Failed to process request: ${errorMessage}` });
      } finally {
        resolveSyncJob(pendingSync);
        try {
          controller.close();
        } catch {
          // Already closed by a disconnect
        }
      }
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "application/x-ndjson; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      "X-Accel-Buffering": "no",
    },
  });
}

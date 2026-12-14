import { NextRequest, NextResponse, after } from "next/server";
import Anthropic from "@anthropic-ai/sdk";
import { getOrCreateSessionId } from "@/lib/session";
import {
  getOrCreateSession,
  getRepositoryBySession,
  createRepositoryRecord,
  updateLastSync,
  updateSandboxId,
  saveChatTurn,
  createProjectVersion,
} from "@/lib/supabase";
import {
  ASTRO_PORT,
  getRunningSandbox,
  createPreviewSandbox,
  writeProjectFiles,
  installDependencies,
  isDevServerUp,
  startDevServer,
} from "@/lib/preview-sandbox";
import {
  type BuildRun,
  type MessageUsage,
  dailyCostLimitUsd,
  getSessionCostLast24h,
  toMessageUsage,
  recordAiRequest,
  recordBuildRun,
  recordSyncResult,
} from "@/lib/observability";
import { createUserRepo, pushFilesToRepo, mergeWithTemplates, TEMPLATE_OWNED_PATHS } from "@/lib/github-sync";

const anthropic = new Anthropic({
  apiKey: process.env.ANTHROPIC_API_KEY,
});

const CHAT_MODEL = "claude-sonnet-5-5";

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
      // Tokens and estimated cost of this reply (null if Claude wasn't called)
      usage: MessageUsage | null;
      // Set when a GitHub push was queued: the sync is done once the repo's
      // last_synced_at (see /api/sync-status) is at or after this time.
      syncRequestedAt: string | null;
    }
  | { type: "error"; error: string };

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

/**
 * Joins back-to-back messages from the same side (e.g. a reply followed by a
 * "Restored the site..." note) so the conversation alternates user/assistant.
 */
function mergeSameRoleTurns(
  messages: { role: "user" | "assistant"; content: string }[]
): { role: "user" | "assistant"; content: string }[] {
  const merged: { role: "user" | "assistant"; content: string }[] = [];
  for (const { role, content } of messages) {
    const last = merged[merged.length - 1];
    if (last && last.role === role) last.content += `\n\n${content}`;
    else merged.push({ role, content });
  }
  // The conversation must start with the user
  while (merged.length > 0 && merged[0].role !== "user") merged.shift();
  return merged;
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

  const lastMessage = messages[messages.length - 1];
  if (lastMessage?.role !== "user" || typeof lastMessage.content !== "string" || !lastMessage.content.trim()) {
    return NextResponse.json({ error: "The last message must be the user's" }, { status: 400 });
  }
  const userPrompt: string = lastMessage.content;
  const userMessageAt = new Date().toISOString();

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

  // --- Per-session spending cap (rolling 24 hours), so one session or a bot
  // can't run up the AI bill. If usage can't be read, don't block the user.
  try {
    const spent = await getSessionCostLast24h(sessionId);
    if (spent >= dailyCostLimitUsd()) {
      console.warn(`[Limit] Session ${sessionId.substring(0, 8)} hit the daily AI limit ($${spent.toFixed(2)})`);
      return NextResponse.json(
        { error: "You've reached today's AI usage limit. It resets within 24 hours.", code: "daily_limit" },
        { status: 429 }
      );
    }
  } catch (limitError) {
    console.error("[Limit] Could not check AI usage:", limitError);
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
      // Id of the saved reply, so the version row can link to it
      let assistantMessageId: string | null = null;

      // Observability: what this request did, how long each step took, and
      // what the Claude call used. Saved in `finally`, whatever happens.
      const requestStart = Date.now();
      const run: BuildRun = {
        id: crypto.randomUUID(),
        sessionId,
        messageId: null,
        prompt: userPrompt,
        status: "error",
        error: null,
        sandboxMode: null,
        filesChanged: 0,
        filesDeleted: 0,
        timings: {},
        syncStatus: null,
      };
      let aiCall: Omit<Parameters<typeof recordAiRequest>[0], "sessionId" | "buildRunId"> | null = null;
      let stepStart = Date.now();
      const stepMs = () => {
        const now = Date.now();
        const ms = now - stepStart;
        stepStart = now;
        return ms;
      };

      try {
        // The repo this response links to: the existing one, or one created below.
        let repo: { repoName: string; repoUrl: string; isNew: boolean } | null = existingRepo
          ? { repoName: existingRepo.repo_name, repoUrl: existingRepo.repo_url, isNew: false }
          : null;

        // --- 1. Ask Claude, streaming so we can report which file it is writing
        send({ type: "status", message: "Thinking..." });

        const claudeStart = Date.now();
        let ttftMs: number | null = null;
        const claudeStream = anthropic.messages.stream({
          model: CHAT_MODEL,
          max_tokens: 32000,
          system: [
            { type: "text", text: SYSTEM_PROMPT, cache_control: { type: "ephemeral" } },
            { type: "text", text: currentFilesPrompt(currentFiles) },
          ],
          messages: mergeSameRoleTurns(messages),
        });

        let streamedText = "";
        let announcedPaths = 0;
        let announcedWriting = false;
        for await (const event of claudeStream) {
          if (ttftMs === null && event.type === "content_block_delta") ttftMs = Date.now() - claudeStart;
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
        run.timings.claudeMs = Date.now() - claudeStart;
        aiCall = {
          model: CHAT_MODEL,
          stopReason: finalMessage.stop_reason,
          usage: finalMessage.usage,
          ttftMs,
          durationMs: run.timings.claudeMs,
        };
        // Until the JSON block says otherwise, this was a reply without site changes
        run.status = finalMessage.stop_reason === "max_tokens" ? "truncated" : "chat_only";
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
              run.filesChanged = changedPaths.length;
              run.filesDeleted = deleted.length;

              // Reuse this session's sandbox if it's still running; otherwise create one.
              send({ type: "status", message: "Preparing preview..." });
              stepMs();
              const reused = await getRunningSandbox(existingRepo?.sandbox_id);
              if (!reused) send({ type: "status", message: "Starting a new preview sandbox..." });
              const sandbox = reused ?? (await createPreviewSandbox());
              run.sandboxMode = reused ? "reused" : "created";
              run.timings.sandboxMs = stepMs();

              // Sandbox is identified by name, not id
              sandboxId = sandbox.name;
              console.log(reused ? "Reusing sandbox:" : "Sandbox created with name:", sandboxId);

              // A reused sandbox already has the other files; a new one needs all of them.
              const toWrite = reused ? changed : projectFiles;
              const fileCount = Object.keys(toWrite).length;
              send({ type: "status", message: `Updating ${fileCount} file${fileCount === 1 ? "" : "s"}...` });
              await writeProjectFiles(sandbox, toWrite);
              if (reused && deleted.length > 0) {
                await sandbox.runCommand({ cmd: "rm", args: ["-f", "--", ...deleted] });
              }
              run.timings.writeMs = stepMs();

              // Dependencies only change when package.json does.
              if (!reused || "package.json" in changed) {
                send({ type: "status", message: "Installing dependencies..." });
                await installDependencies(sandbox);
                run.timings.installMs = stepMs();
              }

              // A running Astro dev server hot-reloads the new files; only start it
              // on a fresh sandbox or if it has died.
              stepMs();
              if (!reused || !(await isDevServerUp(sandbox))) {
                send({ type: "status", message: "Starting the dev server..." });
                await startDevServer(sandbox);
                run.timings.devServerMs = stepMs();
              }

              sandboxUrl = sandbox.domain(ASTRO_PORT);
              run.status = "success";
              console.log("Sandbox ready:", sandboxUrl);

              // Remember the new sandbox so the next message reuses it
              if (existingRepo && !reused) {
                await updateSandboxId(sessionId, sandboxId).catch((err) =>
                  console.error("Failed to save sandbox id:", err)
                );
              }

              // --- 3. GitHub: make sure a repo exists now (so the response can
              // link it), and push the changes after the response.
              try {
                if (!repo) {
                  stepMs();
                  send({ type: "status", message: "Creating GitHub repository..." });
                  const created = await createUserRepo(userPrompt, sessionId);
                  await createRepositoryRecord(sessionId, created.name, created.htmlUrl, userPrompt, sandboxId);
                  repo = { repoName: created.name, repoUrl: created.htmlUrl, isNew: true };
                  run.timings.repoMs = stepMs();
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
                  const summary = cleanAssistantMessage(message).substring(0, 500) || null;
                  pendingSync = async () => {
                    const syncStart = Date.now();
                    let synced = false;
                    try {
                      const commitSha = await pushFilesToRepo(
                        repoName,
                        filesToPush,
                        isNew ? "Initial commit from AI Website Builder" : `Update: ${userPrompt.substring(0, 50)}`,
                        pathsToDelete
                      );
                      // Record the version before marking the sync done, so once the
                      // browser sees "Saved", the version is already in the history.
                      await createProjectVersion({
                        sessionId,
                        repoName,
                        commitSha,
                        messageId: assistantMessageId,
                        prompt: userPrompt,
                        summary,
                        filesChanged: Object.keys(filesToPush),
                        filesDeleted: pathsToDelete,
                      }).catch((err) => console.error("[AutoSync] Failed to record version:", err));
                      await updateLastSync(sessionId);
                      synced = true;
                      console.log("[AutoSync] Successfully synced to GitHub");
                    } catch (syncError) {
                      console.error("[AutoSync] Failed to sync to GitHub:", syncError);
                    }
                    await recordSyncResult(run.id, synced, Date.now() - syncStart).catch((err) =>
                      console.error("[Observability] Failed to record sync result:", err)
                    );
                  };
                }
              }
            }
          } catch (previewErr) {
            console.error("Failed to parse or create sandbox:", previewErr);
            run.status = "preview_error";
            run.error = previewErr instanceof Error ? previewErr.message : String(previewErr);
            previewError = "Something went wrong while updating the preview. Please try again.";
          }
        }

        // What the user sees, and what gets saved: the reply plus any preview problem
        const replyText = cleanAssistantMessage(message) || "Done.";
        const displayMessage = previewError ? `${replyText}\n\n⚠️ ${previewError}` : replyText;

        try {
          assistantMessageId = await saveChatTurn(
            sessionId,
            { content: userPrompt, createdAt: userMessageAt },
            { content: displayMessage, createdAt: new Date().toISOString() }
          );
        } catch (saveError) {
          // The chat still works; it just won't survive a refresh.
          console.error("Failed to save chat turn:", saveError);
        }

        send({
          type: "done",
          message: displayMessage,
          sandboxUrl,
          sandboxId,
          repoUrl: repo?.repoUrl || null,
          repoName: repo?.repoName || null,
          files: projectFiles,
          previewError,
          usage: aiCall ? toMessageUsage(aiCall.model, aiCall.usage, aiCall.durationMs) : null,
          syncRequestedAt,
        });
      } catch (error) {
        console.error("Chat API error:", error);
        const errorMessage = error instanceof Error ? error.message : "Unknown error";
        run.status = "error";
        run.error = errorMessage;
        send({ type: "error", error: `Failed to process request: ${errorMessage}` });
      } finally {
        // Save the build run before the sync starts, since the sync updates it.
        // The browser already has its "done" event, so this doesn't delay it.
        run.timings.totalMs = Date.now() - requestStart;
        run.syncStatus = pendingSync ? "pending" : null;
        run.messageId = assistantMessageId;
        try {
          await recordBuildRun(run);
          if (aiCall) await recordAiRequest({ ...aiCall, sessionId, buildRunId: run.id });
        } catch (observabilityError) {
          console.error("[Observability] Failed to record request:", observabilityError);
          // Usage still counts toward the daily limit even if the run row failed
          if (aiCall) {
            await recordAiRequest({ ...aiCall, sessionId, buildRunId: null }).catch(() => {});
          }
        }
        console.log(
          `[Build] ${run.status} in ${run.timings.totalMs}ms` +
            (aiCall ? ` | ${aiCall.usage.input_tokens} in / ${aiCall.usage.output_tokens} out tokens` : "")
        );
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

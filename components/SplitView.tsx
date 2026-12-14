"use client";

import { useState, useRef, useEffect } from "react";

interface MessageUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd: number;
  durationMs: number | null;
}

interface Message {
  role: "user" | "assistant";
  content: string;
  // Tokens and estimated cost of an assistant reply
  usage?: MessageUsage | null;
}

/** 26799 -> "26.8k", 709 -> "709" */
function formatTokens(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);
}

/** Cost with enough precision to be meaningful for cents and fractions of cents */
function formatCost(usd: number): string {
  return usd >= 1 ? `$${usd.toFixed(2)}` : `$${usd.toFixed(3)}`;
}

interface Version {
  id: string;
  commitSha: string;
  prompt: string;
  summary: string | null;
  filesChanged: string[];
  filesDeleted: string[];
  createdAt: string;
  commitUrl: string | null;
}

// Keeping the preview alive: the page checks the sandbox once a minute, and
// while the user is active it extends the sandbox every 5 minutes. Once they've
// been idle this long, extensions stop and the sandbox shuts itself down.
const HEARTBEAT_EVERY_MS = 60 * 1000;
const EXTEND_EVERY_MS = 5 * 60 * 1000;
const IDLE_AFTER_MS = 10 * 60 * 1000;
// The cursor resting over the preview counts as activity (scrolling inside the
// preview can't be seen from here), but only for this long without other input.
const HOVER_ACTIVE_MAX_MS = 30 * 60 * 1000;

/** "just now", "12 min ago", "3 h ago", or a date */
function timeAgo(iso: string): string {
  const seconds = Math.round((Date.now() - new Date(iso).getTime()) / 1000);
  if (seconds < 60) return "just now";
  if (seconds < 3600) return `${Math.floor(seconds / 60)} min ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)} h ago`;
  return new Date(iso).toLocaleDateString([], { month: "short", day: "numeric" });
}

export default function SplitView() {
  const [messages, setMessages] = useState<Message[]>([]);
  const [input, setInput] = useState("");
  const [isLoading, setIsLoading] = useState(false);
  // True while the saved chat and files are being loaded on page open
  const [isRestoring, setIsRestoring] = useState(true);
  const [restoreError, setRestoreError] = useState<string | null>(null);
  // Restarting a paused preview after the page loads
  const [isWaking, setIsWaking] = useState(false);
  const [wakeError, setWakeError] = useState<string | null>(null);
  const wakePromise = useRef<Promise<void> | null>(null);
  const lastActivity = useRef(Date.now());
  const lastExtend = useRef(Date.now());
  const pointerOverPreview = useRef(false);
  const isLoadingRef = useRef(false);

  // Version history panel
  const [versions, setVersions] = useState<Version[]>([]);
  const [isHistoryOpen, setIsHistoryOpen] = useState(false);
  const [historyError, setHistoryError] = useState<string | null>(null);
  // Restoring a version: which row is asking "are you sure", and which is running
  const [confirmRestoreId, setConfirmRestoreId] = useState<string | null>(null);
  const [restoringId, setRestoringId] = useState<string | null>(null);
  const [restoreFailure, setRestoreFailure] = useState<string | null>(null);
  const [sandboxUrl, setSandboxUrl] = useState<string | null>(null);
  const [previewContent, setPreviewContent] = useState<string>("");
  const [sandboxId, setSandboxId] = useState<string | null>(null);
  const [loadingMessage, setLoadingMessage] = useState("Thinking...");
  const [lastPrompt, setLastPrompt] = useState<string>("");
  // Current project files (path -> content). Sent with each message so Claude
  // only has to return the files it changes.
  const [projectFiles, setProjectFiles] = useState<Record<string, string>>({});
  const [previewVersion, setPreviewVersion] = useState(0);

  // GitHub sync status for the repo card
  const [syncState, setSyncState] = useState<"idle" | "syncing" | "synced" | "failed">("idle");
  const [lastSyncedAt, setLastSyncedAt] = useState<string | null>(null);
  const syncWatchId = useRef(0);

  // Auto-synced GitHub repo state
  const [autoSyncedRepo, setAutoSyncedRepo] = useState<{
    repoUrl: string;
    repoName: string;
  } | null>(null);

  // GitHub export state (manual export for tech users)
  const [isExporting, setIsExporting] = useState(false);
  const [exportResult, setExportResult] = useState<{
    repoUrl: string;
    templateUrl: string;
    forkUrl: string;
    repoName: string;
  } | null>(null);
  const [exportHistory, setExportHistory] = useState<Array<{
    repoName: string;
    repoUrl: string;
    timestamp: string;
  }>>([]);
  const [isSidebarOpen, setIsSidebarOpen] = useState(false);

  const messagesEndRef = useRef<HTMLDivElement>(null);

  // Total tokens and estimated cost of the replies in this chat
  const chatUsageTotal = messages.reduce<{ tokens: number; costUsd: number } | null>((total, m) => {
    if (!m.usage) return total;
    return {
      tokens: (total?.tokens ?? 0) + m.usage.inputTokens + m.usage.outputTokens,
      costUsd: (total?.costUsd ?? 0) + m.usage.costUsd,
    };
  }, null);

  // Debug: Monitor sandboxId changes
  useEffect(() => {
    console.log("🔍 sandboxId state changed:", sandboxId);
  }, [sandboxId]);

  const loadHistory = async () => {
    try {
      const res = await fetch("/api/history", { cache: "no-store" });
      if (!res.ok) throw new Error(`History failed (${res.status})`);
      const data = await res.json();
      setVersions(data.versions ?? []);
      setHistoryError(null);
    } catch (error) {
      console.error("Failed to load history:", error);
      setHistoryError("Couldn't load the history. Try again in a moment.");
    }
  };

  /**
   * Restores the site to an earlier version: GitHub gets a new commit matching
   * it, the preview updates, and Claude's next edit starts from those files.
   */
  const handleRestore = async (version: Version) => {
    if (isLoading || restoringId) return;
    setConfirmRestoreId(null);
    setRestoreFailure(null);
    setRestoringId(version.id);
    setLoadingMessage("Restoring your site...");
    setIsLoading(true);

    try {
      // A preview that's starting up would otherwise race with the restore
      if (wakePromise.current) await wakePromise.current;

      const res = await fetch("/api/restore", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ versionId: version.id }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `Restore failed (${res.status})`);

      setProjectFiles(data.files ?? {});
      setMessages((prev) => [
        ...prev,
        { role: "assistant", content: data.previewError ? `${data.note}\n\n⚠️ ${data.previewError}` : data.note },
      ]);
      if (data.sandboxUrl) {
        lastExtend.current = Date.now();
        setSandboxUrl(data.sandboxUrl);
        setSandboxId(data.sandboxId);
        setPreviewVersion((v) => v + 1);
      } else {
        setSandboxUrl(null);
        setSandboxId(null);
      }
      if (data.lastSyncedAt) {
        syncWatchId.current++; // stop any older "Syncing..." watcher
        setLastSyncedAt(data.lastSyncedAt);
        setSyncState("synced");
      }
      await loadHistory();
    } catch (error) {
      console.error("Restore failed:", error);
      setRestoreFailure(error instanceof Error ? error.message : "Couldn't restore this version.");
    } finally {
      setRestoringId(null);
      setIsLoading(false);
    }
  };

  /**
   * Starts a new preview sandbox for a site whose sandbox has shut down.
   * Messages sent meanwhile wait for it (see handleSend), so they reuse this
   * sandbox instead of starting a second one.
   */
  const wakePreview = () => {
    setIsWaking(true);
    setWakeError(null);
    wakePromise.current = (async () => {
      try {
        const res = await fetch("/api/preview/wake", { method: "POST" });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || `Wake failed (${res.status})`);
        if (data.sandboxUrl) {
          lastExtend.current = Date.now();
          setSandboxUrl(data.sandboxUrl);
          setSandboxId(data.sandboxId);
          setPreviewVersion((v) => v + 1);
        }
      } catch (error) {
        console.error("Failed to wake preview:", error);
        setWakeError("Couldn't start the preview. Send your next change and it will start then.");
      } finally {
        setIsWaking(false);
        wakePromise.current = null;
      }
    })();
  };

  // Pick up where this session left off: chat, files, repo and (if it's still
  // running) the preview.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch("/api/project", { cache: "no-store" });
        if (!res.ok) throw new Error(`Failed to load your project (${res.status})`);
        const data = await res.json();
        if (cancelled) return;

        setMessages(data.messages ?? []);
        setProjectFiles(data.files ?? {});
        if (data.repo) {
          setAutoSyncedRepo(data.repo);
          loadHistory();
        }
        if (data.lastSyncedAt) {
          setLastSyncedAt(data.lastSyncedAt);
          setSyncState("synced");
        }
        if (data.sandboxUrl) {
          setSandboxUrl(data.sandboxUrl);
          setSandboxId(data.sandboxId);
        } else if (data.repo && Object.keys(data.files ?? {}).length > 0) {
          // The site exists but its sandbox has shut down: start it again now
          wakePreview();
        }
        if (data.filesError) setRestoreError(data.filesError);
      } catch (error) {
        console.error("Restore failed:", error);
        if (!cancelled) setRestoreError("Couldn't load your previous work. You can still start chatting.");
      } finally {
        if (!cancelled) setIsRestoring(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    isLoadingRef.current = isLoading;
  }, [isLoading]);

  // Any input in the page (or clicking into the preview, which blurs this
  // window) counts as the user being active.
  useEffect(() => {
    const markActive = () => {
      lastActivity.current = Date.now();
    };
    const events = ["mousemove", "keydown", "pointerdown", "wheel", "blur"] as const;
    events.forEach((name) => window.addEventListener(name, markActive, { passive: true }));
    return () => events.forEach((name) => window.removeEventListener(name, markActive));
  }, []);

  // While a preview is showing: keep its sandbox alive while the user is
  // active, and switch to "Preview is paused" as soon as it stops, instead of
  // leaving Vercel's "sandbox was stopped" page in the frame.
  useEffect(() => {
    if (!sandboxUrl) return;
    let cancelled = false;

    const check = async () => {
      // A chat request in progress manages the sandbox itself
      if (document.visibilityState !== "visible" || isLoadingRef.current) return;
      const now = Date.now();
      const idleFor = now - lastActivity.current;
      const active = idleFor < IDLE_AFTER_MS || (pointerOverPreview.current && idleFor < HOVER_ACTIVE_MAX_MS);
      const extend = active && now - lastExtend.current >= EXTEND_EVERY_MS;

      try {
        const res = await fetch("/api/preview/heartbeat", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ extend }),
        });
        if (!res.ok || cancelled || isLoadingRef.current) return;
        const data = await res.json();
        if (extend) lastExtend.current = now;
        if (data.running === false) {
          setSandboxUrl(null);
          setSandboxId(null);
        }
      } catch {
        // Network hiccup: try again next time
      }
    };

    const timer = setInterval(check, HEARTBEAT_EVERY_MS);
    // Coming back to the tab: check right away (and count it as activity)
    const onVisible = () => {
      if (document.visibilityState === "visible") {
        lastActivity.current = Date.now();
        check();
      }
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      cancelled = true;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [sandboxUrl]);

  const scrollToBottom = () => {
    messagesEndRef.current?.scrollIntoView({ behavior: "smooth" });
  };

  useEffect(() => {
    scrollToBottom();
  }, [messages]);

  /**
   * Polls /api/sync-status until the repo's last sync time reaches
   * `requestedAt` (the push finished), or gives up after about a minute.
   * A newer call supersedes an older one.
   */
  const watchSync = async (requestedAt: string) => {
    const watchId = ++syncWatchId.current;
    setSyncState("syncing");
    const target = new Date(requestedAt).getTime();

    for (let attempt = 0; attempt < 30; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 2000));
      if (watchId !== syncWatchId.current) return;
      try {
        const res = await fetch("/api/sync-status", { cache: "no-store" });
        const { lastSyncedAt: synced } = await res.json();
        if (synced && new Date(synced).getTime() >= target) {
          if (watchId !== syncWatchId.current) return;
          setLastSyncedAt(synced);
          setSyncState("synced");
          loadHistory();
          return;
        }
      } catch {
        // Network hiccup: keep polling
      }
    }
    if (watchId === syncWatchId.current) setSyncState("failed");
  };

  /**
   * Reads the NDJSON stream from /api/chat: "status" events update the loading
   * text, and the final "done" event carries the full result.
   */
  const readChatStream = async (response: Response) => {
    if (!response.body) throw new Error("Empty response from server");
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      let newline;
      while ((newline = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (!line) continue;

        const event = JSON.parse(line);
        if (event.type === "status") {
          setLoadingMessage(event.message);
        } else if (event.type === "error") {
          throw new Error(event.error);
        } else if (event.type === "done") {
          return event;
        }
      }
    }
    throw new Error("The connection closed before the response finished");
  };

  const handleSend = async () => {
    if (!input.trim() || isLoading || isRestoring) return;

    const userMessage: Message = { role: "user", content: input };
    setMessages((prev) => [...prev, userMessage]);
    setLastPrompt(input); // Save prompt for export
    setInput("");
    setLoadingMessage("Thinking...");
    setIsLoading(true);
    setExportResult(null); // Clear previous export result

    try {
      if (wakePromise.current) {
        setLoadingMessage("Waiting for the preview to start...");
        await wakePromise.current;
        setLoadingMessage("Thinking...");
      }

      const response = await fetch("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          messages: [...messages, userMessage].map(({ role, content }) => ({ role, content })),
          files: projectFiles,
        }),
      });

      if (!response.ok) {
        const errorData = await response.json().catch(() => ({ error: "Unknown error" }));
        if (errorData.code === "daily_limit") {
          // Not a bug: show the limit message on its own
          setMessages((prev) => [...prev, { role: "assistant", content: `⏳ ${errorData.error}` }]);
          return;
        }
        throw new Error(errorData.error || `API error: ${response.status}`);
      }

      const data = await readChatStream(response);
      console.log("Chat response:", { ...data, files: Object.keys(data.files || {}) });

      if (data.files) {
        setProjectFiles(data.files);
      }

      // The server already appends any preview problem to the message
      const assistantMessage: Message = { role: "assistant", content: data.message, usage: data.usage ?? null };
      setMessages((prev) => [...prev, assistantMessage]);

      // If response contains a sandbox URL, update the preview
      if (data.sandboxUrl) {
        console.log("Setting sandboxUrl:", data.sandboxUrl);
        lastExtend.current = Date.now();
        setSandboxUrl(data.sandboxUrl);
        setPreviewVersion((v) => v + 1);
      }

      // If response contains sandbox ID, store it
      if (data.sandboxId) {
        console.log("✅ Received sandboxId:", data.sandboxId);
        setSandboxId(data.sandboxId);
        console.log("✅ State should now have sandboxId");
      } else {
        console.log("❌ No sandboxId in response");
      }

      // If response contains auto-synced repo info, store it
      if (data.repoUrl && data.repoName) {
        console.log("✅ Received auto-synced repo:", data.repoUrl);
        setAutoSyncedRepo({
          repoUrl: data.repoUrl,
          repoName: data.repoName,
        });
      }

      // A GitHub push was queued: show "Syncing..." until it lands
      if (data.syncRequestedAt) {
        watchSync(data.syncRequestedAt);
      }

      // If response contains preview content, update it
      if (data.previewContent) {
        setPreviewContent(data.previewContent);
      }
    } catch (error) {
      console.error("Error:", error);
      const errorMessage = error instanceof Error ? error.message : "Unknown error";
      setMessages((prev) => [
        ...prev,
        {
          role: "assistant",
          content: `Sorry, I encountered an error: ${errorMessage}\n\nPlease check the browser console for more details.`,
        },
      ]);
    } finally {
      setIsLoading(false);
    }
  };

  const handleKeyPress = (e: React.KeyboardEvent) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      handleSend();
    }
  };

  // Export to GitHub using GitHub App (no user auth needed)
  const handleExport = async () => {
    if (!sandboxId || isExporting) return;

    setIsExporting(true);
    setExportResult(null);

    try {
      // Fetch files from the sandbox via chat API response
      // In a real implementation, we'd need to get the actual files from the sandbox
      // For now, we'll use an empty files object and let the backend use templates
      const response = await fetch("/api/export/github", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          files: {}, // Files will come from sandbox - would need implementation to fetch them
          prompt: lastPrompt,
        }),
      });

      if (!response.ok) {
        const errorData = await response.json().catch(() => ({ error: "Unknown error" }));
        throw new Error(errorData.error || `API error: ${response.status}`);
      }

      const data = await response.json();

      setExportResult({
        repoUrl: data.repoUrl,
        templateUrl: data.templateUrl,
        forkUrl: data.forkUrl,
        repoName: data.repoName,
      });

      // Add to export history
      const newExport = {
        repoName: data.repoName,
        repoUrl: data.repoUrl,
        timestamp: new Date().toLocaleString(),
      };
      setExportHistory((prev) => [newExport, ...prev]);

      setMessages((prev) => [
        ...prev,
        {
          role: "assistant",
          content: `✅ Successfully exported to GitHub!\n\nRepository: ${data.repoName}\n\n📦 Use the links below to access your exported project.`,
        },
      ]);
    } catch (error) {
      console.error("Error exporting:", error);
      const errorMessage = error instanceof Error ? error.message : "Unknown error";
      setMessages((prev) => [
        ...prev,
        {
          role: "assistant",
          content: `❌ Failed to export: ${errorMessage}`,
        },
      ]);
    } finally {
      setIsExporting(false);
    }
  };

  return (
    <div className="h-screen flex overflow-hidden bg-gradient-to-br from-slate-950 via-slate-900 to-slate-950">
      {/* COMMENTED OUT: Export History Sidebar (for manual exports) */}
      {/* TODO: Enable based on user type/preference in the future */}
      {/* <div className={`${isSidebarOpen ? 'w-64' : 'w-0'} transition-all duration-300 overflow-hidden bg-slate-900/50 backdrop-blur-sm border-r border-slate-700/50`}>
        {isSidebarOpen && (
          <div className="h-full flex flex-col">
            <div className="px-4 py-4 border-b border-slate-700/50">
              <div className="flex items-center justify-between">
                <h3 className="text-lg font-semibold text-white">Export History</h3>
                <button
                  onClick={() => setIsSidebarOpen(false)}
                  className="text-slate-400 hover:text-white transition-colors"
                >
                  <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                  </svg>
                </button>
              </div>
            </div>
            <div className="flex-1 overflow-y-auto p-4 space-y-3">
              {exportHistory.length === 0 ? (
                <div className="text-center py-8 text-slate-500 text-sm">
                  No exports yet
                </div>
              ) : (
                exportHistory.map((exp, idx) => (
                  <div key={idx} className="bg-slate-800/50 rounded-lg p-3 border border-slate-700/50">
                    <div className="flex items-center gap-2 mb-2">
                      <svg className="w-4 h-4 text-green-500" fill="currentColor" viewBox="0 0 24 24">
                        <path d="M12 0c-6.626 0-12 5.373-12 12 0 5.302 3.438 9.8 8.207 11.387.599.111.793-.261.793-.577v-2.234c-3.338.726-4.033-1.416-4.033-1.416-.546-1.387-1.333-1.756-1.333-1.756-1.089-.745.083-.729.083-.729 1.205.084 1.839 1.237 1.839 1.237 1.07 1.834 2.807 1.304 3.492.997.107-.775.418-1.305.762-1.604-2.665-.305-5.467-1.334-5.467-5.931 0-1.311.469-2.381 1.236-3.221-.124-.303-.535-1.524.117-3.176 0 0 1.008-.322 3.301 1.23.957-.266 1.983-.399 3.003-.404 1.02.005 2.047.138 3.006.404 2.291-1.552 3.297-1.23 3.297-1.23.653 1.653.242 2.874.118 3.176.77.84 1.235 1.911 1.235 3.221 0 4.609-2.807 5.624-5.479 5.921.43.372.823 1.102.823 2.222v3.293c0 .319.192.694.801.576 4.765-1.589 8.199-6.086 8.199-11.386 0-6.627-5.373-12-12-12z"/>
                      </svg>
                      <span className="text-xs font-mono text-green-400 truncate">{exp.repoName}</span>
                    </div>
                    <div className="text-xs text-slate-500 space-y-1">
                      <div>{exp.timestamp}</div>
                      <a
                        href={exp.repoUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="text-blue-400 hover:text-blue-300 hover:underline truncate block"
                      >
                        View repo →
                      </a>
                    </div>
                  </div>
                ))
              )}
            </div>
          </div>
        )}
      </div> */}

      {/* Toggle Sidebar Button (when closed) */}
      {/* {!isSidebarOpen && exportHistory.length > 0 && (
        <button
          onClick={() => setIsSidebarOpen(true)}
          className="absolute left-0 top-1/2 -translate-y-1/2 bg-slate-800/90 hover:bg-slate-700/90 text-white p-2 rounded-r-lg border border-l-0 border-slate-700/50 transition-colors z-10"
        >
          <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5l7 7-7 7" />
          </svg>
        </button>
      )} */}

      {/* Left Panel - Chat */}
      <div className="w-1/2 relative flex flex-col border-r border-slate-800/50 backdrop-blur-xl">
          {/* Version history: a side nav that slides in over the chat */}
          {isHistoryOpen && (
            <div className="absolute inset-0 z-30 flex justify-start bg-slate-950/50 backdrop-blur-[1px]" onClick={() => setIsHistoryOpen(false)}>
              <div
                className="history-drawer w-[85%] max-w-sm h-full bg-slate-900 border-r border-slate-700/60 shadow-2xl flex flex-col"
                onClick={(e) => e.stopPropagation()}
              >
                <div className="px-5 py-4 border-b border-slate-700/60 flex items-center justify-between">
                  <div>
                    <h3 className="text-base font-semibold text-white">Version history</h3>
                    <p className="text-xs text-slate-400 mt-0.5">Every change saved to GitHub, newest first</p>
                  </div>
                  <button
                    onClick={() => setIsHistoryOpen(false)}
                    className="text-slate-400 hover:text-white transition-colors"
                    aria-label="Close history"
                  >
                    <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                    </svg>
                  </button>
                </div>

                <div className="flex-1 overflow-y-auto p-4 space-y-3">
                  {restoreFailure && (
                    <p className="text-sm text-amber-400 bg-amber-900/20 border border-amber-700/40 rounded-lg px-3 py-2">
                      {restoreFailure}
                    </p>
                  )}
                  {historyError ? (
                    <p className="text-sm text-amber-400">{historyError}</p>
                  ) : versions.length === 0 ? (
                    <p className="text-sm text-slate-400 text-center py-8">
                      No versions yet. Each change you make is saved here once it reaches GitHub.
                    </p>
                  ) : (
                    versions.map((version, index) => (
                      <div
                        key={version.id}
                        className={`rounded-lg p-3 border ${
                          index === 0 ? "border-purple-600/50 bg-purple-900/20" : "border-slate-700/50 bg-slate-800/40"
                        }`}
                      >
                        <div className="flex items-start justify-between gap-3">
                          <p className="text-sm text-slate-100 line-clamp-2">{version.prompt}</p>
                          {index === 0 && (
                            <span className="flex-shrink-0 text-[10px] font-semibold uppercase tracking-wide text-purple-300 bg-purple-800/40 rounded px-1.5 py-0.5">
                              Current
                            </span>
                          )}
                        </div>
                        <div className="mt-2 flex items-center justify-between text-xs text-slate-400">
                          <span title={new Date(version.createdAt).toLocaleString()}>
                            {timeAgo(version.createdAt)} · {version.filesChanged.length} file
                            {version.filesChanged.length === 1 ? "" : "s"} changed
                            {version.filesDeleted.length > 0 && ` · ${version.filesDeleted.length} deleted`}
                          </span>
                          {version.commitUrl && (
                            <a
                              href={version.commitUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="text-purple-300 hover:text-purple-100 hover:underline"
                            >
                              View changes →
                            </a>
                          )}
                        </div>

                        {index > 0 &&
                          (confirmRestoreId === version.id ? (
                            <div className="mt-3 rounded-md bg-slate-950/60 border border-slate-700/60 p-2.5">
                              <p className="text-xs text-slate-300">
                                Restore your site to this version? Later changes stay in the history, so you can undo
                                this.
                              </p>
                              <div className="mt-2 flex gap-2">
                                <button
                                  onClick={() => handleRestore(version)}
                                  className="text-xs font-medium bg-purple-600 hover:bg-purple-500 text-white rounded px-3 py-1 transition-colors"
                                >
                                  Restore
                                </button>
                                <button
                                  onClick={() => setConfirmRestoreId(null)}
                                  className="text-xs text-slate-400 hover:text-white rounded px-3 py-1 transition-colors"
                                >
                                  Cancel
                                </button>
                              </div>
                            </div>
                          ) : (
                            <button
                              onClick={() => setConfirmRestoreId(version.id)}
                              disabled={isLoading || !!restoringId || syncState === "syncing"}
                              title={
                                syncState === "syncing"
                                  ? "Wait for the latest change to finish saving"
                                  : isLoading
                                    ? "Wait for the current request to finish"
                                    : undefined
                              }
                              className="mt-2 flex items-center gap-1.5 text-xs text-slate-300 hover:text-white disabled:text-slate-600 disabled:cursor-not-allowed transition-colors"
                            >
                              {restoringId === version.id ? (
                                <>
                                  <span className="w-3 h-3 border-2 border-slate-500 border-t-white rounded-full animate-spin" />
                                  Restoring...
                                </>
                              ) : (
                                <>
                                  <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M3 10h10a5 5 0 015 5v2M3 10l5-5M3 10l5 5" />
                                  </svg>
                                  Restore this version
                                </>
                              )}
                            </button>
                          ))}
                      </div>
                    ))
                  )}
                </div>
              </div>
            </div>
          )}

        {/* Header */}
        <div className="bg-gradient-to-r from-slate-900/80 to-slate-800/80 backdrop-blur-sm px-8 py-6 border-b border-slate-700/50 shadow-lg">
          <div className="flex items-center gap-3 mb-2">
            <div className="w-3 h-3 bg-emerald-500 rounded-full animate-pulse shadow-lg shadow-emerald-500/50"></div>
            <h1 className="text-3xl font-bold bg-gradient-to-r from-white via-slate-100 to-slate-300 bg-clip-text text-transparent">
              AI Assistant
            </h1>
          </div>
          <p className="text-slate-400 text-sm ml-6 mb-4">
            Powered by Claude AI
            {chatUsageTotal && (
              <span
                className="ml-3 text-xs text-slate-500"
                title="Estimated from list prices; the Anthropic Console shows the exact bill"
              >
                · This chat: {formatTokens(chatUsageTotal.tokens)} tokens · {formatCost(chatUsageTotal.costUsd)}
              </span>
            )}
          </p>

          {/* Auto-Synced GitHub Repo */}
          {autoSyncedRepo && (
            <div className="mt-3 bg-gradient-to-br from-purple-900/20 to-purple-800/10 rounded-lg p-3 border border-purple-700/30">
              <div className="flex items-center gap-2 mb-2">
                <div
                  className={`w-2 h-2 rounded-full ${
                    syncState === "syncing"
                      ? "bg-purple-500 animate-pulse"
                      : syncState === "failed"
                        ? "bg-amber-500"
                        : "bg-green-500"
                  }`}
                ></div>
                <h4 className="text-xs font-semibold text-purple-300">
                  {syncState === "syncing"
                    ? "Syncing to GitHub..."
                    : syncState === "failed"
                      ? "GitHub sync didn't finish"
                      : "Saved to GitHub"}
                </h4>
              </div>
              <div className="flex items-center gap-2">
                <svg className="w-4 h-4 text-purple-400 flex-shrink-0" fill="currentColor" viewBox="0 0 24 24">
                  <path d="M12 0c-6.626 0-12 5.373-12 12 0 5.302 3.438 9.8 8.207 11.387.599.111.793-.261.793-.577v-2.234c-3.338.726-4.033-1.416-4.033-1.416-.546-1.387-1.333-1.756-1.333-1.756-1.089-.745.083-.729.083-.729 1.205.084 1.839 1.237 1.839 1.237 1.07 1.834 2.807 1.304 3.492.997.107-.775.418-1.305.762-1.604-2.665-.305-5.467-1.334-5.467-5.931 0-1.311.469-2.381 1.236-3.221-.124-.303-.535-1.524.117-3.176 0 0 1.008-.322 3.301 1.23.957-.266 1.983-.399 3.003-.404 1.02.005 2.047.138 3.006.404 2.291-1.552 3.297-1.23 3.297-1.23.653 1.653.242 2.874.118 3.176.77.84 1.235 1.911 1.235 3.221 0 4.609-2.807 5.624-5.479 5.921.43.372.823 1.102.823 2.222v3.293c0 .319.192.694.801.576 4.765-1.589 8.199-6.086 8.199-11.386 0-6.627-5.373-12-12-12z"/>
                </svg>
                <a
                  href={autoSyncedRepo.repoUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-xs font-mono text-purple-300 hover:text-purple-200 hover:underline truncate"
                >
                  {autoSyncedRepo.repoName}
                </a>
              </div>
              <p className="text-[10px] text-slate-500 mt-2">
                {syncState === "syncing"
                  ? "Saving your latest change..."
                  : syncState === "failed"
                    ? "Your latest change may not have reached GitHub. Check the repo."
                    : syncState === "synced" && lastSyncedAt
                      ? `Last saved ${new Date(lastSyncedAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}`
                      : "Changes are saved to GitHub automatically"}
              </p>
              <button
                onClick={() => {
                  setIsHistoryOpen(true);
                  loadHistory();
                }}
                className="mt-2 w-full flex items-center justify-between text-xs text-purple-300 hover:text-purple-100 bg-purple-900/30 hover:bg-purple-900/50 rounded-md px-2 py-1.5 transition-colors"
              >
                <span className="flex items-center gap-1.5">
                  <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z" />
                  </svg>
                  History
                </span>
                <span className="text-purple-400">
                  {versions.length} version{versions.length === 1 ? "" : "s"} →
                </span>
              </button>
            </div>
          )}

          {/* COMMENTED OUT: Manual Export Button (for tech users) */}
          {/* TODO: Enable based on user type/preference in the future */}
          {/* {sandboxUrl && (
            <div className="mt-3">
              <button
                onClick={handleExport}
                disabled={isExporting}
                className="w-full flex items-center justify-center gap-2 px-4 py-2.5 bg-gradient-to-r from-green-600 to-green-700 hover:from-green-700 hover:to-green-800 disabled:from-slate-800/50 disabled:to-slate-800/50 text-white disabled:text-slate-500 rounded-md font-medium text-sm transition-all duration-200 disabled:cursor-not-allowed shadow-md hover:shadow-green-500/25 disabled:shadow-none border border-green-500/50 disabled:border-slate-700/30"
              >
                {isExporting ? (
                  <>
                    <div className="w-4 h-4 border-2 border-white/30 border-t-white rounded-full animate-spin"></div>
                    <span>Creating repository...</span>
                  </>
                ) : (
                  <>
                    <svg className="w-4 h-4" fill="currentColor" viewBox="0 0 24 24">
                      <path d="M12 0c-6.626 0-12 5.373-12 12 0 5.302 3.438 9.8 8.207 11.387.599.111.793-.261.793-.577v-2.234c-3.338.726-4.033-1.416-4.033-1.416-.546-1.387-1.333-1.756-1.333-1.756-1.089-.745.083-.729.083-.729 1.205.084 1.839 1.237 1.839 1.237 1.07 1.834 2.807 1.304 3.492.997.107-.775.418-1.305.762-1.604-2.665-.305-5.467-1.334-5.467-5.931 0-1.311.469-2.381 1.236-3.221-.124-.303-.535-1.524.117-3.176 0 0 1.008-.322 3.301 1.23.957-.266 1.983-.399 3.003-.404 1.02.005 2.047.138 3.006.404 2.291-1.552 3.297-1.23 3.297-1.23.653 1.653.242 2.874.118 3.176.77.84 1.235 1.911 1.235 3.221 0 4.609-2.807 5.624-5.479 5.921.43.372.823 1.102.823 2.222v3.293c0 .319.192.694.801.576 4.765-1.589 8.199-6.086 8.199-11.386 0-6.627-5.373-12-12-12z"/>
                    </svg>
                    <span>Manual Export (Advanced)</span>
                  </>
                )}
              </button>
              <p className="text-[10px] text-slate-500 mt-1 text-center">
                No login required • Auto-deleted after 30 days
              </p> */}

              {/* Export Success Card */}
              {/* {exportResult && (
                <div className="mt-4 bg-gradient-to-br from-green-900/30 to-green-800/20 rounded-lg p-4 border border-green-700/50">
                  <div className="flex items-start gap-3 mb-3">
                    <svg className="w-5 h-5 text-green-400 mt-0.5 flex-shrink-0" fill="currentColor" viewBox="0 0 20 20">
                      <path fillRule="evenodd" d="M10 18a8 8 0 100-16 8 8 0 000 16zm3.707-9.293a1 1 0 00-1.414-1.414L9 10.586 7.707 9.293a1 1 0 00-1.414 1.414l2 2a1 1 0 001.414 0l4-4z" clipRule="evenodd" />
                    </svg>
                    <div className="flex-1">
                      <h4 className="text-sm font-semibold text-green-300 mb-1">Successfully Exported!</h4>
                      <p className="text-xs text-slate-400 mb-3">{exportResult.repoName}</p>
                      <div className="space-y-2">
                        <a
                          href={exportResult.repoUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="flex items-center gap-2 text-xs text-blue-400 hover:text-blue-300 hover:underline"
                        >
                          <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M10 6H6a2 2 0 00-2 2v10a2 2 0 002 2h10a2 2 0 002-2v-4M14 4h6m0 0v6m0-6L10 14" />
                          </svg>
                          Open Repository
                        </a>
                        <a
                          href={exportResult.templateUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="flex items-center gap-2 text-xs text-purple-400 hover:text-purple-300 hover:underline"
                        >
                          <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 16H6a2 2 0 01-2-2V6a2 2 0 012-2h8a2 2 0 012 2v2m-6 12h8a2 2 0 002-2v-8a2 2 0 00-2-2h-8a2 2 0 00-2 2v8a2 2 0 002 2z" />
                          </svg>
                          Use this Template
                        </a>
                        <a
                          href={exportResult.forkUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="flex items-center gap-2 text-xs text-orange-400 hover:text-orange-300 hover:underline"
                        >
                          <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 7h12m0 0l-4-4m4 4l-4 4m0 6H4m0 0l4 4m-4-4l4-4" />
                          </svg>
                          Fork Repository
                        </a>
                      </div>
                    </div>
                  </div>
                  <div className="text-[10px] text-slate-500 border-t border-green-700/30 pt-2 mt-2">
                    ⏰ This repository will be automatically deleted after 30 days. Use "Use this template" or "Fork" to keep a permanent copy.
                  </div>
                </div>
              )} */}
            {/* </div>
          )} */}
        </div>

        {/* Messages */}
        <div className="flex-1 overflow-y-auto p-6 space-y-6 scrollbar-thin scrollbar-thumb-slate-700 scrollbar-track-transparent">
          {isRestoring ? (
            <div className="h-full flex items-center justify-center text-slate-400 text-sm">
              Loading your project...
            </div>
          ) : messages.length === 0 ? (
            <div className="h-full flex items-center justify-center">
              <div className="text-center space-y-6 max-w-md">
                <div className="relative">
                  <div className="absolute inset-0 bg-gradient-to-r from-blue-500/20 to-purple-500/20 blur-3xl"></div>
                  <div className="relative text-7xl">✨</div>
                </div>
                <div className="space-y-2">
                  <h2 className="text-2xl font-bold text-white">Start a conversation</h2>
                  <p className="text-slate-400">Ask me anything or describe what you'd like to build</p>
                </div>
                <div className="flex flex-wrap gap-2 justify-center">
                  <span className="px-4 py-2 bg-slate-800/50 text-slate-300 rounded-full text-sm border border-slate-700/50">
                    Build a website
                  </span>
                  <span className="px-4 py-2 bg-slate-800/50 text-slate-300 rounded-full text-sm border border-slate-700/50">
                    Create an app
                  </span>
                  <span className="px-4 py-2 bg-slate-800/50 text-slate-300 rounded-full text-sm border border-slate-700/50">
                    Design a UI
                  </span>
                </div>
              </div>
            </div>
          ) : (
            messages.map((msg, idx) => (
              <div
                key={idx}
                className={`flex ${msg.role === "user" ? "justify-end" : "justify-start"} animate-in slide-in-from-bottom-4 duration-300`}
              >
                <div className="flex items-start gap-3 max-w-[85%]">
                  {msg.role === "assistant" && (
                    <div className="w-8 h-8 rounded-full bg-gradient-to-br from-blue-500 to-purple-600 flex items-center justify-center flex-shrink-0 shadow-lg">
                      <span className="text-white text-sm">AI</span>
                    </div>
                  )}
                  <div
                    className={`rounded-2xl px-5 py-3.5 shadow-lg ${
                      msg.role === "user"
                        ? "bg-gradient-to-br from-blue-600 to-blue-700 text-white border border-blue-500/50"
                        : "bg-slate-800/80 backdrop-blur-sm text-slate-100 border border-slate-700/50"
                    }`}
                  >
                    <p className="whitespace-pre-wrap leading-relaxed">{msg.content}</p>
                    {msg.usage && (
                      <p
                        className="mt-2 pt-2 border-t border-slate-700/50 text-[11px] text-slate-500 font-mono"
                        title={`Input ${msg.usage.inputTokens.toLocaleString()} · output ${msg.usage.outputTokens.toLocaleString()} · cache read ${msg.usage.cacheReadTokens.toLocaleString()} · cache write ${msg.usage.cacheWriteTokens.toLocaleString()} tokens. Cost is estimated from list prices.`}
                      >
                        {formatTokens(msg.usage.inputTokens)} in · {formatTokens(msg.usage.outputTokens)} out
                        {msg.usage.cacheReadTokens > 0 && ` · ${formatTokens(msg.usage.cacheReadTokens)} cached`}
                        {" · "}
                        {formatCost(msg.usage.costUsd)}
                        {msg.usage.durationMs !== null && ` · ${(msg.usage.durationMs / 1000).toFixed(1)}s`}
                      </p>
                    )}
                  </div>
                  {msg.role === "user" && (
                    <div className="w-8 h-8 rounded-full bg-gradient-to-br from-emerald-500 to-teal-600 flex items-center justify-center flex-shrink-0 shadow-lg">
                      <span className="text-white text-sm">You</span>
                    </div>
                  )}
                </div>
              </div>
            ))
          )}
          {isLoading && (
            <div className="flex justify-start animate-in slide-in-from-bottom-4 duration-300">
              <div className="flex items-start gap-3">
                <div className="w-8 h-8 rounded-full bg-gradient-to-br from-blue-500 to-purple-600 flex items-center justify-center flex-shrink-0 shadow-lg">
                  <span className="text-white text-sm">AI</span>
                </div>
                <div className="bg-slate-800/80 backdrop-blur-sm border border-slate-700/50 rounded-2xl px-5 py-4 shadow-lg">
                  <div className="flex items-center gap-3">
                    <div className="flex space-x-2">
                      <div className="w-2.5 h-2.5 bg-blue-500 rounded-full animate-bounce shadow-lg shadow-blue-500/50"></div>
                      <div className="w-2.5 h-2.5 bg-purple-500 rounded-full animate-bounce [animation-delay:0.2s] shadow-lg shadow-purple-500/50"></div>
                      <div className="w-2.5 h-2.5 bg-blue-500 rounded-full animate-bounce [animation-delay:0.4s] shadow-lg shadow-blue-500/50"></div>
                    </div>
                    <span className="text-slate-300 text-sm font-medium animate-pulse">
                      {loadingMessage}
                    </span>
                  </div>
                </div>
              </div>
            </div>
          )}
          <div ref={messagesEndRef} />
        </div>

        {/* Input */}
        <div className="bg-gradient-to-r from-slate-900/90 to-slate-800/90 backdrop-blur-sm px-6 py-6 border-t border-slate-700/50 shadow-2xl">
          <div className="flex items-center gap-3">
            <div className="flex-1 relative">
              <textarea
                value={input}
                onChange={(e) => setInput(e.target.value)}
                onKeyDown={handleKeyPress}
                placeholder="Type your message..."
                className="block w-full bg-slate-800/50 text-white placeholder-slate-500 rounded-2xl px-5 py-4 focus:outline-none focus:ring-2 focus:ring-blue-500/50 resize-none border border-slate-700/50 backdrop-blur-sm transition-all duration-200"
                rows={2}
                disabled={isLoading || isRestoring}
              />
            </div>
            <button
              onClick={handleSend}
              disabled={isLoading || isRestoring || !input.trim()}
              className="bg-gradient-to-r from-blue-600 to-blue-700 hover:from-blue-700 hover:to-blue-800 disabled:from-slate-700 disabled:to-slate-800 text-white px-8 py-4 rounded-2xl font-semibold transition-all duration-200 disabled:cursor-not-allowed shadow-lg hover:shadow-blue-500/25 disabled:shadow-none flex-shrink-0 border border-blue-500/50 disabled:border-slate-700/50"
            >
              <span className="flex items-center gap-2">
                {isLoading ? (
                  <>
                    <div className="w-4 h-4 border-2 border-white/30 border-t-white rounded-full animate-spin"></div>
                    <span>Sending</span>
                  </>
                ) : (
                  <>
                    <span>Send</span>
                    <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M14 5l7 7m0 0l-7 7m7-7H3" />
                    </svg>
                  </>
                )}
              </span>
            </button>
          </div>
          <p className="text-slate-500 text-xs mt-3 flex items-center gap-2">
            <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M13 16h-1v-4h-1m1-4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
            </svg>
            Press <kbd className="px-1.5 py-0.5 bg-slate-700 text-slate-300 rounded text-xs">Enter</kbd> to send,
            <kbd className="px-1.5 py-0.5 bg-slate-700 text-slate-300 rounded text-xs">Shift</kbd> +
            <kbd className="px-1.5 py-0.5 bg-slate-700 text-slate-300 rounded text-xs">Enter</kbd> for new line
          </p>
        </div>
      </div>

      {/* Right Panel - Sandbox Preview */}
      <div className="w-1/2 flex flex-col bg-white">
        {/* Preview Header */}
        <div className="bg-gradient-to-r from-slate-900/90 to-slate-800/90 backdrop-blur-sm px-8 py-6 border-b border-slate-700/50 shadow-lg">
          <div className="flex items-center justify-between mb-4">
            <div>
              <h2 className="text-2xl font-bold bg-gradient-to-r from-white to-slate-300 bg-clip-text text-transparent">
                Live Preview
              </h2>
              <p className="text-slate-400 text-sm mt-1">Vercel Sandbox Environment</p>
            </div>
            {sandboxUrl && (
              <a
                href={sandboxUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="flex items-center gap-2 px-4 py-2 bg-blue-600/20 hover:bg-blue-600/30 text-blue-400 rounded-lg transition-colors border border-blue-500/30 group"
              >
                <span className="text-sm font-medium">Open</span>
                <svg className="w-4 h-4 group-hover:translate-x-0.5 group-hover:-translate-y-0.5 transition-transform" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M10 6H6a2 2 0 00-2 2v10a2 2 0 002 2h10a2 2 0 002-2v-4M14 4h6m0 0v6m0-6L10 14" />
                </svg>
              </a>
            )}
          </div>
        </div>

        {/* Preview Content */}
        <div className="flex-1 overflow-hidden relative">
          {sandboxUrl ? (
            <iframe
              // Remount after every update so the preview always reloads, even
              // when the same sandbox (same URL) is reused.
              key={previewVersion}
              src={sandboxUrl}
              onMouseEnter={() => {
                pointerOverPreview.current = true;
                lastActivity.current = Date.now();
              }}
              onMouseLeave={() => {
                pointerOverPreview.current = false;
              }}
              className="w-full h-full border-0"
              title="Sandbox Preview"
            />
          ) : previewContent ? (
            <div className="w-full h-full overflow-auto p-6">
              <div dangerouslySetInnerHTML={{ __html: previewContent }} />
            </div>
          ) : (
            <div className="h-full flex items-center justify-center bg-gradient-to-br from-slate-50 to-slate-100">
              <div className="text-center space-y-6 max-w-md p-8">
                <div className="relative">
                  <div className="absolute inset-0 bg-gradient-to-r from-blue-500/10 to-purple-500/10 blur-3xl"></div>
                  <div className="relative">
                    <div className="w-24 h-24 mx-auto bg-gradient-to-br from-slate-200 to-slate-300 rounded-2xl flex items-center justify-center shadow-lg">
                      <svg className="w-12 h-12 text-slate-500" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M9.75 17L9 20l-1 1h8l-1-1-.75-3M3 13h18M5 17h14a2 2 0 002-2V5a2 2 0 00-2-2H5a2 2 0 00-2 2v10a2 2 0 002 2z" />
                      </svg>
                    </div>
                  </div>
                </div>
                <div className="space-y-3">
                  {isRestoring ? (
                    <h3 className="text-2xl font-bold text-slate-800">Loading preview...</h3>
                  ) : isWaking ? (
                    <>
                      <h3 className="text-2xl font-bold text-slate-800">Starting your preview...</h3>
                      <p className="text-slate-600 leading-relaxed">
                        The preview shut down while you were away. It&apos;s starting again and will be ready in
                        about half a minute.
                      </p>
                    </>
                  ) : restoreError || wakeError ? (
                    <>
                      <h3 className="text-2xl font-bold text-slate-800">
                        {restoreError ? "Couldn\u2019t load your site" : "Preview is paused"}
                      </h3>
                      <p className="text-slate-600 leading-relaxed">{restoreError || wakeError}</p>
                      {!restoreError && !isLoading && (
                        <button
                          onClick={wakePreview}
                          className="px-5 py-2.5 rounded-lg bg-slate-800 text-white text-sm font-medium hover:bg-slate-700 transition-colors"
                        >
                          Try again
                        </button>
                      )}
                    </>
                  ) : Object.keys(projectFiles).length > 0 ? (
                    <>
                      <h3 className="text-2xl font-bold text-slate-800">Preview is paused</h3>
                      <p className="text-slate-600 leading-relaxed">
                        {isLoading
                          ? "It will start again with the change you just sent."
                          : "Previews shut down after 10 minutes without activity. Your site is saved."}
                      </p>
                      {!isLoading && autoSyncedRepo && (
                        <button
                          onClick={wakePreview}
                          className="px-5 py-2.5 rounded-lg bg-slate-800 text-white text-sm font-medium hover:bg-slate-700 transition-colors"
                        >
                          Start preview
                        </button>
                      )}
                    </>
                  ) : (
                    <>
                      <h3 className="text-2xl font-bold text-slate-800">No Preview Yet</h3>
                      <p className="text-slate-600 leading-relaxed">
                        Start a conversation to create and preview your project in real-time
                      </p>
                    </>
                  )}
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

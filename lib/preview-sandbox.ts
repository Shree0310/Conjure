import "server-only";
import { Sandbox } from "@vercel/sandbox";

// Sandboxes auto-terminate after this long unless a new message extends them,
// so an idle preview stops billing within ~10 minutes.
export const SANDBOX_TIMEOUT_MS = 10 * 60 * 1000;
// Each follow-up message on a reused sandbox buys this much more time.
const SANDBOX_EXTEND_MS = 5 * 60 * 1000;
export const ASTRO_PORT = 4321;

export function sandboxCredentials() {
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
export async function getRunningSandbox(name: string | null | undefined): Promise<Sandbox | null> {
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

export function createPreviewSandbox(): Promise<Sandbox> {
  return Sandbox.create({
    ...sandboxCredentials(),
    runtime: "node22",
    ports: [ASTRO_PORT],
    timeout: SANDBOX_TIMEOUT_MS,
    // Previews are rebuilt from the project files, so don't save disk
    // snapshots: they filled the storage quota before.
    persistent: false,
  });
}

/** Creates any folders the files need, then writes them */
export async function writeProjectFiles(sandbox: Sandbox, files: Record<string, string>): Promise<void> {
  const entries = Object.entries(files).map(([path, content]) => ({ path, content: Buffer.from(content) }));
  const dirs = [...new Set(["public", ...entries.map((f) => f.path.split("/").slice(0, -1).join("/"))])].filter(Boolean);
  await sandbox.runCommand({ cmd: "mkdir", args: ["-p", ...dirs] });
  if (entries.length > 0) await sandbox.writeFiles(entries);
}

export async function installDependencies(sandbox: Sandbox): Promise<void> {
  const result = await sandbox.runCommand({ cmd: "npm", args: ["install"] });
  if (result.exitCode !== 0) throw new Error("npm install failed");
}

export async function isDevServerUp(sandbox: Sandbox): Promise<boolean> {
  const check = await sandbox.runCommand({
    cmd: "sh",
    args: ["-c", `curl -s -o /dev/null -w '%{http_code}' http://localhost:${ASTRO_PORT}/ || true`],
  });
  const code = (await check.stdout()).trim();
  return code !== "" && code !== "000";
}

export async function startDevServer(sandbox: Sandbox): Promise<void> {
  await sandbox.runCommand({ cmd: "npm", args: ["run", "dev"], detached: true });
  // Astro typically takes 5-10 seconds to start
  await new Promise((resolve) => setTimeout(resolve, 8000));
}

import "server-only";
import { getGitHubClient, getExportOrg } from "./github-app";
import { TEMPLATE_FILES, generateSlugFromPrompt, generateRandomSuffix } from "./astro-templates";

export interface GitHubRepo {
  name: string;
  htmlUrl: string;
  createdAt: string;
}

/**
 * Create a new GitHub repository for a user session
 * This is called once when user starts a new project
 *
 * @param prompt User's initial prompt
 * @param sessionId Unique session identifier
 * @returns Repository details
 */
export async function createUserRepo(prompt: string, sessionId: string): Promise<GitHubRepo> {
  const octokit = await getGitHubClient();
  const org = getExportOrg();

  // Generate repo name: {prompt-slug}-{sessionId-short}
  const slug = generateSlugFromPrompt(prompt, 30);
  const sessionShort = sessionId.substring(0, 8); // Use first 8 chars of session ID
  const repoName = `${slug}-${sessionShort}`;

  const description = prompt ? prompt.substring(0, 200) : "AI-generated website";

  console.log(`[GitHubSync] Creating repo: ${org}/${repoName}`);

  try {
    // Create repository
    const { data: repo } = await octokit.request("POST /orgs/{org}/repos", {
      org,
      name: repoName,
      description,
      auto_init: true,
      private: false,
    });

    // Add topics for identification and cleanup
    try {
      await octokit.request("PUT /repos/{owner}/{repo}/topics", {
        owner: org,
        repo: repo.name,
        names: ["conjure-auto-sync", "ai-generated", "astro"],
      });
    } catch (topicError) {
      console.warn("[GitHubSync] Failed to add topics:", topicError);
      // Non-fatal, continue
    }

    console.log(`[GitHubSync] Repository created: ${repo.html_url}`);

    return {
      name: repo.name,
      htmlUrl: repo.html_url,
      createdAt: repo.created_at || new Date().toISOString(),
    };
  } catch (error: any) {
    // If name already taken, retry with random suffix
    if (error.status === 422) {
      const retryName = `${slug}-${sessionShort}-${generateRandomSuffix(4)}`;
      console.log(`[GitHubSync] Name taken, retrying with: ${retryName}`);

      const { data: repo } = await octokit.request("POST /orgs/{org}/repos", {
        org,
        name: retryName,
        description,
        auto_init: true,
        private: false,
      });

      return {
        name: repo.name,
        htmlUrl: repo.html_url,
        createdAt: repo.created_at || new Date().toISOString(),
      };
    }

    throw error;
  }
}

// Pushes to the same repo run one at a time within this server process,
// so two quick changes commit in the order they were made.
const repoQueues = new Map<string, Promise<unknown>>();

function runOneAtATime<T>(key: string, task: () => Promise<T>): Promise<T> {
  const previous = repoQueues.get(key) ?? Promise.resolve();
  const run = previous.catch(() => {}).then(task);
  const tail = run.catch(() => {});
  repoQueues.set(key, tail);
  tail.then(() => {
    if (repoQueues.get(key) === tail) repoQueues.delete(key);
  });
  return run;
}

// How many times to rebuild the commit if main moved while we were pushing
// (e.g. a push from another server instance landed first)
const PUSH_ATTEMPTS = 3;

/**
 * Push files to an existing GitHub repository
 * This is called after every user change to sync the state
 *
 * @param repoName Repository name (without org)
 * @param files Files to push (path -> content)
 * @param commitMessage Commit message
 * @param deletePaths Files to remove in the same commit
 * @returns The new commit's SHA
 */
export function pushFilesToRepo(
  repoName: string,
  files: Record<string, string>,
  commitMessage: string = "Auto-sync from AI Website Builder",
  deletePaths: string[] = []
): Promise<string> {
  return runOneAtATime(repoName, () => pushOnce(repoName, files, commitMessage, deletePaths));
}

async function pushOnce(
  repoName: string,
  files: Record<string, string>,
  commitMessage: string,
  deletePaths: string[]
): Promise<string> {
  const octokit = await getGitHubClient();
  const org = getExportOrg();

  console.log(
    `[GitHubSync] Pushing ${Object.keys(files).length} files` +
      (deletePaths.length ? `, deleting ${deletePaths.length}` : "") +
      ` to ${org}/${repoName}`
  );

  // Changed files get new content; deleted files get sha: null (which removes them).
  const tree = [
    ...Object.entries(files).map(([path, content]) => ({
      path,
      mode: "100644" as const,
      type: "blob" as const,
      content,
    })),
    ...deletePaths.map((path) => ({
      path,
      mode: "100644" as const,
      type: "blob" as const,
      sha: null,
    })),
  ];

  for (let attempt = 1; ; attempt++) {
    try {
      // 1. Current tip of main and its tree
      const refResponse = await octokit.request("GET /repos/{owner}/{repo}/git/refs/{ref}", {
        owner: org,
        repo: repoName,
        ref: "heads/main",
      });
      const latestCommitSha = refResponse.data.object.sha;

      const commitResponse = await octokit.request("GET /repos/{owner}/{repo}/git/commits/{commit_sha}", {
        owner: org,
        repo: repoName,
        commit_sha: latestCommitSha,
      });

      // 2. New tree on top of the current one
      const treeResponse = await octokit.request("POST /repos/{owner}/{repo}/git/trees", {
        owner: org,
        repo: repoName,
        base_tree: commitResponse.data.tree.sha,
        tree,
      });

      // 3. New commit
      const newCommitResponse = await octokit.request("POST /repos/{owner}/{repo}/git/commits", {
        owner: org,
        repo: repoName,
        message: commitMessage,
        tree: treeResponse.data.sha,
        parents: [latestCommitSha],
      });

      // 4. Move main to it. Without force, GitHub rejects this (422) if main
      // moved since step 1, so a concurrent push is never overwritten.
      await octokit.request("PATCH /repos/{owner}/{repo}/git/refs/{ref}", {
        owner: org,
        repo: repoName,
        ref: "heads/main",
        sha: newCommitResponse.data.sha,
        force: false,
      });

      console.log(`[GitHubSync] Pushed commit ${newCommitResponse.data.sha.substring(0, 7)} to ${repoName}`);
      return newCommitResponse.data.sha;
    } catch (error: any) {
      if (error?.status === 422 && attempt < PUSH_ATTEMPTS) {
        console.warn(`[GitHubSync] main moved during push to ${repoName}; retrying (${attempt}/${PUSH_ATTEMPTS})`);
        continue;
      }
      console.error("[GitHubSync] Failed to push files:", error);
      throw error;
    }
  }
}

/**
 * Merge user files with template files
 * Template config files always take precedence
 *
 * @param userFiles Files from the sandbox
 * @param prompt Original prompt for README
 * @returns Merged files ready to push
 */
/** Files the repo always takes from the templates, never from generated code */
export const TEMPLATE_OWNED_PATHS = ["package.json", "astro.config.mjs", "tsconfig.json", ".gitignore", "README.md"];

export function mergeWithTemplates(userFiles: Record<string, string>, prompt: string): Record<string, string> {
  return {
    ...userFiles,
    // Always use template config files
    "package.json": TEMPLATE_FILES["package.json"],
    "astro.config.mjs": TEMPLATE_FILES["astro.config.mjs"],
    "tsconfig.json": TEMPLATE_FILES["tsconfig.json"],
    ".gitignore": TEMPLATE_FILES[".gitignore"],
    "README.md": TEMPLATE_FILES["README.md"](prompt),
  };
}

const PULL_SKIP_PATHS = ["README.md", ".gitignore"];
const PULL_CONCURRENCY = 8;

/**
 * Pull the project's files from the repo's main branch.
 * Used to restore the project when the user comes back (e.g. after a refresh).
 *
 * @param repoName Repository name (without org)
 * @returns Files from the repository
 */
export async function pullFilesFromRepo(repoName: string): Promise<Record<string, string>> {
  const octokit = await getGitHubClient();
  const org = getExportOrg();

  console.log(`[GitHubSync] Pulling files from ${org}/${repoName}`);

  try {
    // Get the latest commit
    const refResponse = await octokit.request("GET /repos/{owner}/{repo}/git/refs/{ref}", {
      owner: org,
      repo: repoName,
      ref: "heads/main",
    });

    const commitSha = refResponse.data.object.sha;

    // Get the tree
    const commitResponse = await octokit.request("GET /repos/{owner}/{repo}/git/commits/{commit_sha}", {
      owner: org,
      repo: repoName,
      commit_sha: commitSha,
    });

    const treeSha = commitResponse.data.tree.sha;

    // Get the full tree recursively
    const treeResponse = await octokit.request("GET /repos/{owner}/{repo}/git/trees/{tree_sha}", {
      owner: org,
      repo: repoName,
      tree_sha: treeSha,
      recursive: "true",
    });

    // Fetch every project file. README and .gitignore are written from the
    // templates on each export, so they aren't part of the editable project.
    const blobs = treeResponse.data.tree.filter(
      (item) => item.type === "blob" && item.path && item.sha && !PULL_SKIP_PATHS.includes(item.path)
    );

    const files: Record<string, string> = {};
    for (let i = 0; i < blobs.length; i += PULL_CONCURRENCY) {
      await Promise.all(
        blobs.slice(i, i + PULL_CONCURRENCY).map(async (item) => {
          const blobResponse = await octokit.request("GET /repos/{owner}/{repo}/git/blobs/{file_sha}", {
            owner: org,
            repo: repoName,
            file_sha: item.sha!,
          });
          files[item.path!] = Buffer.from(blobResponse.data.content, "base64").toString("utf-8");
        })
      );
    }

    console.log(`[GitHubSync] Pulled ${Object.keys(files).length} files from repository`);
    return files;
  } catch (error) {
    console.error("[GitHubSync] Failed to pull files:", error);
    throw error;
  }
}

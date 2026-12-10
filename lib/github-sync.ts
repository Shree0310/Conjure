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

/**
 * Push files to an existing GitHub repository
 * This is called after every user change to sync the state
 *
 * @param repoName Repository name (without org)
 * @param files Files to push (path -> content)
 * @param commitMessage Commit message
 */
export async function pushFilesToRepo(
  repoName: string,
  files: Record<string, string>,
  commitMessage: string = "Auto-sync from AI Website Builder",
  deletePaths: string[] = []
): Promise<void> {
  const octokit = await getGitHubClient();
  const org = getExportOrg();

  console.log(
    `[GitHubSync] Pushing ${Object.keys(files).length} files` +
      (deletePaths.length ? `, deleting ${deletePaths.length}` : "") +
      ` to ${org}/${repoName}`
  );

  try {
    // 1. Get refs/heads/main
    const refResponse = await octokit.request("GET /repos/{owner}/{repo}/git/refs/{ref}", {
      owner: org,
      repo: repoName,
      ref: "heads/main",
    });

    const latestCommitSha = refResponse.data.object.sha;

    // 2. Get the commit to find the tree
    const commitResponse = await octokit.request("GET /repos/{owner}/{repo}/git/commits/{commit_sha}", {
      owner: org,
      repo: repoName,
      commit_sha: latestCommitSha,
    });

    const baseTreeSha = commitResponse.data.tree.sha;

    // 3. Create a new tree on top of the current one: changed files get new
    // content, deleted files get sha: null (which removes them).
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

    const treeResponse = await octokit.request("POST /repos/{owner}/{repo}/git/trees", {
      owner: org,
      repo: repoName,
      base_tree: baseTreeSha,
      tree,
    });

    // 4. Create a new commit
    const newCommitResponse = await octokit.request("POST /repos/{owner}/{repo}/git/commits", {
      owner: org,
      repo: repoName,
      message: commitMessage,
      tree: treeResponse.data.sha,
      parents: [latestCommitSha],
    });

    // 5. Update refs/heads/main to point to new commit
    await octokit.request("PATCH /repos/{owner}/{repo}/git/refs/{ref}", {
      owner: org,
      repo: repoName,
      ref: "heads/main",
      sha: newCommitResponse.data.sha,
    });

    console.log(`[GitHubSync] Successfully pushed ${Object.keys(files).length} files`);
  } catch (error) {
    console.error("[GitHubSync] Failed to push files:", error);
    throw error;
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

/**
 * Pull files from GitHub repository (for resume flow - Phase 2)
 * This will be used when user returns to continue their work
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

    // Fetch each file's content
    const files: Record<string, string> = {};

    for (const item of treeResponse.data.tree) {
      if (item.type === "blob" && item.path) {
        // Only fetch actual files we care about (src/ and public/)
        if (item.path.startsWith("src/") || item.path.startsWith("public/")) {
          const blobResponse = await octokit.request("GET /repos/{owner}/{repo}/git/blobs/{file_sha}", {
            owner: org,
            repo: repoName,
            file_sha: item.sha!,
          });

          // Decode base64 content
          const content = Buffer.from(blobResponse.data.content, "base64").toString("utf-8");
          files[item.path] = content;
        }
      }
    }

    console.log(`[GitHubSync] Pulled ${Object.keys(files).length} files from repository`);
    return files;
  } catch (error) {
    console.error("[GitHubSync] Failed to pull files:", error);
    throw error;
  }
}

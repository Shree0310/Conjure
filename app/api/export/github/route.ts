import { NextRequest, NextResponse } from "next/server";
import { getGitHubClient, getExportOrg } from "@/lib/github-app";
import { exportRateLimiter, getClientId } from "@/lib/rate-limit";
import {
  TEMPLATE_FILES,
  generateRepoName,
  isValidFilePath,
  isValidFileSize,
  calculateTotalSize,
} from "@/lib/astro-templates";

const MAX_FILES = 50;
const MAX_FILE_SIZE_KB = 200;
const MAX_TOTAL_SIZE_KB = 2048; // 2 MB

interface ExportRequest {
  files: Record<string, string>;
  prompt?: string;
}

export async function POST(request: NextRequest) {
  const clientId = getClientId(request);

  // Check rate limit
  const rateLimitResult = exportRateLimiter.check(clientId);

  if (!rateLimitResult.allowed) {
    return NextResponse.json(
      {
        error: `Rate limit exceeded. You can export up to 5 projects per hour. Try again in ${rateLimitResult.retryAfter} seconds.`,
        retryAfter: rateLimitResult.retryAfter,
      },
      {
        status: 429,
        headers: {
          "Retry-After": String(rateLimitResult.retryAfter),
        },
      }
    );
  }

  try {
    // Parse request body
    const body: ExportRequest = await request.json();

    if (!body.files || typeof body.files !== "object") {
      return NextResponse.json({ error: "Invalid request: 'files' must be an object" }, { status: 400 });
    }

    // Validate file count
    const userFiles = Object.keys(body.files);
    if (userFiles.length > MAX_FILES) {
      return NextResponse.json(
        { error: `Too many files. Maximum ${MAX_FILES} files allowed, got ${userFiles.length}` },
        { status: 400 }
      );
    }

    // Validate and filter files
    const validatedFiles: Record<string, string> = {};

    for (const [path, content] of Object.entries(body.files)) {
      // Validate path
      if (!isValidFilePath(path)) {
        return NextResponse.json(
          {
            error: `Invalid file path: "${path}". Paths must be under src/ or public/, and cannot contain ".." or start with "/"`,
          },
          { status: 400 }
        );
      }

      // Validate content is string
      if (typeof content !== "string") {
        return NextResponse.json(
          { error: `Invalid file content for "${path}". Content must be a string` },
          { status: 400 }
        );
      }

      // Validate file size
      if (!isValidFileSize(content, MAX_FILE_SIZE_KB)) {
        return NextResponse.json(
          {
            error: `File "${path}" exceeds maximum size of ${MAX_FILE_SIZE_KB}KB`,
          },
          { status: 400 }
        );
      }

      validatedFiles[path] = content;
    }

    // Merge with template files (templates always win for config files)
    const allFiles: Record<string, string> = {
      ...validatedFiles,
      // Always use template config files
      "package.json": TEMPLATE_FILES["package.json"],
      "astro.config.mjs": TEMPLATE_FILES["astro.config.mjs"],
      "tsconfig.json": TEMPLATE_FILES["tsconfig.json"],
      ".gitignore": TEMPLATE_FILES[".gitignore"],
      "README.md": TEMPLATE_FILES["README.md"](body.prompt || ""),
    };

    // Validate total size
    const totalSizeKb = calculateTotalSize(allFiles);
    if (totalSizeKb > MAX_TOTAL_SIZE_KB) {
      return NextResponse.json(
        {
          error: `Total file size exceeds maximum of ${MAX_TOTAL_SIZE_KB}KB (got ${totalSizeKb.toFixed(1)}KB)`,
        },
        { status: 400 }
      );
    }

    // Get GitHub client and org
    const octokit = await getGitHubClient();
    const org = getExportOrg();

    // Generate repository name
    const repoName = generateRepoName(body.prompt || "");
    const description = body.prompt
      ? body.prompt.substring(0, 200) + (body.prompt.length > 200 ? "..." : "")
      : "AI-generated Astro website";

    console.log(`[Export] Creating repository: ${org}/${repoName}`);

    // Create repository
    let repo;
    try {
      const createResponse = await octokit.request("POST /orgs/{org}/repos", {
        org,
        name: repoName,
        description,
        auto_init: true,
        is_template: true,
        private: false,
      });

      repo = createResponse.data;
    } catch (error: any) {
      // If name already taken (422), retry once with new suffix
      if (error.status === 422) {
        const retryName = generateRepoName(body.prompt || "");
        console.log(`[Export] Repository name taken, retrying with: ${retryName}`);

        const retryResponse = await octokit.request("POST /orgs/{org}/repos", {
          org,
          name: retryName,
          description,
          auto_init: true,
          is_template: true,
          private: false,
        });

        repo = retryResponse.data;
      } else {
        throw error;
      }
    }

    console.log(`[Export] Repository created: ${repo.html_url}`);

    // Add topic for cleanup cron
    try {
      await octokit.request("PUT /repos/{owner}/{repo}/topics", {
        owner: org,
        repo: repo.name,
        names: ["conjure-export", "ai-generated", "astro"],
      });
    } catch (topicError) {
      console.error("[Export] Failed to add topics:", topicError);
      // Non-fatal, continue
    }

    // Wait a moment for auto_init to complete
    await new Promise((resolve) => setTimeout(resolve, 2000));

    // Push files using Git Data API
    try {
      // 1. Get refs/heads/main
      const refResponse = await octokit.request("GET /repos/{owner}/{repo}/git/refs/{ref}", {
        owner: org,
        repo: repo.name,
        ref: "heads/main",
      });

      const latestCommitSha = refResponse.data.object.sha;

      // 2. Get the commit to find the tree
      const commitResponse = await octokit.request("GET /repos/{owner}/{repo}/git/commits/{commit_sha}", {
        owner: org,
        repo: repo.name,
        commit_sha: latestCommitSha,
      });

      const baseTreeSha = commitResponse.data.tree.sha;

      // 3. Create a new tree with all files
      const tree = Object.entries(allFiles).map(([path, content]) => ({
        path,
        mode: "100644" as const,
        type: "blob" as const,
        content,
      }));

      const treeResponse = await octokit.request("POST /repos/{owner}/{repo}/git/trees", {
        owner: org,
        repo: repo.name,
        base_tree: baseTreeSha,
        tree,
      });

      // 4. Create a new commit
      const newCommitResponse = await octokit.request("POST /repos/{owner}/{repo}/git/commits", {
        owner: org,
        repo: repo.name,
        message: "Initial export from AI Website Builder",
        tree: treeResponse.data.sha,
        parents: [latestCommitSha],
      });

      // 5. Update refs/heads/main to point to new commit
      await octokit.request("PATCH /repos/{owner}/{repo}/git/refs/{ref}", {
        owner: org,
        repo: repo.name,
        ref: "heads/main",
        sha: newCommitResponse.data.sha,
      });

      console.log(`[Export] Successfully pushed ${Object.keys(allFiles).length} files`);
    } catch (pushError) {
      console.error("[Export] Failed to push files:", pushError);

      // Clean up the half-created repo
      try {
        await octokit.request("DELETE /repos/{owner}/{repo}", {
          owner: org,
          repo: repo.name,
        });
        console.log("[Export] Cleaned up failed repository");
      } catch (deleteError) {
        console.error("[Export] Failed to clean up repository:", deleteError);
      }

      throw new Error("Failed to push files to repository. Please try again.");
    }

    // Return success response
    const repoUrl = repo.html_url;
    const templateUrl = `${repoUrl}/generate`;
    const forkUrl = `${repoUrl}/fork`;

    return NextResponse.json({
      success: true,
      repoUrl,
      templateUrl,
      forkUrl,
      repoName: repo.name,
      message: "Successfully exported to GitHub",
    });
  } catch (error) {
    console.error("[Export] Error:", error);

    const errorMessage = error instanceof Error ? error.message : "Unknown error occurred";

    // Map common GitHub errors to friendly messages
    let friendlyMessage = errorMessage;

    if (errorMessage.includes("Missing GitHub App credentials")) {
      friendlyMessage = "GitHub integration is not configured. Please contact support.";
    } else if (errorMessage.includes("rate limit")) {
      friendlyMessage = "GitHub API rate limit exceeded. Please try again later.";
    } else if (errorMessage.includes("authentication")) {
      friendlyMessage = "GitHub authentication failed. Please contact support.";
    }

    return NextResponse.json(
      {
        error: `Export failed: ${friendlyMessage}`,
      },
      { status: 500 }
    );
  }
}

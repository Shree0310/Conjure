import { NextRequest, NextResponse } from "next/server";
import { getGitHubClient, getExportOrg } from "@/lib/github-app";

const CLEANUP_AGE_DAYS = parseInt(process.env.CLEANUP_AGE_DAYS || "30", 10);
const CRON_SECRET = process.env.CRON_SECRET;

export async function GET(request: NextRequest) {
  // Verify cron secret
  const authHeader = request.headers.get("authorization");
  const token = authHeader?.replace("Bearer ", "");

  if (!CRON_SECRET || token !== CRON_SECRET) {
    console.error("[Cleanup] Unauthorized cron request");
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    console.log(`[Cleanup] Starting cleanup job (age threshold: ${CLEANUP_AGE_DAYS} days)`);

    const octokit = await getGitHubClient();
    const org = getExportOrg();

    // Calculate cutoff date
    const cutoffDate = new Date();
    cutoffDate.setDate(cutoffDate.getDate() - CLEANUP_AGE_DAYS);

    console.log(`[Cleanup] Cutoff date: ${cutoffDate.toISOString()}`);

    // Get all repos in the org with pagination
    const repos: Array<{ name: string; created_at: string; topics: string[] }> = [];
    let page = 1;
    const perPage = 100;

    while (true) {
      const response = await octokit.request("GET /orgs/{org}/repos", {
        org,
        type: "public",
        per_page: perPage,
        page,
      });

      if (response.data.length === 0) {
        break;
      }

      // Fetch topics for each repo (topics aren't included in the main list)
      for (const repo of response.data) {
        try {
          const topicsResponse = await octokit.request("GET /repos/{owner}/{repo}/topics", {
            owner: org,
            repo: repo.name,
          });

          repos.push({
            name: repo.name,
            created_at: repo.created_at || new Date().toISOString(),
            topics: topicsResponse.data.names,
          });
        } catch (topicError) {
          console.warn(`[Cleanup] Failed to fetch topics for ${repo.name}:`, topicError);
          // If we can't fetch topics, skip this repo
        }
      }

      // If we got less than perPage, we're on the last page
      if (response.data.length < perPage) {
        break;
      }

      page++;
    }

    console.log(`[Cleanup] Found ${repos.length} total repositories`);

    // Filter repos with conjure-export topic
    const exportRepos = repos.filter((repo) => repo.topics.includes("conjure-export"));

    console.log(`[Cleanup] Found ${exportRepos.length} repositories with conjure-export topic`);

    // Find repos older than cutoff
    const reposToDelete = exportRepos.filter((repo) => {
      const createdAt = new Date(repo.created_at);
      return createdAt < cutoffDate;
    });

    console.log(`[Cleanup] Found ${reposToDelete.length} repositories to delete`);

    // Delete old repos
    const deleted: string[] = [];
    const failed: Array<{ name: string; error: string }> = [];

    for (const repo of reposToDelete) {
      try {
        console.log(`[Cleanup] Deleting repository: ${repo.name} (created: ${repo.created_at})`);

        await octokit.request("DELETE /repos/{owner}/{repo}", {
          owner: org,
          repo: repo.name,
        });

        deleted.push(repo.name);
        console.log(`[Cleanup] Successfully deleted: ${repo.name}`);
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : "Unknown error";
        console.error(`[Cleanup] Failed to delete ${repo.name}:`, errorMessage);
        failed.push({ name: repo.name, error: errorMessage });
      }
    }

    const summary = {
      success: true,
      cutoffDate: cutoffDate.toISOString(),
      ageDays: CLEANUP_AGE_DAYS,
      totalRepos: repos.length,
      exportRepos: exportRepos.length,
      identified: reposToDelete.length,
      deleted: deleted.length,
      failed: failed.length,
      deletedRepos: deleted,
      failedRepos: failed,
    };

    console.log("[Cleanup] Job completed:", JSON.stringify(summary, null, 2));

    return NextResponse.json(summary);
  } catch (error) {
    console.error("[Cleanup] Error:", error);

    const errorMessage = error instanceof Error ? error.message : "Unknown error";

    return NextResponse.json(
      {
        success: false,
        error: `Cleanup failed: ${errorMessage}`,
      },
      { status: 500 }
    );
  }
}

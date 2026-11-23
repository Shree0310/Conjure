import { Sandbox } from "@vercel/sandbox";
import "dotenv/config";

async function cleanupSandboxes() {
  try {
    const token = process.env.VERCEL_TOKEN;
    const teamId = process.env.VERCEL_TEAM_ID;
    const projectId = process.env.VERCEL_PROJECT_ID;

    if (!token || !teamId || !projectId) {
      throw new Error("Missing Vercel credentials");
    }

    console.log("\n=== Fetching Sandboxes ===\n");

    // List all sandboxes
    const response = await fetch(
      `https://api.vercel.com/v2/sandboxes?teamId=${teamId}&project=${projectId}`,
      {
        headers: {
          Authorization: `Bearer ${token}`,
        },
      }
    );

    if (!response.ok) {
      const error = await response.json();
      throw new Error(`Failed to fetch sandboxes: ${JSON.stringify(error)}`);
    }

    const data = await response.json();
    const sandboxes = data.sandboxes || [];

    console.log(`Found ${sandboxes.length} sandboxes\n`);

    if (sandboxes.length === 0) {
      console.log("No sandboxes to delete!");
      return;
    }

    // Show all sandboxes
    sandboxes.forEach((sb: any, i: number) => {
      console.log(`${i + 1}. ${sb.name} (created: ${new Date(sb.createdAt).toLocaleString()})`);
    });

    console.log("\n=== Deleting All Sandboxes ===\n");

    // Delete all sandboxes
    for (const sb of sandboxes) {
      try {
        const sandbox = await Sandbox.get({
          token,
          teamId,
          projectId,
          name: sb.name,
        });

        await sandbox.delete();
        console.log(`✅ Deleted: ${sb.name}`);
      } catch (error) {
        console.error(`❌ Failed to delete ${sb.name}:`, error);
      }
    }

    console.log("\n✅ Cleanup complete!");
  } catch (error) {
    console.error("\n❌ Error:", error);
    process.exit(1);
  }
}

cleanupSandboxes();

import "dotenv/config";

async function listSandboxes() {
  try {
    const token = process.env.VERCEL_TOKEN;
    const teamId = process.env.VERCEL_TEAM_ID;
    const projectId = process.env.VERCEL_PROJECT_ID;

    if (!token || !teamId || !projectId) {
      throw new Error("Missing Vercel credentials");
    }

    console.log("\n=== Fetching Sandboxes ===\n");

    // Try with teamId first
    let response = await fetch(
      `https://api.vercel.com/v2/sandboxes?teamId=${teamId}&project=${projectId}`,
      {
        headers: {
          Authorization: `Bearer ${token}`,
        },
      }
    );

    // If forbidden, try without teamId (personal account)
    if (response.status === 403) {
      console.log("Team access forbidden, trying personal account...\n");
      response = await fetch(
        `https://api.vercel.com/v2/sandboxes?project=${projectId}`,
        {
          headers: {
            Authorization: `Bearer ${token}`,
          },
        }
      );
    }

    if (!response.ok) {
      const error = await response.json();
      throw new Error(`Failed to fetch sandboxes: ${JSON.stringify(error)}`);
    }

    const data = await response.json();
    const sandboxes = data.sandboxes || [];

    console.log(`📊 Total sandboxes: ${sandboxes.length}\n`);

    if (sandboxes.length === 0) {
      console.log("✅ No sandboxes found - storage should be clear!");
      console.log("\nIf you're still getting 402 errors, it may be due to:");
      console.log("1. Storage quota taking time to update (wait 24-48 hours)");
      console.log("2. Other projects in your team using sandbox storage");
      console.log("3. Vercel Hobby plan limits reached (consider upgrading to Pro)");
      return;
    }

    // Show all sandboxes with details
    sandboxes.forEach((sb: any, i: number) => {
      const created = new Date(sb.createdAt);
      const age = Math.floor((Date.now() - created.getTime()) / (1000 * 60 * 60 * 24));
      console.log(`${i + 1}. ${sb.name}`);
      console.log(`   Created: ${created.toLocaleString()} (${age} days ago)`);
      console.log(`   Status: ${sb.status || 'active'}`);
      console.log();
    });

    console.log(`\n💡 Tip: Run 'npx tsx cleanup-sandboxes.ts' to delete all sandboxes`);
  } catch (error) {
    console.error("\n❌ Error:", error);
    process.exit(1);
  }
}

listSandboxes();

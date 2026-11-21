import { App } from "@octokit/app";
import "dotenv/config";

async function testGitHubApp() {
  try {
    const appId = process.env.GITHUB_APP_ID;
    const privateKey = process.env.GITHUB_APP_PRIVATE_KEY?.replace(/\\n/g, "\n");
    const installationId = process.env.GITHUB_APP_INSTALLATION_ID;

    console.log("App ID:", appId);
    console.log("Installation ID:", installationId);
    console.log("Private Key:", privateKey ? "Present (length: " + privateKey.length + ")" : "Missing");

    if (!appId || !privateKey || !installationId) {
      throw new Error("Missing GitHub App credentials");
    }

    const app = new App({
      appId,
      privateKey,
    });

    // Get app info
    const octokit = await app.getInstallationOctokit(Number(installationId));

    console.log("\n=== Testing GitHub App ===\n");

    // Get the app details
    const { data: appInfo } = await octokit.request("GET /app");
    if (!appInfo) {
      throw new Error("Failed to fetch app info");
    }
    console.log("App Name:", appInfo.name);
    console.log("App Owner:", "owner" in appInfo && appInfo.owner ? (appInfo.owner as any).login : "N/A");
    console.log("App URL:", appInfo.html_url);
    console.log("Created:", appInfo.created_at);

    // Get installation details
    const { data: installation } = await octokit.request("GET /app/installations/{installation_id}", {
      installation_id: Number(installationId),
    });
    console.log("\n=== Installation Details ===");
    console.log("Installed on:", installation.account && "login" in installation.account ? (installation.account as any).login : "N/A");
    console.log("Permissions:", JSON.stringify(installation.permissions, null, 2));
    console.log("Repository Selection:", installation.repository_selection);

    console.log("\n✅ GitHub App is working!");
    console.log("\n📝 To update permissions, go to:");
    console.log(appInfo.html_url);

  } catch (error) {
    console.error("\n❌ Error:", error);
  }
}

testGitHubApp();

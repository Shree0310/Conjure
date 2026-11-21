import "server-only";
import { App } from "@octokit/app";

/**
 * Get an authenticated Octokit instance using the GitHub App installation token.
 * Installation tokens expire after ~1 hour but Octokit handles caching and refreshing.
 *
 * @returns Authenticated Octokit client
 * @throws Error if environment variables are missing or authentication fails
 */
export function getGitHubClient() {
  const appId = process.env.GITHUB_APP_ID;
  const privateKey = process.env.GITHUB_APP_PRIVATE_KEY;
  const installationId = process.env.GITHUB_APP_INSTALLATION_ID;

  if (!appId || !privateKey || !installationId) {
    throw new Error(
      "Missing GitHub App credentials. Required: GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY, GITHUB_APP_INSTALLATION_ID"
    );
  }

  // Handle escaped newlines in private key (from .env format)
  const cleanPrivateKey = privateKey.replace(/\\n/g, "\n");

  const app = new App({
    appId,
    privateKey: cleanPrivateKey,
  });

  // Get installation-authenticated Octokit client
  // Tokens are automatically cached and refreshed by Octokit
  const octokit = app.getInstallationOctokit(Number(installationId));

  return octokit;
}

/**
 * Get the GitHub organization name for exports
 *
 * @returns Organization name
 * @throws Error if GITHUB_EXPORT_ORG is not set
 */
export function getExportOrg(): string {
  const org = process.env.GITHUB_EXPORT_ORG;

  if (!org) {
    throw new Error("Missing GITHUB_EXPORT_ORG environment variable");
  }

  return org;
}

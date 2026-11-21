import "server-only";

/**
 * Template files for Astro projects.
 * These are always used for config files, never from client-generated files.
 */

export const TEMPLATE_FILES = {
  "package.json": JSON.stringify(
    {
      name: "astro-export",
      type: "module",
      version: "0.0.1",
      scripts: {
        dev: "astro dev",
        start: "astro dev",
        build: "astro check && astro build",
        preview: "astro preview",
        astro: "astro",
      },
      dependencies: {
        astro: "^4.0.0",
        "@astrojs/tailwind": "^5.0.0",
        tailwindcss: "^3.4.0",
      },
    },
    null,
    2
  ),

  "astro.config.mjs": `import { defineConfig } from 'astro/config';
import tailwind from '@astrojs/tailwind';

export default defineConfig({
  integrations: [tailwind()],
  server: {
    host: "0.0.0.0",
    port: 4321
  },
  vite: {
    server: {
      allowedHosts: true
    }
  }
});`,

  "tsconfig.json": JSON.stringify(
    {
      extends: "astro/tsconfigs/strict",
      compilerOptions: {
        jsx: "react-jsx",
        jsxImportSource: "react",
      },
    },
    null,
    2
  ),

  ".gitignore": `# build output
dist/
.output/

# dependencies
node_modules/

# logs
npm-debug.log*
yarn-debug.log*
yarn-error.log*
pnpm-debug.log*

# environment variables
.env
.env.production

# macOS-specific files
.DS_Store

# IDE
.vscode/
.idea/
*.swp
*.swo
*~
`,

  "README.md": (prompt: string) => `# Astro Website

This website was automatically generated and exported from the AI Website Builder.

## Original Prompt

> ${prompt || "No prompt provided"}

## How to Run

\`\`\`bash
# Install dependencies
npm install

# Start development server
npm run dev
\`\`\`

The site will be available at \`http://localhost:4321\`

## Build for Production

\`\`\`bash
npm run build
npm run preview
\`\`\`

## Built with AI Website Builder

This project was created using an AI-powered website builder powered by Claude AI.

---

**Note:** Exported repositories are automatically deleted after 30 days. To keep this project:
- Click "Use this template" to create your own copy
- Or fork this repository to your personal account
`,
};

/**
 * Generate a slug from a prompt for use in repository names
 *
 * @param prompt User's original prompt
 * @param maxLength Maximum length of the slug
 * @returns URL-safe slug
 */
export function generateSlugFromPrompt(prompt: string, maxLength: number = 40): string {
  if (!prompt || prompt.trim().length === 0) {
    return "ui";
  }

  return (
    prompt
      .toLowerCase()
      .trim()
      // Replace non-alphanumeric with hyphens
      .replace(/[^a-z0-9]+/g, "-")
      // Remove leading/trailing hyphens
      .replace(/^-+|-+$/g, "")
      // Collapse multiple hyphens
      .replace(/-+/g, "-")
      // Limit length
      .substring(0, maxLength) || "ui"
  );
}

/**
 * Generate a random suffix for repository names
 *
 * @param length Length of the suffix
 * @returns Random base36 string
 */
export function generateRandomSuffix(length: number = 6): string {
  return Math.random()
    .toString(36)
    .substring(2, 2 + length)
    .padEnd(length, "0");
}

/**
 * Generate a unique repository name
 *
 * @param prompt User's original prompt
 * @returns Repository name
 */
export function generateRepoName(prompt: string): string {
  const slug = generateSlugFromPrompt(prompt, 40);
  const suffix = generateRandomSuffix(6);

  return `${slug}-${suffix}`;
}

/**
 * Validate file path to prevent directory traversal attacks
 *
 * @param path File path to validate
 * @returns True if path is safe
 */
export function isValidFilePath(path: string): boolean {
  // Must not be empty
  if (!path || path.trim().length === 0) {
    return false;
  }

  // Must not start with /
  if (path.startsWith("/")) {
    return false;
  }

  // Must not contain ..
  if (path.includes("..")) {
    return false;
  }

  // Must be under src/ or be a root config file
  const allowedPaths = ["src/", "public/"];
  const allowedRootFiles = ["package.json", "astro.config.mjs", "tsconfig.json", ".gitignore", "README.md"];

  const isUnderAllowedPath = allowedPaths.some((prefix) => path.startsWith(prefix));
  const isAllowedRootFile = allowedRootFiles.includes(path);

  return isUnderAllowedPath || isAllowedRootFile;
}

/**
 * Validate file content size
 *
 * @param content File content
 * @param maxSizeKb Maximum size in KB
 * @returns True if content is within size limit
 */
export function isValidFileSize(content: string, maxSizeKb: number = 200): boolean {
  const sizeKb = Buffer.byteLength(content, "utf-8") / 1024;
  return sizeKb <= maxSizeKb;
}

/**
 * Calculate total size of all files
 *
 * @param files Record of file paths to contents
 * @returns Total size in KB
 */
export function calculateTotalSize(files: Record<string, string>): number {
  let totalBytes = 0;

  for (const content of Object.values(files)) {
    totalBytes += Buffer.byteLength(content, "utf-8");
  }

  return totalBytes / 1024;
}

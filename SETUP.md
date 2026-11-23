# Auto-Sync GitHub Integration Setup Guide

This document explains the auto-sync GitHub integration that was implemented to automatically save user websites to GitHub.

## 🎯 What Was Implemented

### Phase 1: Auto-Sync (COMPLETED)

1. **Automatic Repository Creation**: When a user sends their first message, a GitHub repository is automatically created in the `conjure-exports` organization
2. **Auto-Push on Every Change**: Every time the user makes a change, it's automatically pushed to GitHub in the background (non-blocking)
3. **Session-Based Tracking**: Users are tracked via secure HTTP-only cookies (no login required)
4. **Supabase Database**: Stores session → repo mapping for persistence
5. **UI Indicators**: Shows auto-synced repo URL in the interface
6. **Manual Export Button**: Still available for tech users who want to create a separate export

### Phase 2: Resume Flow (PENDING)

Will be implemented next:
- Pull website state from GitHub when user returns
- Continue building where they left off
- Full state restoration from repository

## 📋 Setup Instructions

### 1. Set Up Supabase

1. Create a new project at [supabase.com/dashboard](https://supabase.com/dashboard)
2. Go to **SQL Editor** and run the schema from `supabase-schema.sql`:
   ```bash
   # Copy and paste the contents of supabase-schema.sql into Supabase SQL Editor
   ```
3. Get your credentials from **Project Settings** → **API**:
   - `NEXT_PUBLIC_SUPABASE_URL`: Your project URL
   - `SUPABASE_SERVICE_ROLE_KEY`: Service role key (keep secret!)

### 2. Configure GitHub App Permissions

Your GitHub App needs these permissions:

**Required Permissions:**
- ✅ **Administration**: Read & Write (create repositories)
- ✅ **Contents**: Read & Write (push files via Git Data API)
- ✅ **Metadata**: Read (auto-granted)

**How to Update:**
1. Go to [https://github.com/apps/conjure-exports](https://github.com/apps/conjure-exports)
2. Click **"Edit"** or navigate to app settings
3. Go to **"Permissions & events"** → **"Repository permissions"**
4. Set **Administration** to **"Read & Write"**
5. Set **Contents** to **"Read & Write"**
6. Click **"Save changes"**
7. Approve the permission change for your installation

### 3. Update Environment Variables

Add these to your `.env` file:

```env
# Supabase credentials
NEXT_PUBLIC_SUPABASE_URL=https://your-project.supabase.co
SUPABASE_SERVICE_ROLE_KEY=your-service-role-key

# GitHub App credentials (already configured)
GITHUB_APP_ID=5848121
GITHUB_APP_PRIVATE_KEY="-----BEGIN RSA PRIVATE KEY-----\n...\n-----END RSA PRIVATE KEY-----"
GITHUB_APP_INSTALLATION_ID=184243380
GITHUB_EXPORT_ORG=conjure-exports
```

### 4. Verify Setup

Run the test script to verify GitHub App permissions:

```bash
npx tsx test-github.ts
```

Expected output:
```
✅ GitHub App is working!

Permissions: {
  "administration": "write",
  "contents": "write",
  "metadata": "read"
}
```

## 🏗️ Architecture

### File Structure

```
lib/
├── github-sync.ts       # Core sync functions (create repo, push files, pull files)
├── github-app.ts        # GitHub App authentication
├── supabase.ts          # Supabase client and database functions
├── session.ts           # Session management with cookies
├── astro-templates.ts   # Template files and validation
└── rate-limit.ts        # Rate limiting for exports

app/api/
├── chat/route.ts        # Modified to auto-sync on every change
├── export/github/       # Manual export endpoint (for tech users)
└── cron/cleanup-exports/  # Cleanup old repos after 30 days

components/
└── SplitView.tsx        # Shows auto-synced repo URL and sync status
```

### Database Schema

**user_sessions table:**
- `id`: UUID primary key
- `session_id`: Unique session identifier (from cookie)
- `user_id`: NULL (for future auth integration)
- `created_at`, `updated_at`: Timestamps

**github_repositories table:**
- `id`: UUID primary key
- `session_id`: Links to user session
- `repo_name`: GitHub repository name
- `repo_url`: Full GitHub URL
- `initial_prompt`: User's first prompt
- `sandbox_id`: Vercel sandbox ID
- `last_synced_at`: Last successful sync timestamp
- `created_at`, `updated_at`: Timestamps

### Flow Diagram

```
User sends message
  ↓
Get/create session ID (cookie-based)
  ↓
Check Supabase: Does session have a repo?
  ├─ NO → Create new GitHub repo
  │        Save to Supabase
  └─ YES → Use existing repo
  ↓
Claude generates/updates website
  ↓
Create/update Vercel sandbox
  ↓
Auto-push to GitHub (async, non-blocking)
  ↓
Update last_synced_at in Supabase
  ↓
Return response to user (with repo URL)
```

## 🔧 How It Works

### 1. Session Management

```typescript
// lib/session.ts
// Creates secure HTTP-only cookie with 30-day expiration
const sessionId = await getOrCreateSessionId();
```

### 2. Auto-Sync Logic

```typescript
// app/api/chat/route.ts
// After sandbox creation:
const repo = await createUserRepo(userPrompt, sessionId);
await createRepositoryRecord(sessionId, repo.name, repo.htmlUrl, ...);
await pushFilesToRepo(repo.name, files, commitMessage);
await updateLastSync(sessionId);
```

### 3. UI Display

```tsx
// components/SplitView.tsx
{autoSyncedRepo && (
  <div className="auto-sync-indicator">
    <a href={autoSyncedRepo.repoUrl}>
      {autoSyncedRepo.repoName}
    </a>
    <p>Changes are automatically saved to GitHub</p>
  </div>
)}
```

## 🚀 Testing

### Test Auto-Sync

1. Start the development server:
   ```bash
   pnpm dev
   ```

2. Open [http://localhost:3000](http://localhost:3000)

3. Send a message: "build me a coffee shop website"

4. Check the logs for:
   ```
   [AutoSync] Creating GitHub repository...
   [AutoSync] Repository created: https://github.com/conjure-exports/...
   [AutoSync] Pushing files to GitHub...
   [AutoSync] Successfully synced to GitHub
   ```

5. The UI should show the auto-synced repo URL in a purple card

6. Send another message: "make the header blue"

7. Check logs - it should use the existing repo:
   ```
   [AutoSync] Using existing repo: https://github.com/conjure-exports/...
   [AutoSync] Successfully synced to GitHub
   ```

### Verify in GitHub

1. Go to [https://github.com/conjure-exports](https://github.com/conjure-exports)
2. You should see your auto-created repository
3. Check the commits - should see "Initial commit" and "Update: ..." commits
4. Repository should have topic `conjure-auto-sync`

## 📝 Key Features

### Non-Blocking Sync
Pushes happen in background using async IIFE:
```typescript
(async () => {
  try {
    await pushFilesToRepo(...);
  } catch (error) {
    console.error("Sync failed:", error);
    // User experience not affected
  }
})();
```

### Repo Naming
Format: `{prompt-slug}-{sessionId-short}`
- Example: `coffee-shop-website-a1b2c3d4`
- Unique per user session
- Descriptive based on prompt

### Security
- Session IDs: UUID v4 (cryptographically secure)
- Cookies: HTTP-only, secure in production, SameSite=lax
- Database: Row Level Security (RLS) enabled
- GitHub: App authentication (no user tokens stored)

### Rate Limiting
- Export endpoint: 5 exports per hour per IP
- Auto-sync: No rate limit (happens on user action)

## 🔮 Phase 2: Resume Flow (TODO)

Next steps to implement:

1. **Pull from GitHub on session resume:**
   ```typescript
   const files = await pullFilesFromRepo(existingRepo.repo_name);
   // Recreate sandbox with pulled files
   // Continue where user left off
   ```

2. **Resume UI:**
   - "Continue your previous project?" prompt
   - Show last activity timestamp
   - One-click resume

3. **Conflict Resolution:**
   - If sandbox diverged from GitHub
   - User chooses: use sandbox or use GitHub version

## 🐛 Troubleshooting

### "Resource not accessible by integration"
- **Cause**: Missing GitHub App permissions
- **Fix**: Add Contents: Read & Write permission (see Step 2 above)

### "Missing Supabase environment variables"
- **Cause**: .env not configured
- **Fix**: Add NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY

### "Failed to create session"
- **Cause**: Supabase schema not created
- **Fix**: Run supabase-schema.sql in Supabase SQL Editor

### Auto-sync not working
1. Check server logs for `[AutoSync]` messages
2. Verify GitHub App permissions with `npx tsx test-github.ts`
3. Check Supabase connection
4. Ensure cookies are working (check browser DevTools → Application → Cookies)

## 📚 API Reference

### Session Functions
- `getOrCreateSessionId()`: Get/create session cookie
- `getSessionId()`: Get existing session (or null)
- `clearSession()`: Delete session cookie

### Supabase Functions
- `getOrCreateSession(sessionId)`: Get/create session record
- `getRepositoryBySession(sessionId)`: Get repo for session
- `createRepositoryRecord(...)`: Create new repo record
- `updateLastSync(sessionId)`: Update sync timestamp

### GitHub Sync Functions
- `createUserRepo(prompt, sessionId)`: Create new GitHub repo
- `pushFilesToRepo(repoName, files, message)`: Push files to repo
- `mergeWithTemplates(userFiles, prompt)`: Merge with Astro templates
- `pullFilesFromRepo(repoName)`: Pull files from repo (Phase 2)

## 🎨 UI Components

### Auto-Sync Indicator
Purple card showing:
- Pulsing dot (indicates active sync)
- Repository name (clickable link to GitHub)
- "Changes are automatically saved to GitHub" text

### Manual Export Button (Advanced)
Green button for tech users:
- Creates separate export repository
- Returns template URL for one-click deploy
- Rate limited (5 per hour)

## 🔐 Security Considerations

### Session Security
- HTTP-only cookies (not accessible via JavaScript)
- Secure flag in production (HTTPS only)
- SameSite=lax (CSRF protection)
- 30-day expiration

### Database Security
- Row Level Security (RLS) enabled
- Service role key used server-side only
- Never exposed to client

### GitHub Security
- App authentication (not user tokens)
- Scoped permissions (only what's needed)
- Installation-specific access

## 📊 Monitoring

### Logs to Watch
```bash
# Session creation
[AutoSync] No existing repo, will create on first sandbox

# Repo creation
[AutoSync] Creating GitHub repository...
[AutoSync] Repository created: https://github.com/...

# Successful sync
[AutoSync] Pushing files to GitHub...
[AutoSync] Successfully synced to GitHub

# Using existing repo
[AutoSync] Using existing repo: https://github.com/...

# Errors
[AutoSync] Failed to sync to GitHub: <error>
```

### Database Queries

Check active sessions:
```sql
SELECT session_id, created_at
FROM user_sessions
ORDER BY created_at DESC
LIMIT 10;
```

Check repositories:
```sql
SELECT repo_name, repo_url, initial_prompt, last_synced_at
FROM github_repositories
ORDER BY created_at DESC
LIMIT 10;
```

## 🎯 Success Metrics

- ✅ Auto-sync working on first message
- ✅ Auto-sync working on subsequent messages
- ✅ Session persistence across page reloads
- ✅ Repo URL displayed in UI
- ✅ Non-blocking (user doesn't wait for push)
- ✅ Error handling (sync failures don't break UX)
- ⏳ Resume flow (Phase 2)

## 🤝 Contributing

When adding features, remember:
1. Keep auto-sync non-blocking (async IIFE)
2. Log all sync operations with `[AutoSync]` prefix
3. Handle errors gracefully (don't break user flow)
4. Update Supabase schema if adding fields
5. Test with both new and returning sessions

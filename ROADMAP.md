# Roadmap

What's built, what's next, and what's planned for the AI website builder.

## Done

- **Cheaper previews:** sandboxes stop after 10 idle minutes, are reused per session, and store no snapshots.
- **Live GitHub sync:** every change is pushed in the background; only changed files are sent, and the progress streams to the chat.
- **Phase 0, saved work:** chat and versions are stored in Supabase; a refresh restores the chat, files and preview; pushes run one at a time.
- **Preview keep-alive:** the preview stays up while the user is active and shows "Preview is paused" with a Start button once it stops.
- **Phase 1, version history:** a History side nav lists every version with a link to its GitHub diff.
- **Phase 2, restore a version:** a new commit brings the site back to an older version; the preview, chat and history update.
- **Observability 1 & 2:** every Claude call is logged with tokens, estimated cost and latency (`ai_requests`); every build is logged with step timings and outcome (`build_runs`); a per-session daily spending cap.

## Next

### Phase 3: Publish (deploy live)
- One Vercel project per site, linked to its GitHub repo.
- Chat edits go to `main` (preview deploys); **Publish** moves a `live` branch to `main` (production deploy).
- Rolling back the live site moves `live` to an older version.
- UI: Publish button, live URL, deploy status, "Unpublished changes".
- Fix first: the template's `build` script runs `astro check`, which needs `@astrojs/check`.

### Phase 4: Custom domains
- Add a domain to the site's Vercel project through the API.
- Show the DNS records from the API, then "Check status" until it's verified and HTTPS is active.

### Before going public
- **User accounts (Supabase Auth):** sites currently belong to a browser cookie.
- **Private repos** for user sites.
- **Hosting terms:** Vercel Hobby is non-commercial; check Pro / Vercel for Platforms, or Cloudflare Pages.

## Observability: AI usage, costs, logs

Goal: know what each site costs to build, where time goes, and what breaks.

### 1. AI usage per request ✅ done
- A Supabase `ai_requests` table with one row per Claude call:
  - session, model, `stop_reason`
  - input, output, cache-read and cache-write tokens
  - estimated cost
  - time to first token and total time
- The data comes from the `usage` on each response.
- **Per-session limits:** a daily token or cost cap, so one user (or a bot) can't run up the bill.

### 2. Build pipeline timings and outcomes ✅ done
- One row per chat request:
  - how long each step took: Claude, sandbox reuse or create, npm install, dev server start, GitHub push
  - files changed
  - the result: success, preview error, truncated reply, or failure with the error message
- Shows which step makes the builder feel slow and how often builds fail.

### 3. Sandbox cost tracking
- Count sandboxes created, reused and woken, heartbeat extensions, and minutes alive per session.
- Gives an estimated sandbox cost per site, alongside the AI cost.

### 4. GitHub sync health
- Success and failure counts, retries after "main moved", and push latency.
- Failed syncs are the ones users notice ("Saved" never shows).

### 5. Errors and logs
- **Structured logs:** replace `console.log` with a logger that adds a request id to every line, shipped to a log tool (e.g. Axiom or Better Stack via Vercel's log drains).
- **Error tracking:** Sentry for the server and the browser.
- **Generated-site errors:** capture the Astro dev server's build errors from the sandbox. Later, send them back to Claude so it can fix its own broken builds.

### 6. Admin dashboard (`/admin`, protected)
- Per day:
  - active sessions, sites created, messages
  - tokens and cost (AI + sandbox)
  - failure rate
  - p50/p95 build time
- The most expensive sessions, and recent failures with their logs.
- Check the totals against Anthropic's Usage & Cost API and Vercel's usage page.

### 7. Alerts
- Daily spend above a budget, a spike in errors, or GitHub sync failures.

### 8. Product analytics and feedback
- Funnel:
  1. first message
  2. site built
  3. second edit
  4. restore used
  5. published
- PostHog is one option.
- 👍/👎 on each reply, linked to its request log, to find prompts that go wrong.

### Privacy
- Decide how long to keep prompts and logs, and never log secrets.
- Once accounts exist, let users delete their data.

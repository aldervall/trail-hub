<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/banner-dark.svg">
    <img src=".github/assets/banner-light.svg" alt="Trail Hub" width="860">
  </picture>
</h1>

<p align="center"><strong>Self-hosted hub for team memory, brand kits and slide decks, shared with AI coding tools over MCP.</strong></p>

<p align="center">
  <a href="https://github.com/aldervall/trail-hub/actions/workflows/test.yml"><img src="https://github.com/aldervall/trail-hub/actions/workflows/test.yml/badge.svg?branch=main" alt="Status of test"></a>
  <a href="package.json"><img src="https://img.shields.io/badge/Node.js-e5534b?logo=nodedotjs&amp;logoColor=white" alt="Node.js"></a>
  <a href="Dockerfile"><img src="https://img.shields.io/badge/Docker-e5534b?logo=docker&amp;logoColor=white" alt="Docker"></a>
</p>

<p align="center">
  <a href="#quick-start">Quick start</a> •
  <a href="#connect-your-dev-machines--projects">Connect Your Dev Machines &amp; Projects</a> •
  <a href="#features">Features</a> •
  <a href="#github--tools-for-the-local-ai">GitHub &amp; Tools for the Local AI</a> •
  <a href="#local-development--tests">Local Development &amp; Tests</a>
</p>

Trail Hub is a self-hosted home for what your team knows about its projects. Coding tools such as Claude Code, Cursor and Codex read and save that knowledge over MCP, so it follows you across all your dev machines.

One container gives you:

- **Team Memory Hub:** shared learnings, rules and skills per project.
- **Interactive Memory Knowledge Graph:** see how memories, repos and tags connect.
- **Brand Kit Manager:** logo, colors, fonts and voice for each project.
- **Marketing Slide Studio:** create, present and export slide decks.
- **Remote MCP Server:** one server URL for all your coding tools.

It is built on **Node.js 24+ ESM** with **zero external npm dependencies** (`node:http`, `node:sqlite`, `node:crypto`). Everything is stored in one `./data` folder (`trail.db` + `uploads/`). To move to another host, copy `./data` and run `docker compose up -d`.

## Quick start

You need Docker with Docker Compose. Run this in a copy of this repo on the Docker host (the examples use `10.10.0.21:/opt/trail`):

```bash
cp .env.example .env
# Edit .env (set PUBLIC_URL=https://trail.aldervall.se)

docker compose up -d --build
curl -fsS http://127.0.0.1:3400/health
```

The last command is the health check. It fails if the hub is not up yet.

Then open `https://trail.aldervall.se` in your browser. You should see a one-step setup screen for the Admin and the First Workspace. To create the admin without that screen, set `ADMIN_USERNAME` / `ADMIN_PASSWORD` in `.env` before the first start.

### Reverse Proxy Example

**Caddy**
```caddyfile
trail.aldervall.se {
    reverse_proxy 10.10.0.21:3400
}
```

**Nginx**
```nginx
server {
    listen 443 ssl http2;
    server_name trail.aldervall.se;

    location / {
        proxy_pass http://10.10.0.21:3400;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        client_max_body_size 12m;
    }
}
```

## Connect Your Dev Machines & Projects

1. Go to **Connect & Access** in the web UI and create a named **Device API Token** for each computer (e.g. `MacBook Pro`, `Linux Desktop`, `Travel Laptop`).
2. Open **Connect & Access**, choose your client, and copy the ready-made config. The same server URL works everywhere:

```
https://trail.aldervall.se/mcp?workspace=your-project-slug
```

   Config formats: Claude Code / Antigravity / Cursor / VS Code (`.mcp.json`), OpenCode (`opencode.json`), and Codex (`.codex/config.toml`). Use a device token in the `Authorization` header; the hub never writes the token into your repo.

```json
{
  "mcpServers": {
    "trail-hub": {
      "type": "http",
      "url": "https://trail.aldervall.se/mcp?workspace=your-project-slug",
      "headers": {
        "Authorization": "Bearer <YOUR_DEVICE_TOKEN>"
      }
    }
  }
}
```

3. Copy the project instruction snippet from **Connect & Access** into your repo's `AGENTS.md` / `CLAUDE.md`.

---

## Import Existing `.trail/learnings/` Repositories

Pull all existing `.trail/learnings/*.md` files from `/opt` (or any project directory) into Trail Hub — safe to re-run anytime (deduplicated by title):

```bash
# From any dev machine (uses a Device API Token):
node scripts/import-trail.js --scan /opt --url https://trail.aldervall.se --token trl_your_token

# Or directly on the Docker host (mounting /opt read-only into a one-off container):
docker run --rm -v /opt:/scan:ro -v /opt/trail/data:/data trail-trail-hub \
  node scripts/import-trail.js --scan /scan --db /data/trail.db
```

---

## Features

- **Remote MCP Server (`/mcp` & `/v1/mcp`):** Streamable HTTP JSON-RPC 2.0 with per-device Bearer tokens (`trl_...`) for Antigravity, Claude Code, Cursor, Codex, etc. across all your dev machines.
  - Tools: `list_workspaces`, `switch_workspace`, `get_context`, `search_learnings`, `save_learning`, `use_skill`, `edit_skill`, `finish_skill`, `get_brand`, `make_collateral`, `save_deck`.
- **Team-Scoped Workspaces:** Group projects under teams; admins manage users and team membership. Admins and team owners can permanently delete a project from the project bar (after typing its name), removing its memories, brand kit, decks, media uploads and activity.
- **Interactive Memory Graph:** Zoomable force-directed visualization connecting workspaces, repos, learnings, always-follow rules, skills, shared tags, shared files, superseding history, brand kits, and slide decks.
- **Project Brand Kit:** Website, tagline, logo upload + **Auto-Fetch from Website** (extracts logos, colors, fonts, tagline), color palette with share proportions, typography, voice traits, and off-brand rules — automatically returned by `get_brand` and applied live to each workspace's **Always-Prepared Presentation**.
- **Marketing Slide Studio & AI Slide Co-Pilot:** Create and iterate on multi-slide decks per project (`cover`, `bullets`, `two-col`, `metrics`, `quote`, `cta`), plug in your own **encrypted API keys** (**Anthropic Claude**, **Google Gemini**, **OpenAI**, **OpenRouter**, or local **GPUStack / Ollama**), or generate 1-click handoff commands for **Claude Code** / **Antigravity CLI** over MCP, present fullscreen, and export standalone HTML / print-to-PDF decks.

---

## Cleaning up project repos in memory

Admins and project owners can remove repos that no longer belong in a project's
memory module. Use **Manage repos** in the project header, or select a repo node in
the Memory Knowledge Graph. Memories are kept: choose whether their repo tag moves
to another repo (for example `smallhours`) or is cleared. The repo is also removed
from the project's repo list and GitHub review connection, and it stays removed
even if the GitHub App still grants it.

---

## OpenID Connect / Zitadel SSO (`https://auth.aldervall.se`)

Trail Hub supports standard OIDC Authorization Code + PKCE (`S256`) with JWKS signature verification and automatic Zitadel role mapping (`urn:zitadel:iam:org:project:roles`).

1. In **Zitadel** (`https://auth.aldervall.se`), open your Project and create a new **Application**:
   - **Type:** Web
   - **Authentication Method:** `PKCE` (no secret needed) or `Basic` / `POST` (with Client Secret)
   - **Redirect URI:** `https://trail.aldervall.se/api/v1/auth/oidc/callback`
   - **Post Logout URI:** `https://trail.aldervall.se/`
   - *(Optional)* Enable **Assert Roles on Authentication** in Project Settings and grant the `admin` role to admins.
2. Add to `/opt/trail/.env`:
   ```env
   OIDC_ISSUER=https://auth.aldervall.se
   OIDC_CLIENT_ID=<your-zitadel-client-id>
   # OIDC_CLIENT_SECRET=<only-if-confidential-app>
   OIDC_PROVIDER_NAME=Zitadel
   OIDC_AUTO_PROVISION=1
   OIDC_ADMIN_ROLE=admin
   OIDC_DISABLE_LOCAL_LOGIN=0
   ```
3. Recreate the container:
   ```bash
   docker compose up -d
   ```

The first Zitadel user who signs in automatically becomes an `admin` with a starter team and workspace; subsequent users join the default team (and receive `admin` if they hold the `OIDC_ADMIN_ROLE` role in Zitadel).

A Zitadel sign-in is never matched to an existing account by username, because a name does not prove who owns the account. Someone who already has a password account signs in with the password once and chooses **Connect Zitadel** in the account menu. Do this before you set `OIDC_DISABLE_LOCAL_LOGIN=1`.

---

## AI gateway (ai.aldervall.se)

The background AI and the slide studio can use an OpenAI-compatible gateway with an API key. For a hub you use alone, admins can instead run the system functions on a Claude Code setup token. The guide covers both.

➜ [AI gateway (ai.aldervall.se)](docs/ai-gateway.md)

## Local AI effort

The local AI merges, links and cleans up memories in the background. You set how often it runs and how much it may change on its own in `.env` or in **Memories & skills → AI suggestions**. Every automatic change can be undone from the web UI.

➜ [Local AI effort](docs/local-ai-effort.md)

## GitHub & Tools for the Local AI

Each project has a **GitHub & Tools** tab. There the local AI (the chat pool)
can be given access to GitHub repositories and to MCP servers.

### Create the GitHub App (once per hub)

1. On GitHub, go to **Settings → Developer settings → GitHub Apps → New GitHub App**.
   You can create it on your user account or on an organization.
2. Fill in these fields:
   - **Homepage URL:** `https://trail.aldervall.se`
   - **Setup URL:** `https://trail.aldervall.se/api/v1/github/setup`. Tick *Redirect on update*.
   - **Webhook URL:** `https://trail.aldervall.se/api/github/webhook`
   - **Webhook secret:** a long random string. It becomes `GITHUB_WEBHOOK_SECRET`.
3. Set these **repository permissions**:
   - Metadata: Read
   - Contents: Read & write (needed for fix branches; reviews alone only need Read)
   - Pull requests: Read & write
   - Issues: Read & write
   - Checks: Read and Commit statuses: Read (needed to merge the AI's own fix PRs once CI passes)
4. Subscribe to these **events:** Pull request, Installation, Installation repositories.
5. Under *Private keys*, choose **Generate a private key**. Then put the following in `.env` on the hub:

```bash
GITHUB_APP_ID=123456
GITHUB_APP_SLUG=trail-local-ai          # from the app's public URL
GITHUB_APP_PRIVATE_KEY_PATH=/data/github-app.pem   # or GITHUB_APP_PRIVATE_KEY="-----BEGIN…"
GITHUB_WEBHOOK_SECRET=…

# Optional: how the local AI handles its own `trail-local-ai` issues
GITHUB_AUTO_ISSUE=1               # set to 0 to stop auto-opening issues
GITHUB_MENTION=@aldervall,@skogix  # comma/space separated; default: repo owner
GITHUB_MAX_INLINE_COMMENTS=5      # inline review comments per PR
GITHUB_MAX_AUTO_ISSUES_PER_PR=2   # issues from one PR review
GITHUB_MAX_ISSUES_PER_DAY=2       # issues per repo per day
GITHUB_MAX_PRS_PER_PASS=3         # PRs reviewed per worker pass
GITHUB_SWEEP_FILES_PER_PASS=5     # files audited per swept repo
GITHUB_SWEEP_INTERVAL_MS=3600000  # 1h between GitHub checks (PRs, files, fixes); min 60000
GITHUB_AUTO_FIX=1                 # set to 0 to turn off fix attempts
GITHUB_FIX_CONFIDENCE=0.9         # only PRs at or above this confidence
GITHUB_MAX_FIXES_PER_PASS=3       # issues attempted per worker pass
GITHUB_MAX_FIXES_PER_DAY=1        # cap PRs per repo per day
GITHUB_AUTO_MERGE=1               # squash-merge its own fix PRs once CI and its own review pass
GITHUB_CLEANUP_CONFIDENCE=0.9     # unused-code findings at or above this become issues
GITHUB_MAX_CLEANUP_ISSUES_PER_DAY=3
```

6. Restart with `docker compose up -d`. A project's admin or owner can now press
   **Connect GitHub** and choose which repositories that project may see.

### What the local AI does in a repository

- **AI brief.** Each project has an **AI brief** card in the tab: the production
  site, the production server, the directory the app runs from, and extra
  instructions. Every review, sweep and fix prompt gets it, plus the repo and its
  default branch, so the AI knows where the code and prod live. The sweep and
  fix prompts also get standing orders: report problems as issues, fix what is
  safe, merge its own PRs once CI passes, and remove old and unused code. The
  brief is sent to the AI gateway, so put no secrets in it. The AI has no shell
  access to the server; that information is only context.
- **Pull requests.** Each open PR gets one review per head commit. It is always
  a plain *comment* review: the AI never approves or blocks a PR, and never
  pushes to the default branch. The review contains:
  - a summary,
  - any team memories the change may break (from `check_diff`),
  - inline comments, only for findings with confidence ≥
    `GITHUB_REVIEW_CONFIDENCE` and medium or high severity, capped by
    `GITHUB_MAX_INLINE_COMMENTS`.

  Confident, high-severity findings that could not be placed inline are opened
  as labelled GitHub issues automatically (up to `GITHUB_MAX_AUTO_ISSUES_PER_PR`
  per review and `GITHUB_MAX_ISSUES_PER_DAY` per repo). Lower-confidence
  findings wait in the tab for a person to check. Set `GITHUB_AUTO_ISSUE=0` to
  turn this off.
- **File sweep.** This is off by default and switched on per repo. Every
  `GITHUB_SWEEP_INTERVAL_MS` the AI reads `GITHUB_SWEEP_FILES_PER_PASS` files in
  rotation. It opens a `trail-local-ai` issue only when a finding is high
  severity with confidence ≥ `GITHUB_ISSUE_CONFIDENCE`, capped by
  `GITHUB_MAX_ISSUES_PER_DAY`. It never reopens a finding. It also looks for
  old and unused code (functions, exports, files and branches nothing uses).
  Those become `trail-local-ai` + `cleanup` issues at confidence ≥
  `GITHUB_CLEANUP_CONFIDENCE`, capped by `GITHUB_MAX_CLEANUP_ISSUES_PER_DAY`.
  A cleanup that would touch more than two files also gets `needs-human`, and the
  AI leaves it to a person.
- **Waiting findings.** Findings that did not become an issue at once are not left to
  click through. On every pass, for repos with sweeps on, the AI opens issues for those
  with confidence ≥ `GITHUB_BACKLOG_CONFIDENCE` (0.8), most serious first, until it has
  `GITHUB_MAX_OPEN_ISSUES` (10) issues it has not tried to solve yet. The daily caps
  above do not apply here; set `GITHUB_MAX_OPEN_ISSUES=0` to turn it off. When the file
  changed after the finding, the finding is set aside and a later sweep may report it
  again.
- **Uncertain findings.** Findings below that confidence, and those from PR reviews once
  the PR is merged, are read again next to the current code, five files per pass. Real
  ones join the waiting findings above; the others are set aside with the reason (filter
  **Set aside by AI**, where you can still open an issue). Only high-severity findings the
  AI cannot settle show under **Needs you**.
- **Improving the README.** The per-repo **Improve README** switch (off by default), or
  **Improve README now**. The hub scores the README against a fixed checklist: title, short
  description, picture, badges, quick start, length, working links and more. At 85 of 100 or
  above it is left alone. Otherwise the AI plans the sections and the hub builds the new
  version: a banner or logo, badges and links at the top, long reference text moved word for
  word to `docs/`. A text that drops a fact, or states one the repo does not back up, is not
  used. It opens one pull request, which only a person merges. The next look is after 30
  days, or 90 if you close the pull request.
- **Fixing its own issues.** Open issues labelled `trail-local-ai` are attempted
  on each pass (per-repo **Auto-fix AI issues** toggle in the tab). The local AI
  reads the affected files and memories; if it is confident it writes complete
  replacement files to a new `trail-local-ai/issue-*` branch and opens a PR that
  says `Fixes #N`. It never commits to the default branch, and caps work with
  `GITHUB_MAX_FIXES_PER_PASS` and `GITHUB_MAX_FIXES_PER_DAY`. A repo with 20
  or more open issues gets three times that daily limit, serious issues go first, and with
  more than 10 the AI looks for no new problems there. A patch that touches the subject
  of an always-follow rule is compared with that rule by the AI before any file is written. Issues labelled
  `needs-human` are skipped.
- **Merging its own PRs.** On a later pass the AI squash-merges a fix PR it
  opened, once every check run and commit status on the head commit has passed
  (per-repo **Merge its own PRs when CI passes** toggle, `GITHUB_AUTO_MERGE`).
  It merges with the head SHA pinned, so a branch that moved is not merged, and
  then deletes its branch; `Fixes #N` closes the issue. A repository without CI
  checks is never merged automatically. When CI fails, it runs once more on the
  newest code. If it fails again, or the PR conflicts, the AI closes the PR and fixes
  the issue again from the current code, at most two more times. After that, or when a person
  pushed to the branch, or when there is no CI, it comments once and leaves the PR to a
  person. It never merges a PR it did not open.
  With PR reviews on, it first waits for its own review of the last commit. A
  confident high-severity finding there, or no review within a day, leaves the PR
  to a person.
- **Combining its own PRs.** When two or more fix PRs the AI opened are ready (CI
  passed or the repo has none, and its own review found nothing serious), it merges
  them into one PR that says `Fixes #N` for each issue, and closes the originals with
  a link. With automatic merging on, a
  finished combined PR is merged first and later fixes make the next one; otherwise
  later fixes join it while it is open. A PR that conflicts with the
  others stays on its own. While there are open issues it can still solve that day, or fixes
  still in CI, ready fixes wait so they go out as one bigger PR: until 10 are ready, or for
  3 hours at most. CI and the review run on the combined PR before it can be
  merged. This also works with automatic merging off.
- **Closing settled issues.** When the AI finds that an issue it opened is already fixed
  or was wrong, a second check that is not told the first answer must agree. Then it closes the
  issue with the reason. It never closes an issue a person opened.
- **Publishing releases.** Turn on **Publish releases of merged fixes** for a repo (off by
  default). Once 10 merged fixes are waiting, or the oldest has waited a day, the hub tags the
  default branch and publishes a GitHub release that lists every fix with its issue and PR,
  the other changes since the last tag, and a link to the full comparison. It only does so when CI passed
  on that commit. The tag is the repo's own version when that is newer than the last tag, else
  the next patch number, so also turn on **Raise the version in its PRs** if a workflow
  compares the two. Check first what a tag starts in your workflows, such as a deploy.
- **Raising the version.** Turn on **Raise the version in its PRs** for a repo that
  needs a new version number with every change (off by default). The hub, not the
  model, then raises the patch number (1.2.3 → 1.2.4) once per AI PR, in the
  root `package.json`, `pyproject.toml`, `Cargo.toml` or `VERSION` (or the nearest
  one, when the root has no version) and in its `package-lock.json`, `uv.lock` or
  `Cargo.lock`. It also keeps an open PR's version above
  the default branch's: when that moved on, it updates the branch and raises the
  version again, so CI and the review run once more. Pre-release versions are
  left to a person, and the PR says so.
- **Which issues.** In **AI suggestions → Solve GitHub issues**, an admin picks off,
  issues the AI opened (default), or also unassigned issues from people with access
  to the repo. Issues from strangers are never attempted.
- **Retries.** If a model or the network fails, the issue is tried 3 times before
  it is handed over. After 5 handoffs in a repo in one day, the next ones
  mention and assign nobody.
- **Handoff.** When the local AI cannot solve such an issue safely, it assigns the
  repo owner if GitHub allows it, mentions the owner, and comments
  on the issue with a ready-to-run handoff prompt for Claude Code or Antigravity
  CLI. Both fix PRs and handoffs @mention everyone in `GITHUB_MENTION`
  (comma-separated, default: the repo owner). Each issue is only attempted once
  unless its title or body changes.
- **Memories.** When a PR the AI reviewed is merged, the AI may propose one team
  memory from it. The memory is saved as *held* until someone accepts it.

### MCP servers per project

Press **Install MCP server** in the **GitHub & Tools** tab and either paste a
config or fill in the manual form.

- **Paste config.** Drop in a `.mcp.json` block (Claude Code, Cursor, VS Code),
  an `opencode.json` block, a Codex `config.toml` `[mcp_servers.*]` section, a
  bare URL, or a launch command such as `npx -y @scope/server@1.2.3`. Preview
  shows what was found with secrets hidden; pick one server and press install.
  `${VAR}` / `{env:VAR}` references are rejected — paste literal values, since
  the hub cannot resolve a developer machine's environment.
- **Copy config.** Every installed server has a **Copy config** menu for the
  same five client formats, with secret values replaced by placeholders.
- **Remote servers (Streamable HTTP).** Admins and project owners can add these.
  You give a URL and optional headers. The headers are stored encrypted.
- **Local commands (stdio).** Only admins can add these, because they run
  third-party code inside the hub container. Any command is supported (`npx`,
  `bunx`, `uvx`, `node`, `python`, …); npm-style launchers must pin an exact
  package version, e.g. `@scope/server@1.2.3`. The process gets only `PATH`, an
  isolated `HOME` under `/data/mcp/<id>` and the environment you set for it,
  never the hub's own secrets.
- **Which tools the AI may use.** Only tools that declare themselves read-only
  are allowed by default. Switch others on per tool. A *skill* memory can
  recommend tools with tags like `tool:mcp__<server>__<tool>`. When that skill
  matches a task, the AI is steered to those tools.

All of this shows up live on the TV: `AI REVIEW`, `AI ISSUE`, `AI SWEEP` and
`AI TOOL` events, plus a *PRs* counter in the LOCAL AI panel.

## Moving to Another Server Later

All state lives in `./data`:
- `./data/trail.db` (SQLite WAL database)
- `./data/uploads/` (uploaded brand logos)

Stop the container (`docker compose down`), copy `/opt/trail/data` to the new server, and run `docker compose up -d`.

---

## Local Development & Tests

Requires Node.js >= 22.13 (Node 24+ recommended):

```bash
node --test tests/*.test.js
node src/server.js
```

## License

MIT, as stated in `package.json`.

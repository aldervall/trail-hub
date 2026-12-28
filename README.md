# Trail Hub

Self-hosted, single-container **Team Memory Hub, Interactive Memory Knowledge Graph, Brand Kit Manager, Marketing Slide Studio, and Remote MCP Server**.

Built on **Node.js 24+ ESM** with **zero external npm dependencies** (`node:http`, `node:sqlite`, `node:crypto`). Everything persists in one portable `./data` folder (`trail.db` + `uploads/`), so moving hosts later is just copying `./data` and running `docker compose up -d`.

---

## Features

- **Remote MCP Server (`/mcp` & `/v1/mcp`):** Streamable HTTP JSON-RPC 2.0 with per-device Bearer tokens (`trl_...`) for Antigravity, Claude Code, Cursor, Codex, etc. across all your dev machines.
  - Tools: `list_workspaces`, `switch_workspace`, `get_context`, `search_learnings`, `save_learning`, `use_skill`, `edit_skill`, `finish_skill`, `get_brand`, `make_collateral`, `save_deck`.
- **Team-Scoped Workspaces:** Group projects under teams; admins manage users and team membership. Admins and team owners can permanently delete a project from the project bar (after typing its name), removing its memories, brand kit, decks, media uploads and activity.
- **Interactive Memory Graph:** Zoomable force-directed visualization connecting workspaces, repos, learnings, always-follow rules, skills, shared tags, shared files, superseding history, brand kits, and slide decks.
- **Project Brand Kit:** Website, tagline, logo upload + **Auto-Fetch from Website** (extracts logos, colors, fonts, tagline), color palette with share proportions, typography, voice traits, and off-brand rules — automatically returned by `get_brand` and applied live to each workspace's **Always-Prepared Presentation**.
- **Marketing Slide Studio & AI Slide Co-Pilot:** Create and iterate on multi-slide decks per project (`cover`, `bullets`, `two-col`, `metrics`, `quote`, `cta`), plug in your own **encrypted API keys** (**Anthropic Claude**, **Google Gemini**, **OpenAI**, **OpenRouter**, or local **GPUStack / Ollama**), or generate 1-click handoff commands for **Claude Code** / **Antigravity CLI** over MCP, present fullscreen, and export standalone HTML / print-to-PDF decks.

---

## Deploy with Docker (e.g. `10.10.0.21:/opt/trail`)

```bash
cp .env.example .env
# Edit .env (set PUBLIC_URL=https://trail.aldervall.se)

docker compose up -d --build
curl -fsS http://127.0.0.1:3400/health
```

Open `https://trail.aldervall.se` in your browser to complete the one-step Admin + First Workspace setup (or pre-seed via `ADMIN_USERNAME` / `ADMIN_PASSWORD` in `.env`).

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

---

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

## Cleaning up project repos in memory

Admins and project owners can remove repos that no longer belong in a project's
memory module. Use **Manage repos** in the project header, or select a repo node in
the Memory Knowledge Graph. Memories are kept: choose whether their repo tag moves
to another repo (for example `smallhours`) or is cleared. The repo is also removed
from the project's repo list and GitHub review connection, and it stays removed
even if the GitHub App still grants it.

---

## AI gateway (ai.aldervall.se)

The gateway speaks the OpenAI API and needs an API key. Set it up in either place,
or both:

- **Background AI** (memory cleanup, GitHub review, `/api/llm/v1`): set
  `LOCAL_LLM_GATEWAY_API_KEY` in `.env`, then run
  `docker compose up -d --force-recreate trail-hub` (a plain restart keeps the old
  values). It is the only built-in chat server; self-hosted servers join it only
  when `LOCAL_LLM_PRIMARY_URL` / `LOCAL_LLM_PEER_URLS` are set. Each has its own
  Stop/Start button in **AI-vall**.
- **Slide studio**: **AI providers → Add AI provider** → **Aldervall AI Gateway**, and paste the key.

The default model id is `qwen4-35b-a3b-balanced`. If the gateway lists another id at `/v1/models`,
set `LOCAL_LLM_GATEWAY_MODEL`, and the Model ID field in the slide studio.

### Claude Code Setup Token inside the app

Admins can also power Trail Hub's system functions directly with a Claude
subscription — no `.env` edit or container restart needed.

**Only for a hub you use alone.** Anthropic does not allow one person's
subscription to serve other people ([rules](https://code.claude.com/docs/en/legal-and-compliance)).
For a team, add an Anthropic API key under **AI providers** for the slides, and
run the background AI on your own server or gateway.

1. On a machine signed in to Claude Code, run `claude setup-token` and copy the
   token (`sk-ant-oat01-...`).
2. In Trail Hub, open **AI providers → Claude Code for the whole hub**.
3. Paste the token, pick a model (`sonnet`, `haiku`, or `opus`), choose which
   functions route directly to Claude Code:
   - **Memory improver** — sharpen, merge, link, and clean up project memories.
   - **GitHub issue creator & reviewer** — sweep repos for bugs & cleanup
     issues, review PRs, open fix PRs, and handle `@AI-vall` requests.
   - **AI Gateway (`/api/llm/v1`)** — serve `trail build --deep` and gateway
     API calls.
4. Click **Save Setup Token** and **Test Connection** to run a quick `claude -p`
   check.

Enabled functions route directly to Claude Code rather than round-robining with
the gateway pool; unchecked functions fall back to the configured AI gateway.
The token is encrypted at rest with AES-256-GCM in SQLite and also acts as a
fallback for Slide Studio **Claude Code CLI** providers that leave their own
key blank. Use **Remove Token** to delete it or uncheck all functions to pause
it without deleting the token. You can also supply `CLAUDE_CODE_OAUTH_TOKEN`
(with `LOCAL_LLM_CLAUDE_ENABLED=1` and optional `LOCAL_LLM_CLAUDE_MODEL=sonnet`)
via `.env`.

---

## Local AI effort

The continuous-improvement worker is tuned through `.env` (no code changes
needed). Defaults are conservative; these are the higher-effort values used on
the production hub:

```bash
EMBEDDINGS_INTERVAL_MS=120000       # vector refresh every 2 min
CURATION_INTERVAL_MS=900000         # memory pass every 15 min
CURATION_BATCH_SIZE=50              # notes reviewed per project per pass
CURATION_PROMPT_CHARS=16000         # note text budget for the local model
CURATION_AUTO_CONFIDENCE=0.85       # auto merge threshold (sharpened notes are always applied)
CURATION_STALE_CONFIDENCE=0.90      # auto archive threshold
CURATION_LINK_THRESHOLD=0.75        # cosine similarity for auto links
CURATION_MERGE_THRESHOLD=0.92       # cosine similarity for merge candidates
CURATION_MAX_AUTO_PER_PASS=10       # auto edits per project per pass
CURATION_MAX_LINKS_PER_PASS=20      # auto links per project per pass
```

Admins can turn the memory and GitHub checks on or off, and set how often each
runs, in **Memories & skills → AI suggestions**. That choice covers the whole hub
and wins over `CURATION_INTERVAL_MS` and `GITHUB_SWEEP_INTERVAL_MS`. Every check
that is on also runs when the hub starts.

**Accept improvements** (on by default) also applies suggestions that did not pass
the strict limits above. Rules, skills and changes that could lose something still
wait for a person. `CURATION_AUTO_APPLY=0` turns all automatic changes off.

Admins and team owners can also turn **Improve memories** and **Solve GitHub
issues** off for one project. These switches never turn on something that is off
for the whole hub.

Every automatic change is recorded in the activity feed and can be undone from
the web UI. The effective settings are shown in the **Local AI** status line and
at `GET /api/v1/workspaces/:slug/curation/status`.

---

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
  `GITHUB_MAX_FIXES_PER_PASS` and `GITHUB_MAX_FIXES_PER_DAY`. Every patch is
  checked against always-follow rules before any file is written. Issues labelled
  `needs-human` are skipped.
- **Merging its own PRs.** On a later pass the AI squash-merges a fix PR it
  opened, once every check run and commit status on the head commit has passed
  (per-repo **Merge its own PRs when CI passes** toggle, `GITHUB_AUTO_MERGE`).
  It merges with the head SHA pinned, so a branch that moved is not merged, and
  then deletes its branch; `Fixes #N` closes the issue. A repository without CI
  checks is never merged automatically. When CI fails, the PR conflicts, or
  there is no CI, the AI comments once and leaves the PR to a person. It never
  merges a PR it did not open.
  With PR reviews on, it first waits for its own review of the last commit. A
  confident high-severity finding there, or no review within a day, leaves the PR
  to a person.
- **Combining its own PRs.** When two or more fix PRs the AI opened are ready (CI
  passed or the repo has none, and its own review found nothing serious), it merges
  them into one PR that says `Fixes #N` for each issue, and closes the originals with
  a link. Later fixes join the same PR while it is open. A PR that conflicts with the
  others stays on its own. CI and the review run on the combined PR before it can be
  merged. This also works with automatic merging off.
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
  it is handed over. At most 5 issues per repo are handed over each day.
- **Handoff.** When the local AI cannot solve such an issue safely, it assigns the
  repo owner if GitHub allows it, always mentions the owner, and comments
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

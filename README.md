# Trail Hub

Self-hosted, single-container **Team Memory Hub, Interactive Memory Knowledge Graph, Brand Kit Manager, Marketing Slide Studio, and Remote MCP Server**.

Built on **Node.js 24+ ESM** with **zero external npm dependencies** (`node:http`, `node:sqlite`, `node:crypto`). Everything persists in one portable `./data` folder (`trail.db` + `uploads/`), so moving hosts later is just copying `./data` and running `docker compose up -d`.

---

## Features

- **Remote MCP Server (`/mcp` & `/v1/mcp`):** Streamable HTTP JSON-RPC 2.0 with per-device Bearer tokens (`trl_...`) for Antigravity, Claude Code, Cursor, Codex, etc. across all your dev machines.
  - Tools: `list_workspaces`, `switch_workspace`, `get_context`, `search_learnings`, `save_learning`, `use_skill`, `edit_skill`, `finish_skill`, `get_brand`, `make_collateral`, `save_deck`.
- **Team-Scoped Workspaces:** Group projects under teams; admins manage users and team membership.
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
2. Add the remote MCP server once per machine (or per project via `.mcp.json` with `?workspace=<slug>`):

```json
{
  "mcpServers": {
    "trail": {
      "url": "https://trail.aldervall.se/mcp?workspace=your-project-slug",
      "headers": {
        "Authorization": "Bearer trl_your_device_token"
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

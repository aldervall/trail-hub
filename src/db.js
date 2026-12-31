import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export function slugify(input) {
  return String(input || '')
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64) || `item-${randomUUID().slice(0, 6)}`;
}

export function nowIso() {
  return new Date().toISOString();
}

export function parseJson(str, fallback) {
  if (!str) return fallback;
  try {
    return JSON.parse(str);
  } catch {
    return fallback;
  }
}

export function openDatabase(dbPath) {
  if (dbPath !== ':memory:') {
    mkdirSync(dirname(dbPath), { recursive: true });
  }
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA busy_timeout = 5000;');

  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      username TEXT NOT NULL UNIQUE COLLATE NOCASE,
      display_name TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'member',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS oidc_identities (
      issuer TEXT NOT NULL,
      subject TEXT NOT NULL,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      email TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      PRIMARY KEY (issuer, subject)
    );

    CREATE TABLE IF NOT EXISTS teams (
      id TEXT PRIMARY KEY,
      slug TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS team_members (
      team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      role TEXT NOT NULL DEFAULT 'member',
      created_at TEXT NOT NULL,
      PRIMARY KEY (team_id, user_id)
    );

    CREATE TABLE IF NOT EXISTS workspaces (
      id TEXT PRIMARY KEY,
      team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
      slug TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      repos_json TEXT NOT NULL DEFAULT '[]',
      ignored_repos_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS api_tokens (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      prefix TEXT NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      default_workspace_id TEXT REFERENCES workspaces(id) ON DELETE SET NULL,
      last_used_at TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS learnings (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      kind TEXT NOT NULL DEFAULT 'learning',
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      body TEXT NOT NULL,
      repo TEXT NOT NULL DEFAULT '',
      files_json TEXT NOT NULL DEFAULT '[]',
      tags_json TEXT NOT NULL DEFAULT '[]',
      always_follow INTEGER NOT NULL DEFAULT 0,
      replaces_id TEXT REFERENCES learnings(id) ON DELETE SET NULL,
      author_id TEXT REFERENCES users(id) ON DELETE SET NULL,
      author_name TEXT NOT NULL DEFAULT 'Unknown',
      reuse_count INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'active',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_learnings_workspace ON learnings(workspace_id, status);
    CREATE INDEX IF NOT EXISTS idx_learnings_kind ON learnings(workspace_id, kind);
    CREATE INDEX IF NOT EXISTS idx_learnings_repo ON learnings(workspace_id, repo);

    CREATE TABLE IF NOT EXISTS learning_links (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      from_id TEXT NOT NULL REFERENCES learnings(id) ON DELETE CASCADE,
      to_id TEXT NOT NULL REFERENCES learnings(id) ON DELETE CASCADE,
      relation TEXT NOT NULL DEFAULT 'relates_to',
      created_at TEXT NOT NULL,
      UNIQUE(from_id, to_id, relation)
    );

    CREATE TABLE IF NOT EXISTS brands (
      workspace_id TEXT PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
      website TEXT NOT NULL DEFAULT '',
      tagline TEXT NOT NULL DEFAULT '',
      logo_url TEXT NOT NULL DEFAULT '',
      colors_json TEXT NOT NULL DEFAULT '[]',
      fonts_json TEXT NOT NULL DEFAULT '[]',
      voice_json TEXT NOT NULL DEFAULT '[]',
      off_brand_json TEXT NOT NULL DEFAULT '[]',
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS decks (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      slug TEXT NOT NULL,
      title TEXT NOT NULL,
      subtitle TEXT NOT NULL DEFAULT '',
      audience TEXT NOT NULL DEFAULT '',
      notes TEXT NOT NULL DEFAULT '',
      slides_json TEXT NOT NULL DEFAULT '[]',
      feedback_json TEXT NOT NULL DEFAULT '[]',
      created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(workspace_id, slug)
    );

    CREATE TABLE IF NOT EXISTS activity (
      id TEXT PRIMARY KEY,
      workspace_id TEXT REFERENCES workspaces(id) ON DELETE CASCADE,
      user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
      kind TEXT NOT NULL,
      target_id TEXT NOT NULL DEFAULT '',
      summary TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS ai_providers (
      id TEXT PRIMARY KEY,
      team_id TEXT REFERENCES teams(id) ON DELETE CASCADE,
      workspace_id TEXT REFERENCES workspaces(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      provider_type TEXT NOT NULL,
      base_url TEXT NOT NULL DEFAULT '',
      model TEXT NOT NULL,
      api_key_enc TEXT NOT NULL DEFAULT '',
      api_key_hint TEXT NOT NULL DEFAULT '',
      is_default INTEGER NOT NULL DEFAULT 0,
      created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_ai_providers_team ON ai_providers(team_id, workspace_id);
    CREATE INDEX IF NOT EXISTS idx_activity_workspace ON activity(workspace_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS deck_chats (
      id TEXT PRIMARY KEY,
      deck_id TEXT NOT NULL REFERENCES decks(id) ON DELETE CASCADE,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      slides_updated INTEGER NOT NULL DEFAULT 0,
      provider_label TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_deck_chats_deck ON deck_chats(deck_id, created_at ASC);

    CREATE TABLE IF NOT EXISTS media_assets (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      label TEXT NOT NULL,
      url TEXT NOT NULL,
      uploaded_by TEXT REFERENCES users(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_media_assets_ws ON media_assets(workspace_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS ai_usage (
      id TEXT PRIMARY KEY,
      workspace_id TEXT REFERENCES workspaces(id) ON DELETE CASCADE,
      provider_id TEXT,
      provider_name TEXT NOT NULL DEFAULT '',
      model TEXT NOT NULL DEFAULT '',
      user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
      kind TEXT NOT NULL DEFAULT 'chat',
      tokens_in INTEGER NOT NULL DEFAULT 0,
      tokens_out INTEGER NOT NULL DEFAULT 0,
      duration_ms INTEGER NOT NULL DEFAULT 0,
      ok INTEGER NOT NULL DEFAULT 1,
      error TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_ai_usage_ws ON ai_usage(workspace_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS learning_embeddings (
      learning_id TEXT PRIMARY KEY REFERENCES learnings(id) ON DELETE CASCADE,
      workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      model TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      dim INTEGER NOT NULL,
      vector_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_learning_embeddings_ws ON learning_embeddings(workspace_id, model);

    CREATE TABLE IF NOT EXISTS learning_suggestions (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      learning_id TEXT REFERENCES learnings(id) ON DELETE CASCADE,
      duplicate_of TEXT REFERENCES learnings(id) ON DELETE SET NULL,
      kind TEXT NOT NULL,
      title TEXT NOT NULL DEFAULT '',
      body TEXT NOT NULL DEFAULT '',
      rationale TEXT NOT NULL DEFAULT '',
      source_hash TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      created_by TEXT NOT NULL DEFAULT 'local-curation',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(workspace_id, learning_id, kind, source_hash)
    );

    CREATE INDEX IF NOT EXISTS idx_learning_suggestions_ws ON learning_suggestions(workspace_id, status, created_at DESC);

    CREATE TABLE IF NOT EXISTS memory_events (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
      actor_name TEXT NOT NULL DEFAULT '',
      tool TEXT NOT NULL,
      query TEXT NOT NULL DEFAULT '',
      repo TEXT NOT NULL DEFAULT '',
      node_ids_json TEXT NOT NULL DEFAULT '[]',
      summary TEXT NOT NULL DEFAULT '',
      meta_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_memory_events_ws ON memory_events(workspace_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS tv_pairings (
      code TEXT PRIMARY KEY,
      secret_hash TEXT NOT NULL,
      user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
      status TEXT NOT NULL DEFAULT 'pending',
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_tv_pairings_exp ON tv_pairings(expires_at);

    CREATE TABLE IF NOT EXISTS cli_login_codes (
      code_hash TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      expires_at TEXT NOT NULL,
      used_at TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS cli_handoffs (
      state_hash TEXT PRIMARY KEY,
      repo_json TEXT NOT NULL DEFAULT 'null',
      repos_json TEXT NOT NULL DEFAULT '[]',
      pair TEXT NOT NULL DEFAULT '',
      user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
      workspace_id TEXT REFERENCES workspaces(id) ON DELETE CASCADE,
      status TEXT NOT NULL DEFAULT 'pending',
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    -- Uses of learnings the CLI reports (POST /api/cli/activity), for 'trail team'. Names only, never a query.
    CREATE TABLE IF NOT EXISTS cli_uses (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      asker TEXT NOT NULL,
      session TEXT NOT NULL,
      kind TEXT NOT NULL,
      shown_json TEXT NOT NULL DEFAULT '[]',
      used_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_cli_uses_ws ON cli_uses(workspace_id, used_at);

    CREATE TABLE IF NOT EXISTS workspace_repos (
      workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      key TEXT NOT NULL,
      name TEXT NOT NULL,
      added_by TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      PRIMARY KEY (workspace_id, key)
    );
  `);

  // Safe idempotent column migrations for existing trail.db files
  const learningCols = new Set(
    db
      .prepare('PRAGMA table_info(learnings)')
      .all()
      .map((c) => c.name),
  );
  const workspaceCols = new Set(
    db
      .prepare('PRAGMA table_info(workspaces)')
      .all()
      .map((c) => c.name),
  );
  if (!workspaceCols.has('ignored_repos_json')) {
    db.exec("ALTER TABLE workspaces ADD COLUMN ignored_repos_json TEXT NOT NULL DEFAULT '[]';");
  }
  // One repo per project: the GitHub repo it works on, and the one place its memories sync to.
  const foldRepos = !workspaceCols.has('project_repo');
  if (foldRepos) {
    db.exec("ALTER TABLE workspaces ADD COLUMN project_repo TEXT NOT NULL DEFAULT '';");
  }
  if (!workspaceCols.has('ai_brief_json')) {
    db.exec("ALTER TABLE workspaces ADD COLUMN ai_brief_json TEXT NOT NULL DEFAULT '{}';");
  }
  if (!learningCols.has('scope')) {
    db.exec("ALTER TABLE learnings ADD COLUMN scope TEXT NOT NULL DEFAULT 'team';");
  }
  const tokenCols = new Set(
    db
      .prepare('PRAGMA table_info(api_tokens)')
      .all()
      .map((c) => c.name),
  );
  if (!tokenCols.has('kind')) {
    db.exec("ALTER TABLE api_tokens ADD COLUMN kind TEXT NOT NULL DEFAULT 'device';");
    db.exec("ALTER TABLE api_tokens ADD COLUMN last_ip TEXT NOT NULL DEFAULT '';");
    db.exec("ALTER TABLE api_tokens ADD COLUMN hostname TEXT NOT NULL DEFAULT '';");
    db.exec("UPDATE api_tokens SET kind = 'cli' WHERE name LIKE 'CLI · %';");
  }
  if (!learningCols.has('cli_path')) {
    db.exec("ALTER TABLE learnings ADD COLUMN cli_path TEXT NOT NULL DEFAULT '';");
    db.exec("ALTER TABLE learnings ADD COLUMN cli_hash TEXT NOT NULL DEFAULT '';");
  }
  if (!learningCols.has('source')) {
    db.exec("ALTER TABLE learnings ADD COLUMN source TEXT NOT NULL DEFAULT 'agent';");
  }
  if (!learningCols.has('last_curated_at')) {
    // Rotation cursor for the local-AI curation pass (NULL = never reviewed).
    db.exec('ALTER TABLE learnings ADD COLUMN last_curated_at TEXT;');
  }

  const suggestionCols = new Set(
    db
      .prepare('PRAGMA table_info(learning_suggestions)')
      .all()
      .map((c) => c.name),
  );
  if (!suggestionCols.has('previous_json')) {
    // What the learning looked like before an (auto-)apply, so it can be reverted.
    db.exec("ALTER TABLE learning_suggestions ADD COLUMN previous_json TEXT NOT NULL DEFAULT '';");
  }
  if (!suggestionCols.has('confidence')) {
    db.exec('ALTER TABLE learning_suggestions ADD COLUMN confidence REAL;');
  }
  if (!suggestionCols.has('link_id')) {
    db.exec("ALTER TABLE learning_suggestions ADD COLUMN link_id TEXT NOT NULL DEFAULT '';");
  }

  const chatCols = new Set(
    db
      .prepare('PRAGMA table_info(deck_chats)')
      .all()
      .map((c) => c.name),
  );
  if (!chatCols.has('thinking')) {
    db.exec("ALTER TABLE deck_chats ADD COLUMN thinking TEXT NOT NULL DEFAULT '';");
  }
  if (!chatCols.has('changes_json')) {
    db.exec("ALTER TABLE deck_chats ADD COLUMN changes_json TEXT NOT NULL DEFAULT '[]';");
  }

  // GitHub App connections and the local AI's review findings, plus per-project
  // MCP servers that give the local AI extra tools.
  db.exec(`
    CREATE TABLE IF NOT EXISTS github_installations (
      workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      installation_id TEXT NOT NULL,
      account_login TEXT NOT NULL DEFAULT '',
      created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (workspace_id, installation_id)
    );

    CREATE TABLE IF NOT EXISTS github_repos (
      workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      full_name TEXT NOT NULL,
      installation_id TEXT NOT NULL,
      default_branch TEXT NOT NULL DEFAULT 'main',
      enabled INTEGER NOT NULL DEFAULT 1,
      review_prs INTEGER NOT NULL DEFAULT 1,
      sweep INTEGER NOT NULL DEFAULT 1,
      auto_fix INTEGER NOT NULL DEFAULT 1,
      last_sweep_path TEXT NOT NULL DEFAULT '',
      last_sweep_at TEXT,
      created_at TEXT NOT NULL,
      PRIMARY KEY (workspace_id, full_name)
    );

    CREATE TABLE IF NOT EXISTS github_findings (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      repo TEXT NOT NULL,
      kind TEXT NOT NULL,
      ref TEXT NOT NULL DEFAULT '',
      path TEXT NOT NULL DEFAULT '',
      line INTEGER,
      severity TEXT NOT NULL DEFAULT 'low',
      title TEXT NOT NULL DEFAULT '',
      body TEXT NOT NULL DEFAULT '',
      confidence REAL,
      status TEXT NOT NULL DEFAULT 'pending',
      github_url TEXT NOT NULL DEFAULT '',
      source_hash TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_github_findings_ws ON github_findings(workspace_id, status, created_at DESC);

    CREATE TABLE IF NOT EXISTS workspace_mcp_servers (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      transport TEXT NOT NULL,
      url TEXT NOT NULL DEFAULT '',
      headers_enc TEXT NOT NULL DEFAULT '',
      package TEXT NOT NULL DEFAULT '',
      args_json TEXT NOT NULL DEFAULT '[]',
      command_json TEXT NOT NULL DEFAULT '[]',
      env_enc TEXT NOT NULL DEFAULT '',
      enabled INTEGER NOT NULL DEFAULT 1,
      tools_json TEXT NOT NULL DEFAULT '[]',
      allowed_tools_json TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT 'untested',
      last_error TEXT NOT NULL DEFAULT '',
      created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (workspace_id, name)
    );

    -- Admin kill switches for the local chat models (primary, peer-1, …). A row
    -- per model; only the ones switched off matter, and they survive restarts.
    CREATE TABLE IF NOT EXISTS local_ai_switches (
      target_id TEXT PRIMARY KEY,
      enabled INTEGER NOT NULL DEFAULT 1,
      updated_by TEXT,
      updated_at TEXT NOT NULL
    );

    -- What the local AI may finish on its own. No row: the default in ai-options.js.
    CREATE TABLE IF NOT EXISTS local_ai_options (
      id TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_by TEXT,
      updated_at TEXT NOT NULL
    );

    -- Per-project switches for the local AI ('memory', 'issues'). No row: on.
    CREATE TABLE IF NOT EXISTS project_ai_options (
      workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      id TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      updated_by TEXT,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (workspace_id, id)
    );

    -- "@AI-vall" mentions from the repo team on an issue or PR: done before any other task.
    CREATE TABLE IF NOT EXISTS ai_requests (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      repo TEXT NOT NULL,
      number INTEGER NOT NULL,
      kind TEXT NOT NULL,
      request TEXT NOT NULL DEFAULT '',
      requested_by TEXT NOT NULL DEFAULT '',
      comment_id TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'queued',
      result_url TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    -- When the local AI last ran each ranked task ('memory', 'fix', 'sweep') on a project, for rotation.
    CREATE TABLE IF NOT EXISTS project_ai_tasks (
      workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      task TEXT NOT NULL,
      last_run_at TEXT NOT NULL,
      PRIMARY KEY (workspace_id, task)
    );

    -- What the AI worker counted today ('today') and did last ('recent'), kept over a restart.
    CREATE TABLE IF NOT EXISTS ai_worker_state (
      id TEXT PRIMARY KEY,
      value_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    -- How often the local AI works on its own ('memory', 'github'). No row, or interval_ms 0: server settings.
    CREATE TABLE IF NOT EXISTS local_ai_schedules (
      id TEXT PRIMARY KEY,
      enabled INTEGER NOT NULL DEFAULT 1,
      interval_ms INTEGER NOT NULL,
      updated_by TEXT,
      updated_at TEXT NOT NULL
    );

    -- Claude Code setup-token saved in the hub for the AI gateway / background pool.
    CREATE TABLE IF NOT EXISTS local_ai_claude (
      id TEXT PRIMARY KEY DEFAULT 'default',
      enabled INTEGER NOT NULL DEFAULT 1,
      model TEXT NOT NULL DEFAULT 'sonnet',
      token_enc TEXT NOT NULL DEFAULT '',
      token_hint TEXT NOT NULL DEFAULT '',
      use_memory INTEGER NOT NULL DEFAULT 1,
      use_github INTEGER NOT NULL DEFAULT 1,
      use_gateway INTEGER NOT NULL DEFAULT 1,
      use_slides INTEGER NOT NULL DEFAULT 1,
      updated_by TEXT REFERENCES users(id) ON DELETE SET NULL,
      updated_at TEXT NOT NULL
    );
  `);

  // Existing installs keep working: an empty command_json falls back to the
  // legacy npx package + args path in mcp-client.js.
  const mcpCols = new Set(
    db
      .prepare('PRAGMA table_info(workspace_mcp_servers)')
      .all()
      .map((c) => c.name),
  );
  if (!mcpCols.has('command_json')) {
    db.exec("ALTER TABLE workspace_mcp_servers ADD COLUMN command_json TEXT NOT NULL DEFAULT '[]';");
  }

  // Existing installations gain the fix toggle without losing their settings.
  if (!db.prepare('PRAGMA table_info(github_findings)').all().some((c) => c.name === 'extra_json')) {
    db.exec("ALTER TABLE github_findings ADD COLUMN extra_json TEXT NOT NULL DEFAULT '{}';");
  }
  const repoCols = new Set(
    db
      .prepare('PRAGMA table_info(github_repos)')
      .all()
      .map((c) => c.name),
  );
  if (!repoCols.has('auto_fix')) {
    db.exec('ALTER TABLE github_repos ADD COLUMN auto_fix INTEGER NOT NULL DEFAULT 1;');
  }
  if (!repoCols.has('last_research_path')) {
    db.exec("ALTER TABLE github_repos ADD COLUMN last_research_path TEXT NOT NULL DEFAULT '';");
  }
  if (!repoCols.has('last_research_at')) {
    db.exec('ALTER TABLE github_repos ADD COLUMN last_research_at TEXT;');
  }
  if (!repoCols.has('auto_merge')) {
    db.exec('ALTER TABLE github_repos ADD COLUMN auto_merge INTEGER NOT NULL DEFAULT 1;');
  }
  if (!repoCols.has('make_releases')) {
    db.exec('ALTER TABLE github_repos ADD COLUMN make_releases INTEGER NOT NULL DEFAULT 0;');
  }
  if (!repoCols.has('improve_readme')) {
    db.exec('ALTER TABLE github_repos ADD COLUMN improve_readme INTEGER NOT NULL DEFAULT 0;');
  }
  if (!repoCols.has('readme_json')) {
    db.exec("ALTER TABLE github_repos ADD COLUMN readme_json TEXT NOT NULL DEFAULT '{}';");
  }
  if (!repoCols.has('bump_version')) {
    db.exec('ALTER TABLE github_repos ADD COLUMN bump_version INTEGER NOT NULL DEFAULT 0;');
  }

  // Existing installations gain per-function toggles for the Claude Code setup token.
  const claudeCols = new Set(
    db
      .prepare('PRAGMA table_info(local_ai_claude)')
      .all()
      .map((c) => c.name),
  );
  if (!claudeCols.has('use_memory')) {
    db.exec('ALTER TABLE local_ai_claude ADD COLUMN use_memory INTEGER NOT NULL DEFAULT 1;');
  }
  if (!claudeCols.has('use_github')) {
    db.exec('ALTER TABLE local_ai_claude ADD COLUMN use_github INTEGER NOT NULL DEFAULT 1;');
  }
  if (!claudeCols.has('use_gateway')) {
    db.exec('ALTER TABLE local_ai_claude ADD COLUMN use_gateway INTEGER NOT NULL DEFAULT 1;');
  }
  if (!claudeCols.has('use_slides')) {
    db.exec('ALTER TABLE local_ai_claude ADD COLUMN use_slides INTEGER NOT NULL DEFAULT 1;');
  }

  if (foldRepos) foldProjectRepos(db);
  return db;
}

export function defaultBrand(workspaceId) {
  return {
    workspace_id: workspaceId,
    website: '',
    tagline: '',
    logo_url: '',
    colors: [
      { name: 'Deep Navy', hex: '#091522', role: 'background', share: 55 },
      { name: 'Slate Surface', hex: '#122234', role: 'surface', share: 20 },
      { name: 'Signal Coral', hex: '#E5534B', role: 'accent', share: 15 },
      { name: 'Crisp Off-White', hex: '#F3F6F9', role: 'text', share: 10 },
    ],
    fonts: [
      { name: 'Space Grotesk', role: 'heading', fallback: 'system-ui, sans-serif' },
      { name: 'Inter', role: 'body', fallback: 'system-ui, sans-serif' },
      { name: 'JetBrains Mono', role: 'code', fallback: 'ui-monospace, monospace' },
    ],
    voice: [
      { trait: 'Direct and concrete', not_opposite: 'Vague hype', quote: 'Ship working code, explain why.' },
    ],
    off_brand: ['Generic stock buzzwords', 'Pure #000000 black backgrounds'],
    updated_at: nowIso(),
  };
}

const repoKey = (name) => String(name || '').trim().toLowerCase().replace(/^github\.com\//, '').split('/').pop();
const repoDisplay = (name) => String(name || '').trim().replace(/^github\.com\//i, '');

/**
 * One-time move to "one repo per project". Each project keeps a single repo:
 * its GitHub repo (the one named like the project when there are several),
 * else the repo most of its memories are tagged with. Leftover repo names,
 * other GitHub rows, other CLI links and the removed list are cleared.
 * Memories are not touched: they all count as the project's own.
 */
export function foldProjectRepos(db) {
  for (const ws of db.prepare('SELECT id, slug, name, repos_json FROM workspaces').all()) {
    const named = (n) => [repoKey(ws.slug), repoKey(String(ws.name).replace(/\s+/g, '-'))].includes(repoKey(n));
    const github = db.prepare('SELECT full_name FROM github_repos WHERE workspace_id = ? ORDER BY created_at').all(ws.id).map((r) => r.full_name);
    const tags = db
      .prepare("SELECT repo, COUNT(*) AS c FROM learnings WHERE workspace_id = ? AND repo IS NOT NULL AND repo != '' GROUP BY repo ORDER BY c DESC")
      .all(ws.id)
      .map((r) => r.repo);
    const cli = db.prepare('SELECT key FROM workspace_repos WHERE workspace_id = ? ORDER BY created_at').all(ws.id).map((r) => r.key);
    let pick = github.length === 1 ? github[0] : github.find(named) || github[0] || '';
    if (!pick) {
      const tag = tags.find(named) || tags[0] || cli.find(named) || '';
      // Prefer the owner/name spelling when the CLI knows it.
      pick = cli.find((k) => repoKey(k) === repoKey(tag)) || tag;
    }
    const repo = repoDisplay(pick);
    const key = repoKey(repo);
    db.prepare("UPDATE workspaces SET project_repo = ?, repos_json = ?, ignored_repos_json = '[]' WHERE id = ?").run(repo, JSON.stringify(repo ? [repo] : []), ws.id);
    for (const g of github) if (repoKey(g) !== key) db.prepare('DELETE FROM github_repos WHERE workspace_id = ? AND full_name = ?').run(ws.id, g);
    for (const k of cli) if (repoKey(k) !== key) db.prepare('DELETE FROM workspace_repos WHERE workspace_id = ? AND key = ?').run(ws.id, k);
  }
}

export function serializeWorkspace(row) {
  if (!row) return null;
  return {
    id: row.id,
    team_id: row.team_id,
    team_name: row.team_name,
    team_slug: row.team_slug,
    slug: row.slug,
    name: row.name,
    description: row.description,
    // One repo per project: the GitHub repo it works on and its one memory place.
    project_repo: row.project_repo || '',
    repos: row.project_repo ? [row.project_repo] : parseJson(row.repos_json, []),
    removed_repos: [],
    ai_brief: normalizeAiBrief(parseJson(row.ai_brief_json, {})),
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

/**
 * A project's standing brief for the local AI: where prod runs, plus extra
 * instructions. It is sent to the model provider, so it must hold no secrets.
 */
export function normalizeAiBrief(raw = {}) {
  const field = (key, max) => String(raw?.[key] ?? '').trim().slice(0, max);
  return {
    prod_url: field('prod_url', 300),
    prod_host: field('prod_host', 300),
    prod_dir: field('prod_dir', 300),
    instructions: field('instructions', 2000),
  };
}

export function serializeLearning(row) {
  if (!row) return null;
  return {
    id: row.id,
    workspace_id: row.workspace_id,
    kind: row.kind,
    scope: row.scope || 'team',
    source: row.source || 'agent',
    title: row.title,
    description: row.description,
    body: row.body,
    repo: row.repo,
    files: parseJson(row.files_json, []),
    tags: parseJson(row.tags_json, []),
    always_follow: Boolean(row.always_follow),
    replaces_id: row.replaces_id || null,
    author_id: row.author_id || null,
    author_name: row.author_name,
    reuse_count: Number(row.reuse_count || 0),
    status: row.status,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export function serializeBrand(row, workspaceId) {
  if (!row) return defaultBrand(workspaceId);
  return {
    workspace_id: row.workspace_id,
    website: row.website,
    tagline: row.tagline,
    logo_url: row.logo_url,
    colors: parseJson(row.colors_json, []),
    fonts: parseJson(row.fonts_json, []),
    voice: parseJson(row.voice_json, []),
    off_brand: parseJson(row.off_brand_json, []),
    updated_at: row.updated_at,
  };
}

export function serializeDeck(row) {
  if (!row) return null;
  return {
    id: row.id,
    workspace_id: row.workspace_id,
    slug: row.slug,
    title: row.title,
    subtitle: row.subtitle,
    audience: row.audience,
    notes: row.notes,
    slides: parseJson(row.slides_json, []),
    feedback: parseJson(row.feedback_json, []),
    created_by: row.created_by || null,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

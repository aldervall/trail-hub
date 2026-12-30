/**
 * Per-project integrations for the local AI: the GitHub App connection
 * (connect button, setup callback, webhook, repo toggles, findings) and MCP
 * servers (install, test, allow tools, remove).
 */

import { readJsonBody, sendJson } from './http-utils.js';
import { createGitHubClient, readState, signState, verifyWebhook } from './github.js';
import { isProjectRepo, projectRepo, repoIdentity, setProjectRepo } from './memory.js';
import { needsPerson, repoShortName } from './github-review.js';
import { findingText } from './issue-template.js';
import { saveMcpServer, serializeMcpServer } from './mcp-client.js';
import { decryptSecret } from './ai.js';
import { CLIENT_OPTIONS, formatClientConfig, parseMcpConfig } from './mcp-config.js';
import { findAccessibleWorkspace } from './auth.js';
import { nowIso, parseJson } from './db.js';

/** Admins and the project team's owners may change integrations. */
export function canManage(db, user, ws) {
  if (user?.role === 'admin') return true;
  const row = db.prepare('SELECT role FROM team_members WHERE team_id = ? AND user_id = ?').get(ws.team_id, user?.id);
  return row?.role === 'owner';
}

/** Reads every GitHub App installation of a project again and adds the repos it grants. */
export async function resyncGitHub(db, config, workspaceId, { fetchImpl = fetch, client = null } = {}) {
  if (!config.github?.enabled) return 0;
  const gh = client || createGitHubClient(config.github, { fetchImpl });
  let synced = 0;
  for (const { installation_id: installationId } of db.prepare('SELECT installation_id FROM github_installations WHERE workspace_id = ?').all(workspaceId)) {
    const repos = await gh.listInstallationRepos(installationId).catch(() => null);
    if (!repos) continue;
    syncRepos(db, workspaceId, installationId, repos);
    synced += repos.length;
  }
  return synced;
}

/**
 * One repo per project: of the repos an installation grants, only the project's
 * own repo is connected. The others are never added (one GitHub account install
 * is shared by every project linked to it). A project without a repo yet gets
 * the granted repo named like the project, if exactly one is.
 */
export function syncRepos(db, workspaceId, installationId, repos) {
  const ts = nowIso();
  if (!projectRepo(db, workspaceId)) {
    const ws = db.prepare('SELECT slug, name FROM workspaces WHERE id = ?').get(workspaceId);
    const names = new Set([repoIdentity(ws?.slug), repoIdentity(String(ws?.name || '').replace(/\s+/g, '-'))].filter(Boolean));
    const matches = repos.filter((r) => names.has(repoIdentity(r.full_name)));
    if (matches.length === 1) setProjectRepo(db, workspaceId, matches[0].full_name);
  }
  const mine = repos.find((r) => isProjectRepo(db, workspaceId, r.full_name));
  if (mine) {
    const fullName = String(mine.full_name);
    // The repo's real owner/name replaces a bare name the CLI may have set.
    setProjectRepo(db, workspaceId, fullName);
    db.prepare(
      `INSERT INTO github_repos (workspace_id, full_name, installation_id, default_branch, enabled, review_prs, sweep, created_at)
       VALUES (?, ?, ?, ?, 1, 1, 0, ?)
       ON CONFLICT(workspace_id, full_name) DO UPDATE SET installation_id = excluded.installation_id, default_branch = excluded.default_branch`,
    ).run(workspaceId, fullName, String(installationId), mine.default_branch || 'main', ts);
    db.prepare('INSERT OR IGNORE INTO workspace_repos (workspace_id, key, name, added_by, created_at) VALUES (?, ?, ?, ?, ?)').run(
      workspaceId,
      `github.com/${fullName}`.toLowerCase(),
      mine.name || repoShortName(fullName),
      'GitHub App',
      ts,
    );
  }
  // Everything else this installation had connected here goes: not the project's repo, or no longer granted.
  for (const row of db.prepare('SELECT full_name FROM github_repos WHERE workspace_id = ? AND installation_id = ?').all(workspaceId, String(installationId))) {
    if (!mine || row.full_name !== mine.full_name) db.prepare('DELETE FROM github_repos WHERE workspace_id = ? AND full_name = ?').run(workspaceId, row.full_name);
  }
}

function githubStatus(db, config, ws) {
  const installs = db.prepare('SELECT installation_id, account_login, created_at FROM github_installations WHERE workspace_id = ?').all(ws.id);
  const repos = db.prepare('SELECT * FROM github_repos WHERE workspace_id = ? ORDER BY full_name').all(ws.id);
  const counts = Object.fromEntries(
    db
      .prepare("SELECT status, COUNT(*) AS c FROM github_findings WHERE workspace_id = ? AND kind != 'pr_summary' GROUP BY status")
      .all(ws.id)
      .map((r) => [r.status, Number(r.c)]),
  );
  return {
    configured: Boolean(config.github?.enabled),
    app: config.github?.appSlug || '',
    project_repo: projectRepo(db, ws.id),
    installations: installs,
    repos: repos.map((r) => ({
      full_name: r.full_name,
      default_branch: r.default_branch,
      enabled: Boolean(r.enabled),
      review_prs: Boolean(r.review_prs),
      sweep: Boolean(r.sweep),
      auto_fix: Boolean(r.auto_fix),
      auto_merge: Boolean(r.auto_merge),
      bump_version: Boolean(r.bump_version),
      make_releases: Boolean(r.make_releases),
      improve_readme: Boolean(r.improve_readme),
      readme: parseJson(r.readme_json, {}),
      last_sweep_at: r.last_sweep_at,
    })),
    findings: counts,
  };
}

/**
 * The installation id arrives in the address bar, so anyone could type another team's. Admins may
 * connect any; others only one they installed or changed on GitHub since they pressed Connect, or
 * one that is already on a project they manage.
 */
function mayConnect(db, user, installationId, install, since) {
  if (user.role === 'admin') return true;
  const changed = Math.max(Date.parse(install?.created_at) || 0, Date.parse(install?.updated_at) || 0);
  if (changed >= since - 60_000) return true; // GitHub's clock may differ a little
  return db
    .prepare('SELECT workspace_id FROM github_installations WHERE installation_id = ?')
    .all(installationId)
    .some((row) => {
      const ws = findAccessibleWorkspace(db, user, row.workspace_id);
      return ws && canManage(db, user, ws);
    });
}

/** GET /api/v1/github/setup: GitHub sends the browser back here after an install. */
export async function handleGitHubSetup(db, config, res, url, user, { fetchImpl = fetch, client = null } = {}) {
  const fail = (msg) => {
    res.writeHead(302, { Location: `/#github-error=${encodeURIComponent(msg)}` });
    res.end();
  };
  if (!config.github?.enabled) return fail('GitHub App is not configured on this hub');
  const state = readState(config.sessionSecret, url.searchParams.get('state'));
  const installationId = String(url.searchParams.get('installation_id') || '').replace(/\D/g, '');
  if (!state || state.userId !== user.id || !installationId) return fail('The GitHub connection link expired or was not yours; try again');
  const wsRow = findAccessibleWorkspace(db, user, state.workspaceId);
  if (!wsRow || !canManage(db, user, wsRow)) return fail('You cannot manage that project');
  const gh = client || createGitHubClient(config.github, { fetchImpl });
  try {
    const install = await gh.getInstallation(installationId);
    if (!mayConnect(db, user, installationId, install, state.issuedAt)) {
      return fail('That GitHub installation was not set up just now and is not on a project you manage; ask a hub admin to connect it');
    }
    const repos = await gh.listInstallationRepos(installationId);
    db.prepare(
      'INSERT OR REPLACE INTO github_installations (workspace_id, installation_id, account_login, created_by, created_at) VALUES (?, ?, ?, ?, ?)',
    ).run(wsRow.id, installationId, install?.account?.login || '', user.id, nowIso());
    syncRepos(db, wsRow.id, installationId, repos);
  } catch (err) {
    return fail(`GitHub: ${err.message}`);
  }
  res.writeHead(302, { Location: `/#w=${encodeURIComponent(wsRow.slug)}&tab=integrations` });
  res.end();
}

/** POST /api/github/webhook: no session, verified with the webhook secret. */
const SUMMON_ROLES = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);
const escapeRe = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * An "@AI-vall" mention (GITHUB_SUMMON, or the app's own @<slug>[bot]) from the
 * repo team in a new or edited issue, or a new comment on an issue or PR.
 * Bots and people outside the team never summon it. Returns what to queue, or null.
 */
export function summonFrom(config, event, body) {
  const names = [config.github?.summon || '@AI-vall', config.github?.appSlug ? `@${config.github.appSlug}[bot]` : ''].filter(Boolean);
  const re = new RegExp(`(^|[^\\w-])(${names.map(escapeRe).join('|')})(?![\\w-])`, 'i');
  let text = '';
  let author = null;
  let association = '';
  let commentId = '';
  const issue = body?.issue;
  if (event === 'issue_comment' && body.action === 'created') {
    text = body.comment?.body || '';
    author = body.comment?.user;
    association = body.comment?.author_association;
    commentId = String(body.comment?.id || '');
  } else if (event === 'issues' && ['opened', 'edited'].includes(body?.action)) {
    text = `${issue?.title || ''}\n${issue?.body || ''}`;
    author = issue?.user;
    association = issue?.author_association;
    if (body.action === 'edited') {
      // Only the issue's author, and only when the edit added the mention (not every later typo fix).
      if (body.sender?.login !== issue?.user?.login) return null;
      const before = `${body.changes?.title?.from ?? issue?.title ?? ''}\n${body.changes?.body?.from ?? issue?.body ?? ''}`;
      if (re.test(before)) return null;
    }
  } else {
    return null;
  }
  if (!issue?.number || !body.repository?.full_name || !re.test(text)) return null;
  if (author?.type === 'Bot' || /\[bot\]$/.test(author?.login || '')) return null;
  if (!SUMMON_ROLES.has(String(association || ''))) return null;
  return {
    repo: body.repository.full_name,
    number: Number(issue.number),
    pull: Boolean(issue.pull_request),
    request: String(text).slice(0, 4000),
    by: author?.login || '',
    commentId,
  };
}

export async function handleGitHubWebhook(db, config, req, res, improvements, { fetchImpl = fetch, client = null } = {}) {
  if (!config.github?.enabled) return sendJson(res, 404, { error: 'GitHub App is not configured' });
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > 5 * 1024 * 1024) return sendJson(res, 413, { error: 'Payload too large' });
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks);
  if (!verifyWebhook(config.github.webhookSecret, raw, req.headers['x-hub-signature-256'])) {
    return sendJson(res, 401, { error: 'Bad signature' });
  }
  let body;
  try {
    body = JSON.parse(raw.toString('utf8'));
  } catch {
    return sendJson(res, 400, { error: 'Invalid JSON' });
  }
  const event = String(req.headers['x-github-event'] || '');
  const installationId = String(body.installation?.id || '');

  if (event === 'pull_request' && ['opened', 'synchronize', 'reopened', 'ready_for_review'].includes(body.action)) {
    const queued = improvements?.enqueuePull?.(body.repository?.full_name, body.pull_request?.number) || 0;
    return sendJson(res, 202, { queued });
  }
  // "@AI-vall …" from the repo team on an issue or a PR comment: do it first.
  const summoned = summonFrom(config, event, body);
  if (summoned) {
    const queued = (await improvements?.summon?.(summoned)) || 0;
    return sendJson(res, 202, { queued });
  }
  if (event === 'installation' && body.action === 'deleted' && installationId) {
    db.prepare('DELETE FROM github_repos WHERE installation_id = ?').run(installationId);
    db.prepare('DELETE FROM github_installations WHERE installation_id = ?').run(installationId);
    return sendJson(res, 200, { ok: true });
  }
  if ((event === 'installation_repositories' || event === 'installation') && installationId) {
    const gh = client || createGitHubClient(config.github, { fetchImpl });
    const repos = await gh.listInstallationRepos(installationId).catch(() => null);
    if (repos) {
      for (const row of db.prepare('SELECT workspace_id FROM github_installations WHERE installation_id = ?').all(installationId)) {
        syncRepos(db, row.workspace_id, installationId, repos);
      }
    }
    return sendJson(res, 200, { ok: true });
  }
  return sendJson(res, 200, { ignored: event });
}

/** Workspace routes under /github and /mcp-servers (api.js routes by prefix). */
export async function handleWorkspaceIntegrations({ db, config, req, res, method, sub, ws, wsRow, user, improvements, mcpPool }) {
  const manage = canManage(db, user, wsRow);
  const deny = () => sendJson(res, 403, { error: 'Only admins and project owners can change integrations' });

  // ── GitHub ───────────────────────────────────────────────
  if (sub === '/github' && method === 'GET') return sendJson(res, 200, { ...githubStatus(db, config, ws), can_manage: manage });

  if (sub === '/github/connect' && method === 'POST') {
    if (!manage) return deny();
    if (!config.github?.enabled) return sendJson(res, 409, { error: 'The GitHub App is not configured on this hub yet (see README: GitHub App).' });
    const state = signState(config.sessionSecret, { workspaceId: ws.id, userId: user.id });
    const web = config.github.webUrl || 'https://github.com';
    return sendJson(res, 200, { url: `${web}/apps/${encodeURIComponent(config.github.appSlug)}/installations/new?state=${encodeURIComponent(state)}` });
  }

  if (sub === '/github' && method === 'DELETE') {
    if (!manage) return deny();
    db.prepare('DELETE FROM github_repos WHERE workspace_id = ?').run(ws.id);
    db.prepare('DELETE FROM github_installations WHERE workspace_id = ?').run(ws.id);
    return sendJson(res, 200, { ok: true });
  }

  // The repos the project's GitHub installations grant: what the "Project repo" dropdown offers.
  if (sub === '/github/available' && method === 'GET') {
    if (!config.github?.enabled) return sendJson(res, 200, { project_repo: projectRepo(db, ws.id), repos: [] });
    const gh = improvements?.reviewer?.client || createGitHubClient(config.github);
    const repos = [];
    for (const { installation_id: id, account_login: account } of db.prepare('SELECT installation_id, account_login FROM github_installations WHERE workspace_id = ?').all(ws.id)) {
      const granted = await gh.listInstallationRepos(id).catch(() => []);
      for (const r of granted || []) repos.push({ full_name: r.full_name, installation_id: String(id), account });
    }
    repos.sort((a, b) => a.full_name.localeCompare(b.full_name));
    return sendJson(res, 200, { project_repo: projectRepo(db, ws.id), repos });
  }

  // Choose the project's one repo. GitHub work, the TV folder map and CLI syncs all follow it.
  if (sub === '/github/repo' && method === 'PUT') {
    if (!manage) return deny();
    const body = await readJsonBody(req, config.maxBodyBytes);
    const wanted = String(body.full_name || '').trim();
    if (!/^[\w.-]+\/[\w.-]+$/.test(wanted)) return sendJson(res, 400, { error: 'Pick a repository as owner/name' });
    const gh = improvements?.reviewer?.client || createGitHubClient(config.github);
    for (const { installation_id: id } of db.prepare('SELECT installation_id FROM github_installations WHERE workspace_id = ?').all(ws.id)) {
      const granted = (await gh.listInstallationRepos(id).catch(() => [])) || [];
      if (!granted.some((r) => r.full_name === wanted)) continue;
      const before = projectRepo(db, ws.id);
      if (repoIdentity(before) !== repoIdentity(wanted)) {
        // A different repo: the old one's GitHub work and CLI link stop here.
        db.prepare('DELETE FROM github_repos WHERE workspace_id = ?').run(ws.id);
        db.prepare('DELETE FROM workspace_repos WHERE workspace_id = ?').run(ws.id);
      }
      setProjectRepo(db, ws.id, wanted);
      syncRepos(db, ws.id, id, granted);
      return sendJson(res, 200, githubStatus(db, config, ws));
    }
    return sendJson(res, 404, { error: `${wanted} is not granted to this project's GitHub App installation` });
  }

  if (sub === '/github/repos' && method === 'PATCH') {
    if (!manage) return deny();
    const body = await readJsonBody(req, config.maxBodyBytes);
    const row = db.prepare('SELECT * FROM github_repos WHERE workspace_id = ? AND full_name = ?').get(ws.id, String(body.full_name || ''));
    if (!row) return sendJson(res, 404, { error: 'Repository not connected to this project' });
    const flag = (key) => (body[key] === undefined ? row[key] : body[key] ? 1 : 0);
    db.prepare('UPDATE github_repos SET enabled = ?, review_prs = ?, sweep = ?, auto_fix = ?, auto_merge = ?, bump_version = ?, make_releases = ?, improve_readme = ? WHERE workspace_id = ? AND full_name = ?').run(
      flag('enabled'),
      flag('review_prs'),
      flag('sweep'),
      flag('auto_fix'),
      flag('auto_merge'),
      flag('bump_version'),
      flag('make_releases'),
      flag('improve_readme'),
      ws.id,
      row.full_name,
    );
    return sendJson(res, 200, githubStatus(db, config, ws));
  }

  // "Improve now": the README goes first in the next pass, whether its switch is on or not.
  if (sub === '/github/readme' && method === 'POST') {
    if (!manage) return deny();
    const body = await readJsonBody(req, config.maxBodyBytes);
    const row = db.prepare('SELECT * FROM github_repos WHERE workspace_id = ? AND full_name = ? AND enabled = 1').get(ws.id, String(body.full_name || ''));
    if (!row || !improvements?.reviewer) return sendJson(res, 404, { error: 'Repository is not connected to this project, or not active' });
    const open = improvements.reviewer.openReadmePull(row);
    if (open) return sendJson(res, 409, { error: 'A README pull request is already open. Merge or close it first.', url: open.github_url });
    db.prepare('UPDATE github_repos SET readme_json = ? WHERE workspace_id = ? AND full_name = ?').run(
      JSON.stringify({ ...parseJson(row.readme_json, {}), requested: true }),
      ws.id,
      row.full_name,
    );
    const started = Boolean(improvements.githubSoon?.());
    return sendJson(res, 200, { ...githubStatus(db, config, ws), started });
  }

  // Folder coverage of the sweep for one repo (TV view). Reads the repo tree through the reviewer's cache.
  if (sub === '/github/folders' && method === 'GET') {
    const repo = new URL(req.url, 'http://x').searchParams.get('repo') || '';
    const repoRow = db.prepare('SELECT * FROM github_repos WHERE workspace_id = ? AND full_name = ? AND enabled = 1').get(ws.id, repo);
    if (!repoRow || !improvements?.reviewer) return sendJson(res, 404, { error: 'Repository is not connected to this project' });
    try {
      const folders = await improvements.reviewer.repoFolders(ws, repoRow);
      return sendJson(res, 200, { ...folders, web_url: config.github?.webUrl || 'https://github.com' });
    } catch {
      return sendJson(res, 502, { error: 'Could not read the repository tree from GitHub' });
    }
  }

  if (sub === '/github/findings' && method === 'GET') {
    const url = new URL(req.url, 'http://x');
    const asked = url.searchParams.get('status') || 'pending';
    // 'person' and 'queue' split the pending ones: what only a person can decide, and what the AI will get to.
    const split = asked === 'person' || asked === 'queue';
    const status = split ? 'pending' : asked;
    const repoRows = new Map(db.prepare('SELECT * FROM github_repos WHERE workspace_id = ?').all(ws.id).map((r) => [r.full_name, r]));
    const rows = db
      .prepare(
        `SELECT * FROM github_findings WHERE workspace_id = ? AND kind != 'pr_summary' ${status === 'all' ? '' : 'AND status = ?'}
         ORDER BY updated_at DESC ${split ? '' : 'LIMIT 100'}`,
      )
      .all(...(status === 'all' ? [ws.id] : [ws.id, status]))
      .filter((r) => !split || needsPerson(config.github, repoRows.get(r.repo), r) === (asked === 'person'));
    return sendJson(res, 200, {
      total: rows.length,
      findings: rows.slice(0, 100).map(({ extra_json, ...r }) => {
        const extra = parseJson(extra_json, {});
        return { ...r, body: findingText({ ...extra, body: r.body }), reason: extra.reason || '' };
      }),
    });
  }

  const findingMatch = sub.match(/^\/github\/findings\/([^/]+)\/(post|dismiss)$/);
  if (findingMatch && method === 'POST') {
    if (!manage) return deny();
    const row = db.prepare("SELECT * FROM github_findings WHERE id = ? AND workspace_id = ? AND status IN ('pending', 'rejected')").get(findingMatch[1], ws.id);
    if (!row) return sendJson(res, 404, { error: 'Finding not found or no longer pending' });
    if (findingMatch[2] === 'dismiss') {
      db.prepare("UPDATE github_findings SET status = 'dismissed', updated_at = ? WHERE id = ?").run(nowIso(), row.id);
      return sendJson(res, 200, { ok: true });
    }
    const repoRow = db.prepare('SELECT * FROM github_repos WHERE workspace_id = ? AND full_name = ?').get(ws.id, row.repo);
    if (!repoRow || !improvements?.reviewer) return sendJson(res, 409, { error: 'GitHub is not connected for this repository' });
    try {
      const issue = await improvements.reviewer.openFinding(ws, repoRow, row);
      return sendJson(res, 200, { ok: true, url: issue?.html_url || '' });
    } catch (err) {
      return sendJson(res, 502, { error: err.message });
    }
  }

  // ── MCP servers ──────────────────────────────────────────
  if (sub === '/mcp-servers' && method === 'GET') {
    const rows = db.prepare('SELECT * FROM workspace_mcp_servers WHERE workspace_id = ? ORDER BY name').all(ws.id);
    return sendJson(res, 200, { servers: rows.map(serializeMcpServer), can_manage: manage, can_install_stdio: user.role === 'admin' });
  }

  // Parse configs from other clients without writing anything: the UI previews
  // this before installing, and secret values are never sent back to the page.
  if (sub === '/mcp-servers/parse' && method === 'POST') {
    const body = await readJsonBody(req, config.maxBodyBytes);
    try {
      const { entries, warnings } = parseMcpConfig(body.config, { name: body.name || '', index: body.index ?? null });
      return sendJson(res, 200, {
        entries: entries.map((entry) => ({
          name: entry.name,
          transport: entry.transport,
          url: entry.url,
          command: entry.command,
          headers: Object.fromEntries(Object.keys(entry.headers).map((key) => [key, '<hidden>'])),
          env: entry.env.map(([key]) => [key, '<hidden>']),
          requires_admin: entry.transport === 'stdio' && user.role !== 'admin',
        })),
        warnings,
      });
    } catch (err) {
      return sendJson(res, 400, { error: err.message });
    }
  }

  if (sub === '/mcp-servers' && method === 'POST') {
    if (!manage) return deny();
    const body = await readJsonBody(req, config.maxBodyBytes);
    let input = body;
    if (body.config !== undefined) {
      try {
        const { entries } = parseMcpConfig(body.config, { name: body.name || '', index: body.index ?? null });
        if (entries.length !== 1) return sendJson(res, 400, { error: 'Choose one server from this config to install' });
        input = entries[0];
      } catch (err) {
        return sendJson(res, 400, { error: err.message });
      }
    }
    const transport = { 'streamable-http': 'http', remote: 'http', local: 'stdio' }[input.transport] || input.transport;
    // stdio servers run third-party code inside the hub container: admins only.
    if (transport === 'stdio' && user.role !== 'admin') return sendJson(res, 403, { error: 'Only admins can install local (stdio) MCP servers' });
    try {
      const id = saveMcpServer(db, config, ws.id, user, input);
      const server = mcpPool ? await mcpPool.test(id) : serializeMcpServer(db.prepare('SELECT * FROM workspace_mcp_servers WHERE id = ?').get(id));
      return sendJson(res, 201, { server });
    } catch (err) {
      const status = String(err.message).includes('UNIQUE') ? 409 : err.status || 400;
      return sendJson(res, status, { error: status === 409 ? 'A server with that name already exists' : err.message });
    }
  }

  const configMatch = sub.match(/^\/mcp-servers\/([^/]+)\/config$/);
  if (configMatch && method === 'GET') {
    const row = db.prepare('SELECT * FROM workspace_mcp_servers WHERE id = ? AND workspace_id = ?').get(configMatch[1], ws.id);
    if (!row) return sendJson(res, 404, { error: 'MCP server not found' });
    const client = new URL(req.url, 'http://x').searchParams.get('client') || 'claude';
    const option = CLIENT_OPTIONS.find((c) => c.id === client);
    if (!option) return sendJson(res, 400, { error: 'Unknown MCP client' });
    try {
      const text = formatClientConfig(
        {
          name: row.name,
          transport: row.transport,
          url: row.url,
          command: serializeMcpServer(row).command,
          headers: parseJson(decryptSecret(row.headers_enc, config.sessionSecret), {}),
          env: parseJson(decryptSecret(row.env_enc, config.sessionSecret), {}),
        },
        client,
      );
      return sendJson(res, 200, { text, filename: option.filename, client });
    } catch (err) {
      return sendJson(res, 400, { error: err.message });
    }
  }

  const mcpMatch = sub.match(/^\/mcp-servers\/([^/]+)(\/test)?$/);
  if (mcpMatch) {
    const row = db.prepare('SELECT * FROM workspace_mcp_servers WHERE id = ? AND workspace_id = ?').get(mcpMatch[1], ws.id);
    if (!row) return sendJson(res, 404, { error: 'MCP server not found' });
    if (!manage) return deny();
    if (row.transport === 'stdio' && user.role !== 'admin' && method !== 'GET') {
      return sendJson(res, 403, { error: 'Only admins can change local (stdio) MCP servers' });
    }
    if (mcpMatch[2] && method === 'POST') {
      return sendJson(res, 200, { server: mcpPool ? await mcpPool.test(row.id) : serializeMcpServer(row) });
    }
    if (!mcpMatch[2] && method === 'PATCH') {
      const body = await readJsonBody(req, config.maxBodyBytes);
      let input = body;
      if (body.config !== undefined) {
        try {
          const { entries } = parseMcpConfig(body.config, { name: body.name || '', index: body.index ?? null });
          if (entries.length !== 1) return sendJson(res, 400, { error: 'Choose one server from this config to install' });
          input = entries[0];
        } catch (err) {
          return sendJson(res, 400, { error: err.message });
        }
      }
      const transport = { 'streamable-http': 'http', remote: 'http', local: 'stdio' }[input.transport] || input.transport || row.transport;
      if (transport === 'stdio' && user.role !== 'admin') return sendJson(res, 403, { error: 'Only admins can change local (stdio) MCP servers' });
      try {
        saveMcpServer(db, config, ws.id, user, input, row);
      } catch (err) {
        return sendJson(res, err.status || 400, { error: err.message });
      }
      mcpPool?.evict(row.id);
      return sendJson(res, 200, { server: serializeMcpServer(db.prepare('SELECT * FROM workspace_mcp_servers WHERE id = ?').get(row.id)) });
    }
    if (!mcpMatch[2] && method === 'DELETE') {
      mcpPool?.evict(row.id);
      db.prepare('DELETE FROM workspace_mcp_servers WHERE id = ?').run(row.id);
      return sendJson(res, 200, { ok: true });
    }
  }
  return sendJson(res, 404, { error: 'Not found' });
}


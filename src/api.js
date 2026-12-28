import { randomUUID } from 'node:crypto';
import { unlinkSync } from 'node:fs';
import {
  SESSION_COOKIE,
  authenticateRequest,
  canDeleteWorkspace,
  createSession,
  createUserWithStarterWorkspace,
  deleteSession,
  findAccessibleWorkspace,
  generateApiToken,
  getAccessibleWorkspaces,
  hasAnyUsers,
  hashPassword,
  logActivity,
  lookupHostname,
  parseCookies,
  uniqueSlug,
  verifyPassword,
} from './auth.js';
import { defaultBrand, normalizeAiBrief, nowIso, serializeWorkspace, slugify } from './db.js';
import {
  buildMemoryGraph,
  createLearning,
  createLearningLink,
  deleteLearning,
  deleteLearningLink,
  getTeamOverview,
  listLearnings,
  rankLearnings,
  repoIdentity,
  setProjectRepo,
  repoNodeIdFor,
  updateLearning,
} from './memory.js';
import { allTargetsOff, localTargets } from './local-llm.js';
import { aiOptions, projectAiOptions, saveAiOption, saveProjectAiOption } from './ai-options.js';
import { saveAiSchedule } from './ai-schedules.js';
import { saveLocalAiSwitch } from './local-ai-switches.js';
import { workerView } from './ai-status.js';
import {
  clearClaudeGateway,
  getClaudeGatewayStatus,
  saveClaudeGateway,
  testClaudeGateway,
} from './local-ai-claude.js';
import { checkDiffAgainstMemories } from './memory-guard.js';
import { rankLearningsSemantic } from './embeddings.js';
import { handleGitHubSetup, handleWorkspaceIntegrations, canManage } from './integrations-api.js';
import { CLIENT_OPTIONS, formatClientConfig } from './mcp-config.js';
import {
  applyLearningSuggestion,
  dismissLearningSuggestion,
  listSuggestions,
  revertLearningSuggestion,
} from './curation.js';
import {
  createDeck,
  createMediaAsset,
  deleteDeck,
  deleteMediaAsset,
  ensurePreparedDeck,
  getBrand,
  getDeck,
  listDecks,
  listMediaAssets,
  renderDeckHtml,
  updateDeck,
  upsertBrand,
} from './slides.js';
import { downloadLogoToUploads, fetchBrandFromWebsite } from './brand-fetch.js';
import {
  HUB_CLAUDE_PROVIDER_ID,
  PROVIDER_PRESETS,
  buildCliHandoffPrompt,
  chatWithDeckAi,
  clearDeckChat,
  createAiProvider,
  deleteAiProvider,
  fetchProviderModels,
  fetchProviderQuota,
  getHubClaudeSlideProvider,
  getLocalUsage,
  getProviderForUser,
  iterateDeckWithAi,
  listAiProviders,
  listDeckChat,
  providerSecret,
  updateAiProvider,
  testAiProvider,
} from './ai.js';
import { makeCookieHeader, readJsonBody, saveBase64Image, sendJson, sendText } from './http-utils.js';

export function buildProjectSnippets(publicUrl, workspace, client = 'claude') {
  const mcpUrl = `${publicUrl}/mcp?workspace=${encodeURIComponent(workspace.slug)}`;
  const option = CLIENT_OPTIONS.find((c) => c.id === client) || CLIENT_OPTIONS[0];
  const mcpJson = formatClientConfig(
    {
      name: 'trail-hub',
      transport: 'http',
      url: mcpUrl,
      headers: { Authorization: 'Bearer <YOUR_DEVICE_TOKEN>' },
    },
    option.id,
    { includeSecrets: true },
  );

  const agentsSnippet = `## Project Memory & Brand (Trail Hub)

This repository belongs to workspace \`${workspace.slug}\` on \`${publicUrl}\`.

- Before exploring or deciding anything non-trivial, call \`get_context\` with your task (and optional \`files\`).
- Always follow rules returned with \`always_follow: true\`.
- Before committing or opening a PR, run \`check_diff\` with your diff or changed files against the team's learnings and guardrails.
- When you discover an important architectural decision, root cause, or rule worth remembering across machines, offer to save it with \`save_learning\` (use \`scope: "personal"\` for machine-specific preferences).
- Before creating marketing copy, docs, or slide decks, call \`get_brand\` and \`make_collateral\`. You can save or update decks directly via \`save_deck\`.`;

  const trailConfig = JSON.stringify(
    {
      server: publicUrl,
      workspace: workspace.slug,
      mcpUrl,
    },
    null,
    2,
  );

  return {
    mcpUrl,
    mcpJson,
    client: option.id,
    filename: option.filename,
    clients: CLIENT_OPTIONS.map(({ id, label }) => ({ id, label })),
    agentsSnippet,
    trailConfig,
  };
}

const chatJobs = new Map();

/** Remove uploaded images owned only by this project (brand logo and media assets). */
function deleteWorkspaceUploads(db, config, workspaceId) {
  const rows = db
    .prepare('SELECT url FROM media_assets WHERE workspace_id = ?')
    .all(workspaceId);
  const brand = db
    .prepare('SELECT logo_url FROM brands WHERE workspace_id = ?')
    .get(workspaceId);
  const urls = [...rows.map((row) => row.url), brand?.logo_url || ''];
  for (const url of new Set(urls)) {
    // Only locally uploaded UUID files; never touch external logos or paths.
    const match = String(url).match(
      /^\/uploads\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(png|jpg|webp|svg|gif))$/i,
    );
    if (!match) continue;
    try {
      unlinkSync(`${config.uploadsDir}/${match[1]}`);
    } catch {
      /* file may already be gone; deletion must not fail because of it */
    }
  }
}

function pruneChatJobs() {
  const cutoff = Date.now() - 15 * 60_000;
  for (const [id, job] of chatJobs.entries()) {
    if (job.createdAt < cutoff) chatJobs.delete(id);
  }
}

export async function handleApiRequest(
  db,
  config,
  req,
  res,
  url,
  oidcHandler = null,
  fetchImpl = fetch,
  liveHub = null,
  improvements = null,
  mcpPool = null,
) {
  const path = url.pathname;
  const method = req.method.toUpperCase();

  try {
    // Public auth / setup routes
    if (path === '/api/v1/auth/status' && method === 'GET') {
      const auth = authenticateRequest(db, req, config);
      return sendJson(res, 200, {
        initialized: hasAnyUsers(db),
        authenticated: Boolean(auth),
        user: auth?.user || null,
        publicUrl: config.publicUrl,
        oidc: {
          enabled: Boolean(config.oidc?.enabled),
          providerName: config.oidc?.providerName || 'SSO',
          loginUrl: '/api/v1/auth/oidc/login',
          // Only for a signed-in browser: whether this account can be connected to the provider.
          canConnect: Boolean(config.oidc?.enabled && oidcHandler && auth?.authType === 'session' && !oidcHandler.isLinked(auth.user.id)),
          redirectUri: config.oidc?.redirectUri || '',
          disableLocalLogin: Boolean(config.oidc?.disableLocalLogin),
        },
      });
    }

    if (path === '/api/v1/auth/oidc/login' && method === 'GET' && oidcHandler) {
      return oidcHandler.handleLogin(req, res);
    }

    if (path === '/api/v1/auth/oidc/callback' && method === 'GET' && oidcHandler) {
      return oidcHandler.handleCallback(req, res, url);
    }

    if (path === '/api/v1/auth/setup' && method === 'POST') {
      if (hasAnyUsers(db)) {
        return sendJson(res, 409, { error: 'Already initialized' });
      }
      const body = await readJsonBody(req, config.maxBodyBytes);
      const username = String(body.username || '').trim();
      const password = String(body.password || '');
      if (username.length < 2 || password.length < 6) {
        return sendJson(res, 400, {
          error: 'Username (min 2 chars) and password (min 6 chars) are required',
        });
      }
      const created = createUserWithStarterWorkspace(db, {
        username,
        password,
        displayName: body.display_name || username,
        role: 'admin',
        teamName: body.team_name || config.defaultTeamName,
        workspaceName: body.workspace_name || 'Main Project',
      });
      const session = createSession(db, created.user.id, config.sessionTtlMs);
      return sendJson(
        res,
        201,
        created,
        {
          'Set-Cookie': makeCookieHeader(SESSION_COOKIE, session.token, {
            maxAge: config.sessionTtlMs / 1000,
            secure: config.cookieSecure,
          }),
        },
      );
    }

    if (path === '/api/v1/auth/login' && method === 'POST') {
      if (config.oidc?.disableLocalLogin) {
        return sendJson(res, 403, { error: 'Local password login is disabled; sign in with SSO.' });
      }
      const body = await readJsonBody(req, config.maxBodyBytes);
      const username = String(body.username || '').trim().toLowerCase();
      const password = String(body.password || '');
      const row = db.prepare('SELECT * FROM users WHERE username = ?').get(username);
      if (!row || !verifyPassword(password, row.password_hash)) {
        return sendJson(res, 401, { error: 'Invalid username or password' });
      }
      const session = createSession(db, row.id, config.sessionTtlMs);
      return sendJson(
        res,
        200,
        {
          user: {
            id: row.id,
            username: row.username,
            display_name: row.display_name,
            role: row.role,
          },
        },
        {
          'Set-Cookie': makeCookieHeader(SESSION_COOKIE, session.token, {
            maxAge: config.sessionTtlMs / 1000,
            secure: config.cookieSecure,
          }),
        },
      );
    }

    if (path === '/api/v1/auth/logout' && method === 'POST') {
      const cookies = parseCookies(req.headers.cookie);
      deleteSession(db, cookies[SESSION_COOKIE]);
      liveHub?.recheck();
      return sendJson(
        res,
        200,
        { ok: true },
        {
          'Set-Cookie': makeCookieHeader(SESSION_COOKIE, '', {
            maxAge: 0,
            secure: config.cookieSecure,
          }),
        },
      );
    }

    // Public TV Pairing initiation & claim (no keyboard/password needed on TV)
    if (path === '/api/v1/tv/pair' && method === 'POST') {
      if (!liveHub) return sendJson(res, 503, { error: 'Live hub unavailable' });
      const pairing = liveHub.createTvPairing();
      return sendJson(res, 201, {
        ...pairing,
        pair_url: `${config.publicUrl}/#pair=${encodeURIComponent(pairing.code)}`,
      });
    }

    const tvClaimMatch = path.match(/^\/api\/v1\/tv\/pair\/([^/]+)\/claim$/);
    if (tvClaimMatch && method === 'POST') {
      if (!liveHub) return sendJson(res, 503, { error: 'Live hub unavailable' });
      const body = await readJsonBody(req, config.maxBodyBytes);
      const result = liveHub.claimTvPairing(decodeURIComponent(tvClaimMatch[1]), body.poll_secret);
      if (result.status === 'pending') {
        return sendJson(res, 200, { status: 'pending' });
      }
      if (result.status === 'approved' && result.user) {
        const session = createSession(db, result.user.id, Math.max(config.sessionTtlMs, 30 * 86400 * 1000));
        return sendJson(
          res,
          200,
          { status: 'approved', user: result.user },
          {
            'Set-Cookie': makeCookieHeader(SESSION_COOKIE, session.token, {
              maxAge: Math.max(Math.floor(config.sessionTtlMs / 1000), 30 * 86400),
              secure: config.cookieSecure,
            }),
          },
        );
      }
      return sendJson(res, result.status === 'forbidden' ? 403 : 410, { status: result.status });
    }

    // Authenticated routes below
    const auth = authenticateRequest(db, req, config);
    if (!auth) {
      return sendJson(res, 401, { error: 'Authentication required' });
    }
    const { user } = auth;

    if (path === '/api/v1/auth/oidc/link' && method === 'POST' && oidcHandler) {
      return await oidcHandler.handleLink(res, auth);
    }

    const tvApproveMatch = path.match(/^\/api\/v1\/tv\/pair\/([^/]+)\/approve$/);
    if (tvApproveMatch && method === 'POST') {
      if (!liveHub) return sendJson(res, 503, { error: 'Live hub unavailable' });
      const result = liveHub.approveTvPairing(decodeURIComponent(tvApproveMatch[1]), user);
      if (!result.ok) return sendJson(res, 400, { error: result.error });
      return sendJson(res, 200, result);
    }

    if (path === '/api/v1/auth/token-cookie' && method === 'POST') {
      const session = createSession(db, user.id, config.sessionTtlMs);
      return sendJson(
        res,
        200,
        { ok: true, user },
        {
          'Set-Cookie': makeCookieHeader(SESSION_COOKIE, session.token, {
            maxAge: config.sessionTtlMs / 1000,
            secure: config.cookieSecure,
          }),
        },
      );
    }

    // Tokens (per-device MCP access)
    if (path === '/api/v1/tokens' && method === 'GET') {
      const rows = db
        .prepare(
          `SELECT t.id, t.name, t.prefix, t.kind, t.hostname, t.last_ip, t.default_workspace_id,
                  w.slug AS default_workspace_slug, w.name AS default_workspace_name,
                  t.last_used_at, t.created_at
           FROM api_tokens t
           LEFT JOIN workspaces w ON w.id = t.default_workspace_id
           WHERE t.user_id = ?
           ORDER BY t.created_at DESC`,
        )
        .all(user.id);
      // Fill in hostnames we haven't resolved yet (bounded, cached on the row).
      await Promise.all(
        rows
          .filter((t) => t.last_ip && !t.hostname)
          .map(async (t) => {
            t.hostname = await lookupHostname(t.last_ip);
            if (t.hostname) {
              db.prepare('UPDATE api_tokens SET hostname = ? WHERE id = ?').run(t.hostname, t.id);
            }
          }),
      );
      return sendJson(res, 200, { tokens: rows });
    }

    if (path === '/api/v1/tokens' && method === 'POST') {
      const body = await readJsonBody(req, config.maxBodyBytes);
      const name = String(body.name || 'Dev Machine').trim();
      let defaultWsId = null;
      if (body.workspace) {
        const ws = findAccessibleWorkspace(db, user, body.workspace);
        if (ws) defaultWsId = ws.id;
      }
      const tok = generateApiToken();
      const id = randomUUID();
      const ts = nowIso();
      db.prepare(
        'INSERT INTO api_tokens (id, user_id, name, prefix, token_hash, default_workspace_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      ).run(id, user.id, name, tok.prefix, tok.hash, defaultWsId, ts);
      return sendJson(res, 201, {
        id,
        name,
        prefix: tok.prefix,
        token: tok.raw,
        default_workspace_id: defaultWsId,
        created_at: ts,
      });
    }

    const tokenMatch = path.match(/^\/api\/v1\/tokens\/([^/]+)$/);
    if (tokenMatch && method === 'PATCH') {
      const body = await readJsonBody(req, config.maxBodyBytes);
      const name = String(body.name || '').trim().slice(0, 100);
      if (!name) return sendJson(res, 400, { error: 'name is required' });
      const info = db
        .prepare('UPDATE api_tokens SET name = ? WHERE id = ? AND user_id = ?')
        .run(name, decodeURIComponent(tokenMatch[1]), user.id);
      if (!info.changes) return sendJson(res, 404, { error: 'Token not found' });
      return sendJson(res, 200, { ok: true, name });
    }

    if (tokenMatch && method === 'DELETE') {
      const info = db
        .prepare('DELETE FROM api_tokens WHERE id = ? AND user_id = ?')
        .run(decodeURIComponent(tokenMatch[1]), user.id);
      if (!info.changes) return sendJson(res, 404, { error: 'Token not found' });
      liveHub?.recheck();
      return sendJson(res, 200, { ok: true });
    }

    // Teams & Users
    if (path === '/api/v1/teams' && method === 'GET') {
      const teams =
        user.role === 'admin'
          ? db.prepare('SELECT * FROM teams ORDER BY created_at ASC').all()
          : db
              .prepare(
                `SELECT t.* FROM teams t
                 JOIN team_members tm ON tm.team_id = t.id
                 WHERE tm.user_id = ?
                 ORDER BY t.created_at ASC`,
              )
              .all(user.id);
      const membersStmt = db.prepare(
        `SELECT u.id, u.username, u.display_name, u.role AS global_role, tm.role AS team_role
         FROM team_members tm JOIN users u ON u.id = tm.user_id WHERE tm.team_id = ?`,
      );
      const enriched = teams.map((t) => ({ ...t, members: membersStmt.all(t.id) }));
      return sendJson(res, 200, { teams: enriched });
    }

    if (path === '/api/v1/teams' && method === 'POST') {
      const body = await readJsonBody(req, config.maxBodyBytes);
      const name = String(body.name || '').trim();
      if (!name) return sendJson(res, 400, { error: 'Team name is required' });
      const id = randomUUID();
      const slug = uniqueSlug(db, 'teams', slugify(body.slug || name));
      const ts = nowIso();
      db.prepare('INSERT INTO teams (id, slug, name, created_at) VALUES (?, ?, ?, ?)').run(
        id,
        slug,
        name,
        ts,
      );
      db.prepare(
        'INSERT INTO team_members (team_id, user_id, role, created_at) VALUES (?, ?, ?, ?)',
      ).run(id, user.id, 'owner', ts);
      return sendJson(res, 201, { team: { id, slug, name, created_at: ts } });
    }

    if (path === '/api/v1/users' && method === 'GET') {
      if (user.role !== 'admin') return sendJson(res, 403, { error: 'Admin required' });
      const users = db
        .prepare('SELECT id, username, display_name, role, created_at FROM users ORDER BY created_at ASC')
        .all();
      return sendJson(res, 200, { users });
    }

    if (path === '/api/v1/users' && method === 'POST') {
      if (user.role !== 'admin') return sendJson(res, 403, { error: 'Admin required' });
      const body = await readJsonBody(req, config.maxBodyBytes);
      const username = String(body.username || '').trim().toLowerCase();
      const password = String(body.password || '');
      if (username.length < 2 || password.length < 6) {
        return sendJson(res, 400, { error: 'Username (min 2 chars) and password (min 6 chars) required' });
      }
      const existing = db.prepare('SELECT 1 FROM users WHERE username = ?').get(username);
      if (existing) return sendJson(res, 409, { error: 'Username already exists' });
      const id = randomUUID();
      const ts = nowIso();
      const role = body.role === 'admin' ? 'admin' : 'member';
      const displayName = String(body.display_name || username).trim();
      db.prepare(
        'INSERT INTO users (id, username, display_name, password_hash, role, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      ).run(id, username, displayName, hashPassword(password), role, ts);

      if (body.team_id) {
        db.prepare(
          'INSERT OR IGNORE INTO team_members (team_id, user_id, role, created_at) VALUES (?, ?, ?, ?)',
        ).run(body.team_id, id, 'member', ts);
      }
      return sendJson(res, 201, {
        user: { id, username, display_name: displayName, role, created_at: ts },
      });
    }

    const teamMemberMatch = path.match(/^\/api\/v1\/teams\/([^/]+)\/members$/);
    if (teamMemberMatch && method === 'POST') {
      if (user.role !== 'admin') return sendJson(res, 403, { error: 'Admin required' });
      const teamId = decodeURIComponent(teamMemberMatch[1]);
      const body = await readJsonBody(req, config.maxBodyBytes);
      const targetUser = db
        .prepare('SELECT id FROM users WHERE id = ? OR username = ?')
        .get(body.user_id || '', String(body.username || '').trim().toLowerCase());
      if (!targetUser) return sendJson(res, 404, { error: 'User not found' });
      db.prepare(
        'INSERT OR REPLACE INTO team_members (team_id, user_id, role, created_at) VALUES (?, ?, ?, ?)',
      ).run(teamId, targetUser.id, body.role === 'owner' ? 'owner' : 'member', nowIso());
      return sendJson(res, 200, { ok: true });
    }

    // Workspaces
    if (path === '/api/v1/workspaces' && method === 'GET') {
      const workspaces = getAccessibleWorkspaces(db, user).map(serializeWorkspace);
      const countsStmt = db.prepare(
        "SELECT COUNT(*) AS c FROM learnings WHERE workspace_id = ? AND status = 'active'",
      );
      const deckCountsStmt = db.prepare('SELECT COUNT(*) AS c FROM decks WHERE workspace_id = ?');
      const withCounts = workspaces.map((w) => ({
        ...w,
        learning_count: Number(countsStmt.get(w.id).c),
        deck_count: Number(deckCountsStmt.get(w.id).c),
        can_delete: canDeleteWorkspace(db, user, w),
      }));
      return sendJson(res, 200, { workspaces: withCounts });
    }

    if (path === '/api/v1/workspaces' && method === 'POST') {
      const body = await readJsonBody(req, config.maxBodyBytes);
      const name = String(body.name || '').trim();
      if (!name) return sendJson(res, 400, { error: 'Workspace name is required' });

      let teamId = body.team_id;
      if (!teamId) {
        const firstTeam =
          user.role === 'admin'
            ? db.prepare('SELECT id FROM teams ORDER BY created_at ASC LIMIT 1').get()
            : db
                .prepare('SELECT team_id AS id FROM team_members WHERE user_id = ? LIMIT 1')
                .get(user.id);
        teamId = firstTeam?.id;
      } else if (user.role !== 'admin') {
        const member = db
          .prepare('SELECT 1 FROM team_members WHERE team_id = ? AND user_id = ?')
          .get(teamId, user.id);
        if (!member) {
          return sendJson(res, 403, { error: 'Not a member of that team' });
        }
      }
      if (!teamId) return sendJson(res, 400, { error: 'No team available for workspace' });

      const id = randomUUID();
      const slug = uniqueSlug(db, 'workspaces', slugify(body.slug || name));
      const ts = nowIso();
      // One repo per project: the first one given (or none until GitHub or the CLI brings it).
      const repos = (Array.isArray(body.repos) ? body.repos.map((r) => String(r).trim().replace(/^github\.com\//i, '')).filter(Boolean) : []).slice(0, 1);
      db.prepare(
        'INSERT INTO workspaces (id, team_id, slug, name, description, repos_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      ).run(
        id,
        teamId,
        slug,
        name,
        String(body.description || '').trim(),
        JSON.stringify(repos),
        ts,
        ts,
      );
      if (repos[0]) setProjectRepo(db, id, repos[0]);

      const brand = defaultBrand(id);
      db.prepare(
        'INSERT INTO brands (workspace_id, website, tagline, logo_url, colors_json, fonts_json, voice_json, off_brand_json, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ).run(
        id,
        String(body.website || '').trim(),
        brand.tagline,
        brand.logo_url,
        JSON.stringify(brand.colors),
        JSON.stringify(brand.fonts),
        JSON.stringify(brand.voice),
        JSON.stringify(brand.off_brand),
        ts,
      );

      logActivity(db, {
        workspaceId: id,
        userId: user.id,
        kind: 'workspace_created',
        targetId: id,
        summary: `Created workspace: ${name}`,
      });
      const ws = findAccessibleWorkspace(db, user, id);
      const serialized = serializeWorkspace(ws);
      ensurePreparedDeck(db, serialized, user);
      return sendJson(res, 201, { workspace: serialized });
    }

    // GitHub App install callback (browser redirect, signed state)
    if (path === '/api/v1/github/setup' && method === 'GET') {
      return handleGitHubSetup(db, config, res, url, user, { fetchImpl });
    }

    /** Worker status as this user may see it: only their own projects. */
    const workerFor = (who) => workerView(improvements?.status?.(), getAccessibleWorkspaces(db, who));

    // Local AI status for the TV panel: what the worker is doing across the user's projects
    if (path === '/api/v1/ai/status' && method === 'GET') {
      const accessible = getAccessibleWorkspaces(db, user);
      const ids = new Set(accessible.map((w) => w.id));
      const counts = { pending: 0, auto_applied: 0 };
      if (ids.size) {
        const placeholders = [...ids].map(() => '?').join(',');
        const rows = db
          .prepare(
            `SELECT status, COUNT(*) AS c FROM learning_suggestions
              WHERE workspace_id IN (${placeholders}) AND status IN ('pending', 'auto_applied')
              GROUP BY status`,
          )
          .all(...ids);
        for (const row of rows) counts[row.status] = Number(row.c);
      }
      const embedded = ids.size
        ? Number(
            db
              .prepare(
                `SELECT COUNT(*) AS c FROM learning_embeddings WHERE workspace_id IN (${[...ids].map(() => '?').join(',')})`,
              )
              .get(...ids).c,
          )
        : 0;

      // All-time totals of what the local AI actually did (survive restarts, unlike worker.today).
      const totals = { memories: 0, embedded: 0, reviewed: 0, links: 0, improved: 0, improvedPct: 0, reviewedPct: 0, embeddedPct: 0, prs: 0, issues: 0 };
      if (ids.size) {
        const inWs = [...ids].map(() => '?').join(',');
        const one = (sql) => Number(db.prepare(sql).get(...ids)?.c || 0);
        totals.memories = one(
          `SELECT COUNT(*) AS c FROM learnings WHERE workspace_id IN (${inWs}) AND status = 'active' AND scope != 'personal'`,
        );
        totals.embedded = one(
          `SELECT COUNT(*) AS c FROM learning_embeddings e JOIN learnings l ON l.id = e.learning_id
            WHERE e.workspace_id IN (${inWs}) AND l.status = 'active' AND l.scope != 'personal'`,
        );
        totals.reviewed = one(
          `SELECT COUNT(*) AS c FROM learnings WHERE workspace_id IN (${inWs}) AND status = 'active' AND scope != 'personal' AND last_curated_at IS NOT NULL`,
        );
        totals.links = one(
          `SELECT COUNT(*) AS c FROM learning_suggestions WHERE workspace_id IN (${inWs}) AND kind = 'link' AND status IN ('applied', 'auto_applied')`,
        );
        // Distinct memories the AI improved (rewritten, merged or archived and not undone).
        totals.improved = one(
          `SELECT COUNT(DISTINCT learning_id) AS c FROM learning_suggestions
            WHERE workspace_id IN (${inWs}) AND kind IN ('sharpen', 'merge', 'stale') AND status IN ('applied', 'auto_applied')`,
        );
        totals.prs = one(`SELECT COUNT(*) AS c FROM github_findings WHERE workspace_id IN (${inWs}) AND kind = 'pr_summary'`);
        totals.issues = one(
          `SELECT COUNT(*) AS c FROM github_findings WHERE workspace_id IN (${inWs}) AND kind = 'sweep' AND status = 'posted'`,
        );
        const pct = (n, d) => (d ? Math.round((n / d) * 1000) / 10 : 0);
        // Improved share counts against everything the AI has touched (active now + improved away).
        totals.improvedPct = pct(totals.improved, totals.memories + totals.improved);
        totals.reviewedPct = pct(totals.reviewed, totals.memories);
        totals.embeddedPct = pct(totals.embedded, totals.memories);
      }
      return sendJson(res, 200, {
        enabled: {
          embeddings: Boolean(config.ai?.embeddings?.enabled),
          curation: Boolean(config.ai?.curation?.enabled),
          autoApply: config.ai?.curation?.autoApply !== false,
        },
        models: {
          chat: [...new Set(localTargets(config).map((t) => t.model))].join(' + '),
          embeddings: config.ai?.embeddings?.model || '',
        },
        suggestions: counts,
        embedded,
        totals,
        worker: workerFor(user),
      });
    }

    // Hub-wide AI gateway Claude Code setup-token configuration
    if (path === '/api/v1/ai-gateway/claude' && method === 'GET') {
      return sendJson(res, 200, { claude: getClaudeGatewayStatus(db, config, user) });
    }

    if (path === '/api/v1/ai-gateway/claude' && method === 'PUT') {
      if (user.role !== 'admin') {
        return sendJson(res, 403, { error: 'Only an admin can configure the AI gateway Claude Code token' });
      }
      const body = await readJsonBody(req, config.maxBodyBytes);
      const claude = saveClaudeGateway(db, config, body, user);
      improvements?.wake?.();
      return sendJson(res, 200, { claude });
    }

    if (path === '/api/v1/ai-gateway/claude' && method === 'DELETE') {
      if (user.role !== 'admin') {
        return sendJson(res, 403, { error: 'Only an admin can configure the AI gateway Claude Code token' });
      }
      const claude = clearClaudeGateway(db, config, user);
      improvements?.wake?.(); // the other models take over its work
      return sendJson(res, 200, { ok: true, claude });
    }

    if (path === '/api/v1/ai-gateway/claude/test' && method === 'POST') {
      if (user.role !== 'admin') {
        return sendJson(res, 403, { error: 'Only an admin can configure the AI gateway Claude Code token' });
      }
      const body = await readJsonBody(req, config.maxBodyBytes);
      try {
        const result = await testClaudeGateway(db, config, body);
        return sendJson(res, 200, result);
      } catch (err) {
        if (err.status === 400) return sendJson(res, 400, { ok: false, error: err.message });
        return sendJson(res, 502, { ok: false, error: err.message || 'Claude Code test failed' });
      }
    }

    // Global memory graph across all accessible workspaces
    if (path === '/api/v1/graph' && method === 'GET') {
      const wsParam = url.searchParams.get('workspace');
      const includeArchived = url.searchParams.get('archived') === '1';
      const includeTags = url.searchParams.get('tags') !== '0';
      let workspaces;
      if (wsParam && wsParam !== 'all') {
        const one = findAccessibleWorkspace(db, user, wsParam);
        if (!one) return sendJson(res, 404, { error: 'Workspace not found' });
        workspaces = [one];
      } else {
        workspaces = getAccessibleWorkspaces(db, user);
      }
      const graph = buildMemoryGraph(db, workspaces, {
        includeArchived,
        includeTags,
        viewerUserId: user.id,
      });
      return sendJson(res, 200, graph);
    }

    // Live memory visualization: recent events + SSE stream
    if (path === '/api/v1/live/events' && method === 'GET') {
      const wsParam = url.searchParams.get('workspace');
      const limit = Number(url.searchParams.get('limit') || 40);
      let workspaces;
      if (wsParam && wsParam !== 'all') {
        const one = findAccessibleWorkspace(db, user, wsParam);
        if (!one) return sendJson(res, 404, { error: 'Workspace not found' });
        workspaces = [one];
      } else {
        workspaces = getAccessibleWorkspaces(db, user);
      }
      const events = liveHub ? liveHub.listRecentEvents(workspaces.map((w) => w.id), limit) : [];
      return sendJson(res, 200, { events });
    }

    if (path === '/api/v1/live/events' && method === 'POST') {
      if (!liveHub) return sendJson(res, 503, { error: 'Live stream unavailable' });
      const body = await readJsonBody(req, config.maxBodyBytes);
      const wsRef = body.workspace || url.searchParams.get('workspace');
      const wsRow = wsRef
        ? findAccessibleWorkspace(db, user, wsRef)
        : getAccessibleWorkspaces(db, user)[0] || null;
      if (!wsRow) return sendJson(res, 404, { error: 'Workspace not found' });
      const ws = serializeWorkspace(wsRow);
      const tool = String(body.tool || 'live_activity').trim().slice(0, 48);
      const query = String(body.query || '').trim();
      const repo = String(body.repo || '').trim();
      const files = Array.isArray(body.files) ? body.files.map(String).slice(0, 20) : [];

      let nodeIds = Array.isArray(body.node_ids) ? body.node_ids.map(String) : [];
      let hits = Array.isArray(body.hits) ? body.hits : [];
      let summary = String(body.summary || '').trim();

      if (!nodeIds.length) {
        const all = listLearnings(db, ws.id, { status: 'active', viewerUserId: user.id });
        if (tool === 'test_pulse') {
          const sample = all.slice(0, 2);
          const repos = new Set(repo ? [repo] : []);
          for (const m of sample) {
            if (m.repo) repos.add(m.repo);
          }
          nodeIds = [
            `ws:${ws.id}`,
            ...[...new Set([...repos].map((r) => repoNodeIdFor(ws.id, r)))],
            ...sample.map((m) => `mem:${m.id}`),
          ];
          if (!hits.length) {
            hits = sample.map((item) => ({
              id: `mem:${item.id}`,
              title: item.title,
              type: item.kind === 'skill' ? 'skill' : item.always_follow ? 'rule' : 'learning',
            }));
          }
          if (!summary) {
            summary = sample.length
              ? `Signal check — pulsed ${sample.length} memor${sample.length === 1 ? 'y' : 'ies'}`
              : `Signal check on ${ws.name}`;
          }
        } else {
          const matches = rankLearnings(all, query || files.join(' '), { repo, files, limit: 10 });
          const alwaysFollow = all.filter((l) => l.always_follow);
          const repos = new Set(repo ? [repo] : []);
          for (const m of [...alwaysFollow, ...matches]) {
            if (m.repo) repos.add(m.repo);
          }
          nodeIds = [
            `ws:${ws.id}`,
            ...[...new Set([...repos].map((r) => repoNodeIdFor(ws.id, r)))],
            ...alwaysFollow.map((r) => `mem:${r.id}`),
            ...matches.map((m) => `mem:${m.id}`),
          ];
          if (!hits.length) {
            const seen = new Set();
            for (const item of [...alwaysFollow.slice(0, 4), ...matches.slice(0, 8)]) {
              const id = `mem:${item.id}`;
              if (seen.has(id)) continue;
              seen.add(id);
              hits.push({
                id,
                title: item.title,
                type: item.kind === 'skill' ? 'skill' : item.always_follow ? 'rule' : 'learning',
              });
            }
          }
          if (!summary) {
            summary = query
              ? `${tool.replace(/_/g, ' ')} "${query}" -> ${matches.length} memory hits`
              : `${tool.replace(/_/g, ' ')} (${matches.length} memory hits)`;
          }
        }
      } else if (!nodeIds.includes(`ws:${ws.id}`)) {
        nodeIds = [`ws:${ws.id}`, ...nodeIds];
      }

      const event = liveHub.recordEvent({
        workspaceId: ws.id,
        workspaceSlug: ws.slug,
        workspaceName: ws.name,
        user,
        tool,
        query,
        repo,
        nodeIds,
        summary: summary || `${tool.replace(/_/g, ' ')} on ${ws.name}`,
        meta: {
          ...(body.meta && typeof body.meta === 'object' ? body.meta : {}),
          files,
          hits,
        },
      });
      return sendJson(res, 201, { event });
    }

    if (path === '/api/v1/live/stream' && method === 'GET') {
      if (!liveHub) return sendJson(res, 503, { error: 'Live stream unavailable' });
      const wsParam = url.searchParams.get('workspace');
      let workspaces;
      if (wsParam && wsParam !== 'all') {
        const one = findAccessibleWorkspace(db, user, wsParam);
        if (!one) return sendJson(res, 404, { error: 'Workspace not found' });
        workspaces = [one];
      } else {
        workspaces = getAccessibleWorkspaces(db, user);
      }
      const lastEventId =
        String(req.headers['last-event-id'] || url.searchParams.get('since') || '').trim();
      liveHub.subscribe(req, res, {
        userId: user.id,
        workspaceIds: workspaces.map((w) => w.id),
        lastEventId,
        // Asked on every beat: still signed in, with the same projects?
        stillAllowed: () => {
          const now = authenticateRequest(db, req, config)?.user;
          if (now?.id !== user.id) return false;
          if (wsParam && wsParam !== 'all') return Boolean(findAccessibleWorkspace(db, now, workspaces[0].id));
          const ids = getAccessibleWorkspaces(db, now).map((w) => w.id);
          return ids.length === workspaces.length && workspaces.every((w) => ids.includes(w.id));
        },
        verbose: url.searchParams.get('verbose') === '1',
      });
      return;
    }

    // Workspace-scoped routes
    const wsMatch = path.match(/^\/api\/v1\/workspaces\/([^/]+)(\/.*)?$/);
    if (wsMatch) {
      const wsRef = decodeURIComponent(wsMatch[1]);
      const sub = wsMatch[2] || '';
      const wsRow = findAccessibleWorkspace(db, user, wsRef);
      if (!wsRow) return sendJson(res, 404, { error: 'Workspace not found' });
      const ws = serializeWorkspace(wsRow);


      if (sub.startsWith('/github') || sub.startsWith('/mcp-servers')) {
        return handleWorkspaceIntegrations({ db, config, req, res, method, sub, ws, wsRow, user, improvements, mcpPool });
      }

      if (sub === '' && method === 'GET') {
        return sendJson(res, 200, { workspace: ws });
      }

      if (sub === '' && method === 'PATCH') {
        const body = await readJsonBody(req, config.maxBodyBytes);
        const name = body.name !== undefined ? String(body.name).trim() : ws.name;
        const description =
          body.description !== undefined ? String(body.description).trim() : ws.description;
        // One repo per project: `project_repo`, or the first of `repos`.
        const wantedRepo = String(body.project_repo ?? (Array.isArray(body.repos) ? body.repos[0] || '' : ws.project_repo) ?? '')
          .trim()
          .replace(/^github\.com\//i, '');
        if (repoIdentity(wantedRepo) !== repoIdentity(ws.project_repo)) {
          if (db.prepare('SELECT 1 FROM github_repos WHERE workspace_id = ?').get(ws.id)) {
            return sendJson(res, 409, { error: 'This project is connected to GitHub: change its repo under GitHub & tools' });
          }
          db.prepare('DELETE FROM workspace_repos WHERE workspace_id = ?').run(ws.id);
        }
        const repos = wantedRepo ? [wantedRepo] : [];
        const aiBrief =
          body.ai_brief && typeof body.ai_brief === 'object' ? normalizeAiBrief({ ...ws.ai_brief, ...body.ai_brief }) : ws.ai_brief;
        if (!name) return sendJson(res, 400, { error: 'name cannot be empty' });
        db.prepare(
          'UPDATE workspaces SET name = ?, description = ?, repos_json = ?, ai_brief_json = ?, updated_at = ? WHERE id = ?',
        ).run(name, description, JSON.stringify(repos), JSON.stringify(aiBrief || {}), nowIso(), ws.id);
        setProjectRepo(db, ws.id, wantedRepo);
        return sendJson(res, 200, {
          workspace: serializeWorkspace(findAccessibleWorkspace(db, user, ws.id)),
        });
      }

      if (sub === '' && method === 'DELETE') {
        if (!canDeleteWorkspace(db, user, wsRow)) {
          return sendJson(res, 403, { error: 'Only admins and team owners can delete a project' });
        }
        // Every workspace-owned table uses ON DELETE CASCADE, so one delete
        // removes memories, links, decks, brand kit, media, events and tokens.
        deleteWorkspaceUploads(db, config, ws.id);
        db.prepare('DELETE FROM workspaces WHERE id = ?').run(ws.id);
        liveHub?.recheck();
        return sendJson(res, 200, { ok: true, slug: ws.slug });
      }

      if (sub === '/snippets' && method === 'GET') {
        const client = new URL(req.url, 'http://x').searchParams.get('client') || 'claude';
        return sendJson(res, 200, buildProjectSnippets(config.publicUrl, ws, client));
      }

      if (sub === '/activity' && method === 'GET') {
        const rows = db
          .prepare('SELECT * FROM activity WHERE workspace_id = ? ORDER BY created_at DESC LIMIT 40')
          .all(ws.id);
        return sendJson(res, 200, { activity: rows });
      }

      if (sub === '/team' && method === 'GET') {
        return sendJson(res, 200, getTeamOverview(db, ws.id, user.id));
      }

      if (sub === '/check' && method === 'POST') {
        const body = await readJsonBody(req, config.maxBodyBytes);
        const learnings = listLearnings(db, ws.id, {
          status: 'active',
          viewerUserId: user.id,
        });
        const result = checkDiffAgainstMemories({
          diff: body.diff || '',
          files: body.files || [],
          repo: body.repo || '',
          learnings,
        });
        if (liveHub) {
          liveHub.recordEvent({
            workspaceId: ws.id,
            workspaceSlug: ws.slug,
            workspaceName: ws.name,
            user,
            tool: 'check_diff',
            query: (result.changed_files || body.files || []).slice(0, 4).join(', ') || 'git diff',
            repo: body.repo || '',
            nodeIds: [`ws:${ws.id}`, ...(result.findings || []).map((f) => `mem:${f.learning_id}`)],
            summary: result.passed
              ? `Diff check passed (${result.findings.length} notes)`
              : `Diff check flagged ${result.conflicts.length} conflict(s)`,
            meta: {
              files: result.changed_files || body.files || [],
              passed: result.passed,
              conflicts: result.conflicts.length,
              hits: (result.findings || []).slice(0, 8).map((f) => ({
                id: `mem:${f.learning_id}`,
                title: f.title,
                type: f.always_follow ? 'rule' : f.kind || 'learning',
              })),
            },
          });
        }
        return sendJson(res, 200, result);
      }

      // Learnings
      if (sub === '/learnings' && method === 'GET') {
        const repo = url.searchParams.get('repo') || '';
        const q = url.searchParams.get('q') || '';
        const learnings = listLearnings(db, ws.id, {
          kind: url.searchParams.get('kind') || undefined,
          scope: url.searchParams.get('scope') || undefined,
          repo: repo || undefined,
          tag: url.searchParams.get('tag') || undefined,
          status: url.searchParams.get('status') || 'active',
          viewerUserId: user.id,
        });
        const ranked = q
          ? await rankLearningsSemantic(learnings, q, {
              db,
              config,
              workspaceId: ws.id,
              repo,
              limit: learnings.length,
              fetchImpl,
            })
          : learnings;
        return sendJson(res, 200, { learnings: ranked });
      }

      if (sub === '/learnings' && method === 'POST') {
        const body = await readJsonBody(req, config.maxBodyBytes);
        const learning = createLearning(db, ws.id, user, body);
        if (liveHub) {
          liveHub.recordEvent({
            workspaceId: ws.id,
            workspaceSlug: ws.slug,
            workspaceName: ws.name,
            user,
            tool: 'save_learning',
            query: learning.title,
            repo: learning.repo || '',
            nodeIds: [
              `ws:${ws.id}`,
              ...(repoIdentity(learning.repo) ? [repoNodeIdFor(ws.id, learning.repo)] : []),
              `mem:${learning.id}`,
            ],
            summary: `Saved ${learning.always_follow ? 'rule' : learning.kind}: "${learning.title}"`,
            meta: {
              graphChanged: true,
              kind: learning.kind,
              always_follow: learning.always_follow,
              hits: [
                {
                  id: `mem:${learning.id}`,
                  title: learning.title,
                  type: learning.kind === 'skill' ? 'skill' : learning.always_follow ? 'rule' : 'learning',
                },
              ],
            },
          });
        }
        return sendJson(res, 201, { learning });
      }

      // Continuous improvement: local AI proposes, a person applies or dismisses.
      if (sub === '/curation/status' && method === 'GET') {
        return sendJson(res, 200, {
          embeddings: {
            enabled: Boolean(config.ai?.embeddings?.enabled),
            baseUrl: config.ai?.embeddings?.baseUrl || '',
            model: config.ai?.embeddings?.model || '',
            intervalMs: Number(config.ai?.embeddings?.intervalMs || 0),
            indexLimit: Number(config.ai?.embeddings?.indexLimit || 500),
          },
          curation: {
            enabled: Boolean(config.ai?.curation?.enabled),
            intervalMs: Number(config.ai?.curation?.intervalMs || 0),
            retryMs: Number(config.ai?.curation?.retryMs || 300000),
            batchSize: Number(config.ai?.curation?.batchSize || 20),
            promptChars: Number(config.ai?.curation?.promptChars || 9000),
            autoApply: config.ai?.curation?.autoApply !== false,
            autoConfidence: Number(config.ai?.curation?.autoConfidence || 0.9),
            staleConfidence: Number(config.ai?.curation?.staleConfidence || 0.95),
            linkThreshold: Number(config.ai?.curation?.linkThreshold || 0.82),
            maxAutoPerPass: Number(config.ai?.curation?.maxAutoPerPass ?? 5),
            maxLinksPerPass: Number(config.ai?.curation?.maxLinksPerPass ?? 10),
          },
          github: config.github
            ? {
                enabled: Boolean(config.github.enabled),
                maxPRsPerPass: Number(config.github.maxPRsPerPass ?? 3),
                maxAutoIssuesPerPR: Number(config.github.maxAutoIssuesPerPR ?? 2),
                maxInlineComments: Number(config.github.maxInlineComments ?? 5),
                maxIssuesPerDay: Number(config.github.maxIssuesPerDay ?? 2),
                sweepFilesPerPass: Number(config.github.sweepFilesPerPass ?? 5),
                sweepIntervalMs: Number(config.github.sweepIntervalMs ?? 3_600_000),
                autoFix: config.github.autoFix !== false,
                fixConfidence: Number(config.github.fixConfidence ?? 0.9),
                maxFixesPerPass: Number(config.github.maxFixesPerPass ?? 3),
                maxFixesPerDay: Number(config.github.maxFixesPerDay ?? 1),
              }
            : null,
          options: aiOptions(db, config),
          project: { ...projectAiOptions(db, ws.id), can_manage: canManage(db, user, wsRow) },
          worker: workerFor(user),
          chat: {
            targets: localTargets(config),
            claude: (() => {
              const c = getClaudeGatewayStatus(db, config, user);
              return { configured: c.configured, enabled: c.enabled, model: c.model, functions: c.functions };
            })(),
            primary: {
              baseUrl: config.ai?.localChat?.primary?.baseUrl || '',
              model: config.ai?.localChat?.primary?.model || '',
            },
            peers: (config.ai?.localChat?.peers || []).map((p) => ({ baseUrl: p.baseUrl || '', model: p.model || '' })),
          },
        });
      }

      // Kill switch: stop (or resume) the local models, one by one or all at once. Admins only.
      if (sub === '/curation/switch' && method === 'POST') {
        if (user.role !== 'admin') return sendJson(res, 403, { error: 'Only an admin can switch the local AI on or off' });
        const body = await readJsonBody(req);
        const targetId = String(body.target || '');
        if (!targetId || typeof body.enabled !== 'boolean') {
          return sendJson(res, 400, { error: 'Send { "target": "primary" | "peer-1" | … | "gateway" | "claude-code" | "all", "enabled": true | false }' });
        }
        let targets;
        try {
          targets = saveLocalAiSwitch(db, config, targetId, body.enabled, user);
        } catch (err) {
          return sendJson(res, err.status || 500, { error: err.message });
        }
        if (body.enabled) improvements?.wake?.(); // start what waited for it
        db.prepare('INSERT INTO activity (id, workspace_id, user_id, kind, target_id, summary, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
          .run(randomUUID(), ws.id, user.id, 'local_ai_switch', targetId, `${body.enabled ? 'Switched on' : 'Switched off'} local AI: ${targetId}`, nowIso());
        return sendJson(res, 200, { targets, paused: allTargetsOff(config) });
      }

      // How often the local AI checks memories and GitHub, for the whole hub. Admins only.
      if (sub === '/curation/schedule' && method === 'POST') {
        if (user.role !== 'admin') return sendJson(res, 403, { error: 'Only an admin can change how often the AI works' });
        const body = await readJsonBody(req);
        const id = String(body.target || '');
        let schedules;
        try {
          schedules = saveAiSchedule(db, config, id, { enabled: body.enabled, intervalMinutes: body.interval_minutes }, user);
        } catch (err) {
          return sendJson(res, err.status || 500, { error: err.message });
        }
        improvements?.reschedule?.();
        const s = schedules[id];
        db.prepare('INSERT INTO activity (id, workspace_id, user_id, kind, target_id, summary, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
          .run(randomUUID(), ws.id, user.id, 'local_ai_schedule', id, `Local AI ${id} checks: ${s.enabled ? `every ${Math.round(s.intervalMs / 60_000)} min` : 'off'}`, nowIso());
        return sendJson(res, 200, { schedules: improvements?.status?.().schedules || schedules });
      }

      // What the local AI may finish on its own, for the whole hub. Admins only.
      if (sub === '/curation/option' && method === 'POST') {
        if (user.role !== 'admin') return sendJson(res, 403, { error: 'Only an admin can change what the AI does on its own' });
        const body = await readJsonBody(req);
        let options;
        try {
          options = saveAiOption(db, config, String(body.option || ''), String(body.value || ''), user);
        } catch (err) {
          return sendJson(res, err.status || 500, { error: err.message });
        }
        db.prepare('INSERT INTO activity (id, workspace_id, user_id, kind, target_id, summary, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
          .run(randomUUID(), ws.id, user.id, 'local_ai_option', body.option, `Local AI ${body.option}: ${body.value}`, nowIso());
        return sendJson(res, 200, { options });
      }

      // Turn the local AI off for this project only. Admins and team owners.
      if (sub === '/curation/project' && method === 'POST') {
        if (!canManage(db, user, wsRow)) return sendJson(res, 403, { error: 'Only an admin or team owner can change this project' });
        const body = await readJsonBody(req);
        const option = String(body.option || '');
        let project;
        try {
          project = saveProjectAiOption(db, ws.id, option, body.enabled, user);
        } catch (err) {
          return sendJson(res, err.status || 500, { error: err.message });
        }
        db.prepare('INSERT INTO activity (id, workspace_id, user_id, kind, target_id, summary, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
          .run(randomUUID(), ws.id, user.id, 'project_ai_option', option, `Local AI ${option} for this project: ${body.enabled ? 'on' : 'off'}`, nowIso());
        return sendJson(res, 200, { project });
      }

      if (sub === '/curation/run' && method === 'POST') {
        if (allTargetsOff(config)) return sendJson(res, 409, { error: 'AI is switched off. Turn it on first.' });
        if (!improvements?.runWorkspace) return sendJson(res, 503, { error: 'AI worker is not running' });
        let result;
        try {
          result = await improvements.runWorkspace(ws);
        } catch (err) {
          if (err?.name === 'LocalAiOffError') return sendJson(res, 409, { error: 'AI was switched off during the check. Turn it on first.' });
          throw err;
        }
        if (liveHub) {
          liveHub.recordEvent({
            workspaceId: ws.id,
            workspaceSlug: ws.slug,
            workspaceName: ws.name,
            user,
            tool: 'curation_run',
            query: 'local AI improvement pass',
            nodeIds: [`ws:${ws.id}`],
            summary: `Local AI indexed ${result.embeddings?.indexed || 0} notes, linked ${result.semantic?.links || 0}, auto-applied ${result.curation?.autoApplied?.length || 0} and suggested ${result.curation?.suggested || 0}`,
            meta: {
              indexed: result.embeddings?.indexed || 0,
              links: result.semantic?.links || 0,
              autoApplied: result.curation?.autoApplied?.length || 0,
              suggested: result.curation?.suggested || 0,
            },
          });
        }
        return sendJson(res, 200, result);
      }

      if (sub === '/curation/suggestions' && method === 'GET') {
        const status = url.searchParams.get('status') || 'pending';
        const limit = Math.min(200, Math.max(1, Number.parseInt(url.searchParams.get('limit') || '100', 10) || 100));
        return sendJson(res, 200, { suggestions: listSuggestions(db, ws.id, { status, limit }) });
      }

      const curationMatch = sub.match(/^\/curation\/suggestions\/([^/]+)\/(apply|dismiss|revert)$/);
      if (curationMatch && method === 'POST') {
        const sid = decodeURIComponent(curationMatch[1]);
        const action = curationMatch[2];
        let result;
        try {
          result =
            action === 'apply'
              ? applyLearningSuggestion(db, ws.id, sid, user)
              : action === 'revert'
                ? revertLearningSuggestion(db, ws.id, sid, user)
                : dismissLearningSuggestion(db, ws.id, sid);
        } catch (err) {
          return sendJson(res, err.status || 400, { error: err.message || 'Could not change the learning' });
        }
        if (!result) {
          return sendJson(res, 404, {
            error: action === 'revert' ? 'Nothing to revert for this suggestion' : 'Suggestion not found or no longer pending',
          });
        }
        return sendJson(res, 200, { ok: true, suggestion: result });
      }

      const learnIdMatch = sub.match(/^\/learnings\/([^/]+)$/);
      if (learnIdMatch) {
        const lid = decodeURIComponent(learnIdMatch[1]);
        if (method === 'PATCH') {
          const body = await readJsonBody(req, config.maxBodyBytes);
          const updated = updateLearning(db, ws.id, lid, user, body);
          if (!updated) return sendJson(res, 404, { error: 'Learning not found' });
          if (liveHub) {
            liveHub.recordEvent({
              workspaceId: ws.id,
              workspaceSlug: ws.slug,
              workspaceName: ws.name,
              user,
              tool: 'update_learning',
              query: updated.title,
              repo: updated.repo || '',
              nodeIds: [
                `ws:${ws.id}`,
                ...(repoIdentity(updated.repo) ? [repoNodeIdFor(ws.id, updated.repo)] : []),
                `mem:${updated.id}`,
              ],
              summary: `Updated ${updated.always_follow ? 'rule' : updated.kind}: "${updated.title}"`,
              meta: {
                graphChanged: true,
                hits: [
                  {
                    id: `mem:${updated.id}`,
                    title: updated.title,
                    type: updated.kind === 'skill' ? 'skill' : updated.always_follow ? 'rule' : 'learning',
                  },
                ],
              },
            });
          }
          return sendJson(res, 200, { learning: updated });
        }
        if (method === 'DELETE') {
          const ok = deleteLearning(db, ws.id, lid, user);
          if (!ok) return sendJson(res, 404, { error: 'Learning not found' });
          if (liveHub) {
            liveHub.recordEvent({
              workspaceId: ws.id,
              workspaceSlug: ws.slug,
              workspaceName: ws.name,
              user,
              tool: 'delete_learning',
              query: lid,
              nodeIds: [`ws:${ws.id}`],
              summary: `Removed a memory from ${ws.name}`,
              meta: { graphChanged: true },
            });
          }
          return sendJson(res, 200, { ok: true });
        }
      }

      // Explicit links between learnings
      if (sub === '/links' && method === 'POST') {
        const body = await readJsonBody(req, config.maxBodyBytes);
        const link = createLearningLink(db, ws.id, body);
        if (liveHub) {
          liveHub.recordEvent({
            workspaceId: ws.id,
            workspaceSlug: ws.slug,
            workspaceName: ws.name,
            user,
            tool: 'link_memory',
            query: link.relation || 'relates_to',
            nodeIds: [`ws:${ws.id}`, `mem:${link.from_id}`, `mem:${link.to_id}`],
            summary: `Linked memories (${link.relation || 'relates_to'})`,
            meta: { graphChanged: true },
          });
        }
        return sendJson(res, 201, { link });
      }

      const linkIdMatch = sub.match(/^\/links\/([^/]+)$/);
      if (linkIdMatch && method === 'DELETE') {
        const ok = deleteLearningLink(db, ws.id, decodeURIComponent(linkIdMatch[1]));
        if (!ok) return sendJson(res, 404, { error: 'Link not found' });
        return sendJson(res, 200, { ok: true });
      }

      // Brand Kit
      if (sub === '/brand' && method === 'GET') {
        const prepared = ensurePreparedDeck(db, ws, user);
        return sendJson(res, 200, { brand: getBrand(db, ws.id), prepared_deck: prepared });
      }

      if (sub === '/brand' && (method === 'PUT' || method === 'PATCH')) {
        const body = await readJsonBody(req, config.maxBodyBytes);
        const brand = upsertBrand(db, ws.id, user, body);
        const prepared = ensurePreparedDeck(db, ws, user);
        if (liveHub) {
          liveHub.recordEvent({
            workspaceId: ws.id,
            workspaceSlug: ws.slug,
            workspaceName: ws.name,
            user,
            tool: 'get_brand',
            query: brand.website || ws.name,
            nodeIds: [`ws:${ws.id}`, `brand:${ws.id}`],
            summary: `Updated brand kit for ${ws.name}`,
            meta: { graphChanged: true, hits: [{ id: `brand:${ws.id}`, title: `${ws.name} Brand`, type: 'brand' }] },
          });
        }
        return sendJson(res, 200, { brand, prepared_deck: prepared });
      }

      if (sub === '/brand/logo' && method === 'POST') {
        const body = await readJsonBody(req, config.maxBodyBytes);
        const logoUrl = saveBase64Image(config.uploadsDir, body.data_url);
        const brand = upsertBrand(db, ws.id, user, { logo_url: logoUrl });
        return sendJson(res, 200, { logo_url: logoUrl, brand });
      }

      if (sub === '/brand/logo-url' && method === 'POST') {
        const body = await readJsonBody(req, config.maxBodyBytes);
        const logoUrl = await downloadLogoToUploads(body.url, config.uploadsDir, fetchImpl, { lookup: config.lookup });
        const brand = upsertBrand(db, ws.id, user, { logo_url: logoUrl });
        return sendJson(res, 200, { logo_url: logoUrl, brand });
      }

      if (sub === '/brand/fetch' && method === 'POST') {
        const body = await readJsonBody(req, config.maxBodyBytes);
        const current = getBrand(db, ws.id);
        const targetUrl = String(body.url || current.website || '').trim();
        if (!targetUrl) return sendJson(res, 400, { error: 'Enter a website URL to fetch brand assets from' });
        const extracted = await fetchBrandFromWebsite(targetUrl, config.uploadsDir, fetchImpl, { lookup: config.lookup });
        const brand = upsertBrand(db, ws.id, user, {
          website: extracted.website,
          tagline: extracted.tagline || current.tagline,
          logo_url: extracted.logo_url || current.logo_url,
          colors: extracted.colors.length ? extracted.colors : current.colors,
          fonts: extracted.fonts.length ? extracted.fonts : current.fonts,
        });
        const prepared = ensurePreparedDeck(db, ws, user, { forceRegenerate: true });
        return sendJson(res, 200, {
          brand,
          prepared_deck: prepared,
          logo_candidates: extracted.logo_candidates,
          extracted: {
            siteName: extracted.siteName,
            colorsFound: extracted.colors.length,
            fontsFound: extracted.fonts.length,
            logoFetched: Boolean(extracted.logo_url),
          },
        });
      }

      // AI Providers (Bring-Your-Own API Keys: Anthropic, Gemini, OpenAI, GPUStack/Ollama)
      if (sub === '/ai/providers' && method === 'GET') {
        const providers = listAiProviders(db, { teamId: ws.team_id, workspaceId: ws.id, config });
        return sendJson(res, 200, { providers, presets: PROVIDER_PRESETS, can_manage: canManage(db, user, wsRow) });
      }

      if (sub === '/ai/providers/test' && method === 'POST') {
        if (!canManage(db, user, wsRow)) return sendJson(res, 403, { error: 'Only an admin or team owner can test an AI provider' });
        const body = await readJsonBody(req, config.maxBodyBytes);
        return sendJson(res, 200, await testAiProvider(db, config, { workspace: ws, id: body.id, payload: body }, fetchImpl));
      }

      if (sub === '/ai/providers' && method === 'POST') {
        // A provider gets the project's slides and rules, so members can't point the team at one.
        if (!canManage(db, user, wsRow)) return sendJson(res, 403, { error: 'Only an admin or team owner can add an AI provider' });
        const body = await readJsonBody(req, config.maxBodyBytes);
        const scopeWorkspaceId = body.scope === 'workspace' ? ws.id : null;
        const provider = createAiProvider(db, config, user, {
          teamId: ws.team_id,
          workspaceId: scopeWorkspaceId,
          payload: body,
        });
        return sendJson(res, 201, { provider });
      }

      const aiProvMatch = sub.match(/^\/ai\/providers\/([^/]+)$/);
      if (aiProvMatch) {
        const pid = decodeURIComponent(aiProvMatch[1]);
        const manage = canManage(db, user, wsRow);
        const denied = { error: 'Only an admin or team owner can change or remove an AI provider' };
        if (pid === HUB_CLAUDE_PROVIDER_ID) {
          const hubMsg = { error: 'Manage the hub Claude Code setup token under "Claude Code for the whole hub"' };
          if (method === 'DELETE') return sendJson(res, 400, hubMsg);
          if (method === 'PATCH' || method === 'PUT') {
            const body = await readJsonBody(req, config.maxBodyBytes);
            if (Object.keys(body).some((key) => key !== 'model')) return sendJson(res, 400, hubMsg);
            if (user.role !== 'admin') {
              return sendJson(res, 403, { error: 'Only an admin can change the hub-wide Claude Code model' });
            }
            if (!getHubClaudeSlideProvider(config, { teamId: ws.team_id })) {
              return sendJson(res, 404, { error: 'AI provider not found' });
            }
            try {
              saveClaudeGateway(db, config, { model: body.model }, user);
            } catch (err) {
              return sendJson(res, err.status || 400, { error: err.message });
            }
            return sendJson(res, 200, { provider: getHubClaudeSlideProvider(config, { teamId: ws.team_id }) });
          }
        }
        if (method === 'PATCH' || method === 'PUT') {
          const body = await readJsonBody(req, config.maxBodyBytes);
          // Members may still pick another model (/model in the slide chat).
          if (!manage && Object.keys(body).some((key) => key !== 'model')) return sendJson(res, 403, denied);
          const provider = updateAiProvider(db, config, ws.team_id, pid, body);
          if (!provider) return sendJson(res, 404, { error: 'AI provider not found' });
          return sendJson(res, 200, { provider });
        }
        if (method === 'DELETE') {
          if (!manage) return sendJson(res, 403, denied);
          const ok = deleteAiProvider(db, ws.team_id, pid);
          if (!ok) return sendJson(res, 404, { error: 'AI provider not found' });
          return sendJson(res, 200, { ok: true });
        }
      }

      // Workspace Media Assets (screenshots & images for slides)
      if (sub === '/media' && method === 'GET') {
        return sendJson(res, 200, { media: listMediaAssets(db, ws.id) });
      }

      if (sub === '/media' && method === 'POST') {
        const body = await readJsonBody(req, config.maxBodyBytes);
        const url = saveBase64Image(config.uploadsDir, body.data_url);
        const asset = createMediaAsset(db, ws.id, user, {
          label: body.label || 'Screenshot',
          url,
        });
        return sendJson(res, 201, { asset });
      }

      const mediaIdMatch = sub.match(/^\/media\/([^/]+)$/);
      if (mediaIdMatch && method === 'DELETE') {
        const ok = deleteMediaAsset(db, ws.id, decodeURIComponent(mediaIdMatch[1]));
        if (!ok) return sendJson(res, 404, { error: 'Media asset not found' });
        return sendJson(res, 200, { ok: true });
      }

      // `/model` — models the provider offers (for the CLI bridge this is `agy models`)
      if (sub === '/ai/models' && method === 'GET') {
        const provider = getProviderForUser(db, ws, url.searchParams.get('providerId') || null, config);
        if (!provider) return sendJson(res, 404, { error: 'No AI provider configured' });
        try {
          const models = await fetchProviderModels(provider, providerSecret(provider, config), fetchImpl);
          return sendJson(res, 200, {
            provider: { id: provider.id, name: provider.name, type: provider.provider_type },
            current: provider.model,
            models,
          });
        } catch (err) {
          return sendJson(res, 200, {
            provider: { id: provider.id, name: provider.name, type: provider.provider_type },
            current: provider.model,
            models: err.fallback || [{ id: provider.model, label: provider.model }],
            warning: err.message,
          });
        }
      }

      // `/usage` — live quota (agy only) plus what this workspace has used through Trail Hub
      if (sub === '/ai/usage' && method === 'GET') {
        const provider = getProviderForUser(db, ws, url.searchParams.get('providerId') || null, config);
        const local = getLocalUsage(db, ws.id);
        if (!provider) return sendJson(res, 200, { provider: null, quota: null, local });
        let quota = null;
        let quotaError = null;
        try {
          quota = await fetchProviderQuota(provider, providerSecret(provider, config), fetchImpl, {
            refresh: url.searchParams.get('refresh') === '1',
          });
        } catch (err) {
          quotaError = err.message;
        }
        return sendJson(res, 200, {
          provider: { id: provider.id, name: provider.name, type: provider.provider_type, model: provider.model },
          quota,
          quota_error: quotaError,
          local,
        });
      }

      // Slide Decks
      if (sub === '/decks' && method === 'GET') {
        ensurePreparedDeck(db, ws, user);
        return sendJson(res, 200, { decks: listDecks(db, ws.id) });
      }

      if (sub === '/decks/prepared' && method === 'POST') {
        const deck = ensurePreparedDeck(db, ws, user, { forceRegenerate: true });
        return sendJson(res, 200, { deck });
      }

      if (sub === '/decks' && method === 'POST') {
        const body = await readJsonBody(req, config.maxBodyBytes);
        const deck = createDeck(db, ws.id, user, body);
        return sendJson(res, 201, { deck });
      }

      const deckAiMatch = sub.match(/^\/decks\/([^/]+)\/ai-iterate$/);
      if (deckAiMatch && method === 'POST') {
        const did = decodeURIComponent(deckAiMatch[1]);
        const body = await readJsonBody(req, config.maxBodyBytes);
        const result = await iterateDeckWithAi(db, config, ws, did, user, body, fetchImpl);
        return sendJson(res, 200, result);
      }

      const deckChatJobMatch = sub.match(/^\/decks\/([^/]+)\/chat\/jobs\/([^/]+)$/);
      if (deckChatJobMatch && method === 'GET') {
        const jobId = decodeURIComponent(deckChatJobMatch[2]);
        const job = chatJobs.get(jobId);
        if (!job || job.workspaceId !== ws.id || job.userId !== user.id) {
          return sendJson(res, 404, { error: 'Chat job not found' });
        }
        return sendJson(res, 200, {
          id: job.id,
          status: job.status,
          result: job.result || null,
          error: job.error || null,
        });
      }

      const deckChatMatch = sub.match(/^\/decks\/([^/]+)\/chat$/);
      if (deckChatMatch) {
        const did = decodeURIComponent(deckChatMatch[1]);
        const deck = getDeck(db, ws.id, did);
        if (!deck) return sendJson(res, 404, { error: 'Deck not found' });
        if (method === 'GET') {
          return sendJson(res, 200, { messages: listDeckChat(db, deck.id) });
        }
        if (method === 'POST') {
          const body = await readJsonBody(req, config.maxBodyBytes);
          if (url.searchParams.get('async') === '1' || body.async === true) {
            pruneChatJobs();
            const jobId = randomUUID();
            const job = {
              id: jobId,
              workspaceId: ws.id,
              userId: user.id,
              status: 'running',
              result: null,
              error: null,
              createdAt: Date.now(),
            };
            chatJobs.set(jobId, job);
            chatWithDeckAi(db, config, ws, deck.id, user, body, fetchImpl)
              .then((result) => {
                job.status = 'done';
                job.result = result;
              })
              .catch((err) => {
                job.status = 'error';
                job.error = err.message || 'AI chat failed';
              });
            return sendJson(res, 202, { jobId, status: 'running' });
          }
          const result = await chatWithDeckAi(db, config, ws, deck.id, user, body, fetchImpl);
          return sendJson(res, 200, result);
        }
        if (method === 'DELETE') {
          clearDeckChat(db, deck.id);
          return sendJson(res, 200, { ok: true, messages: [] });
        }
      }

      const deckCliMatch = sub.match(/^\/decks\/([^/]+)\/cli-prompt$/);
      if (deckCliMatch && method === 'POST') {
        const did = decodeURIComponent(deckCliMatch[1]);
        const deck = getDeck(db, ws.id, did);
        if (!deck) return sendJson(res, 404, { error: 'Deck not found' });
        const body = await readJsonBody(req, config.maxBodyBytes);
        const prompt = buildCliHandoffPrompt({
          publicUrl: config.publicUrl,
          workspace: ws,
          deck,
          instruction: body.instruction || '',
        });
        const escaped = prompt.replace(/'/g, "'\\''");
        return sendJson(res, 200, {
          prompt,
          claudeCodeCmd: `claude '${escaped}'`,
          antigravityCmd: `agy '${escaped}'`,
        });
      }

      const deckExportMatch = sub.match(/^\/decks\/([^/]+)\/export\.html$/);
      if (deckExportMatch && method === 'GET') {
        const deck = getDeck(db, ws.id, decodeURIComponent(deckExportMatch[1]));
        if (!deck) return sendJson(res, 404, { error: 'Deck not found' });
        const brand = getBrand(db, ws.id);
        const html = renderDeckHtml(deck, brand, ws.name);
        return sendText(res, 200, html, 'text/html; charset=utf-8', {
          'Content-Disposition': `inline; filename="${deck.slug}.html"`,
        });
      }

      const deckIdMatch = sub.match(/^\/decks\/([^/]+)$/);
      if (deckIdMatch) {
        const did = decodeURIComponent(deckIdMatch[1]);
        if (method === 'GET') {
          const deck = getDeck(db, ws.id, did);
          if (!deck) return sendJson(res, 404, { error: 'Deck not found' });
          return sendJson(res, 200, { deck });
        }
        if (method === 'PUT' || method === 'PATCH') {
          const body = await readJsonBody(req, config.maxBodyBytes);
          const deck = updateDeck(db, ws.id, did, user, body);
          if (!deck) return sendJson(res, 404, { error: 'Deck not found' });
          return sendJson(res, 200, { deck });
        }
        if (method === 'DELETE') {
          const ok = deleteDeck(db, ws.id, did, user);
          if (!ok) return sendJson(res, 404, { error: 'Deck not found' });
          return sendJson(res, 200, { ok: true });
        }
      }
    }

    return sendJson(res, 404, { error: 'API route not found' });
  } catch (err) {
    const status = err.status || 400;
    return sendJson(res, status, { error: err.message || 'Request failed' });
  }
}

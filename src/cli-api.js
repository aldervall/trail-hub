import { randomBytes, randomUUID } from 'node:crypto';
import {
  authenticateRequest,
  clientIp,
  lookupHostname,
  findAccessibleWorkspace,
  generateApiToken,
  logActivity,
  sha256,
} from './auth.js';
import { nowIso } from './db.js';
import { isProjectRepo, listLearnings, projectRepo, setProjectRepo } from './memory.js';
import { readJsonBody, sendJson } from './http-utils.js';

/**
 * Trail CLI API: the `/api/cli/*` routes that the `trail` command talks to
 * (`trail login`, `trail login --code`, `trail workspace`, `trail workspace add`
 * and the learnings sync).
 *
 * Public (no auth): login-codes/claim, handoffs, handoffs/claim, handoffs/progress
 * Browser (session cookie): web/login-codes, web/handoffs/info, web/handoffs/approve
 * Workspace token (Bearer trl_…): me, repos, learnings, activity, team, handoffs/{repos,picks,repos/status}
 */

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O/1/I
const CODE_TTL_MS = 10 * 60_000;
const HANDOFF_TTL_MS = 24 * 3600_000;
const MAX_LEARNING_BYTES = 256 * 1024;
const DAY_MS = 24 * 3600_000;
const MAX_TEAM_DAYS = 90; // what `trail team --days` allows, and how long uses are kept

const future = (ms) => new Date(Date.now() + ms).toISOString();

export function generateLoginCode() {
  const bytes = randomBytes(16);
  let raw = '';
  for (const b of bytes) raw += CODE_ALPHABET[b % CODE_ALPHABET.length];
  return `TRL-${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}-${raw.slice(12, 16)}`;
}

/** `TRL-ABCD-EFGH-IJKL-MNOP` from however it was pasted; null when it can't be one. */
export function normalizeLoginCode(raw) {
  const s = String(raw || '')
    .trim()
    .toUpperCase()
    .replace(/[\s_]+/g, '-');
  const bare = s.replace(/^TRL-?/, '').replace(/-/g, '');
  if (!/^[A-Z0-9]{16}$/.test(bare)) return null;
  return `TRL-${bare.slice(0, 4)}-${bare.slice(4, 8)}-${bare.slice(8, 12)}-${bare.slice(12)}`;
}

function workspaceInfo(config, ws) {
  return {
    id: ws.id,
    name: ws.name,
    slug: ws.slug,
    url: `${config.publicUrl}/#workspace=${encodeURIComponent(ws.slug)}`,
    invite_url: config.publicUrl,
  };
}

function userInfo(db, userId) {
  const u = db.prepare('SELECT username, display_name FROM users WHERE id = ?').get(userId);
  return { name: u?.display_name || u?.username || '', email: u?.username || '' };
}

function repoKeys(db, workspaceId) {
  return db
    .prepare('SELECT key FROM workspace_repos WHERE workspace_id = ? ORDER BY created_at')
    .all(workspaceId)
    .map((r) => r.key);
}

/** Mint a workspace token for a machine and the payload the CLI stores in cloud.json. */
async function issueConnection(db, config, req, userId, ws, machine) {
  const tok = generateApiToken();
  const ip = clientIp(req, config);
  const hostname = await lookupHostname(ip);
  const name = String(machine || hostname.split('.')[0] || ip || 'Trail CLI').slice(0, 80);
  db.prepare(
    `INSERT INTO api_tokens (id, user_id, name, prefix, token_hash, default_workspace_id, created_at, kind, last_ip, hostname)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'cli', ?, ?)`,
  ).run(randomUUID(), userId, name, tok.prefix, tok.hash, ws.id, nowIso(), ip, hostname);
  logActivity(db, {
    workspaceId: ws.id,
    userId,
    kind: 'cli_login',
    summary: `Signed a CLI in to ${ws.name}`,
  });
  return {
    token: tok.raw,
    user: userInfo(db, userId),
    workspace: workspaceInfo(config, ws),
    repos: repoKeys(db, ws.id),
  };
}

/** Bearer token → { user, workspace } or null. Cookie sessions don't count: these routes are the CLI's. */
function authToken(db, config, req) {
  if (!(req.headers.authorization || '').toLowerCase().startsWith('bearer ')) return null;
  const auth = authenticateRequest(db, req, config);
  if (!auth?.defaultWorkspaceId) return null;
  const ws = db.prepare('SELECT * FROM workspaces WHERE id = ?').get(auth.defaultWorkspaceId);
  return ws ? { user: auth.user, workspace: ws } : null;
}

function repoRows(db, workspaceId) {
  return db
    .prepare(
      `SELECT r.key, r.name, r.added_by,
              (SELECT COUNT(*) FROM learnings l
                WHERE l.workspace_id = r.workspace_id AND l.repo = r.key AND l.status = 'active') AS learnings
       FROM workspace_repos r WHERE r.workspace_id = ? ORDER BY r.created_at`,
    )
    .all(workspaceId)
    .map((r) => ({ ...r, learnings: Number(r.learnings) }));
}

function cleanRepo(repo) {
  const key = String(repo?.key || '')
    .trim()
    .toLowerCase()
    .slice(0, 300);
  if (!key) return null;
  const name = String(repo?.name || key.split('/').pop() || key)
    .trim()
    .slice(0, 200);
  return { key, name };
}

/**
 * One repo per project. The first CLI sync of a project without a repo claims
 * it; another repo is refused with a message that says where it belongs.
 * Returns null when fine, else the error text.
 */
function ensureRepo(db, workspaceId, repo, addedBy) {
  const current = projectRepo(db, workspaceId);
  if (!current) setProjectRepo(db, workspaceId, repo.key);
  else if (!isProjectRepo(db, workspaceId, repo.key)) {
    const ws = db.prepare('SELECT name FROM workspaces WHERE id = ?').get(workspaceId);
    return `The "${ws?.name || 'linked'}" project syncs ${current} only, one repo per project. Make a project for ${repo.key.replace(/^github\.com\//, '')} in the hub and link this folder to it.`;
  }
  db.prepare(
    'INSERT OR IGNORE INTO workspace_repos (workspace_id, key, name, added_by, created_at) VALUES (?, ?, ?, ?, ?)',
  ).run(workspaceId, repo.key, repo.name, addedBy, nowIso());
  return null;
}

function parseJson(text, fallback) {
  try {
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

function upsertLearnings(db, ws, user, body) {
  const repo = cleanRepo(body.repo);
  if (!repo) return { status: 400, body: { error: 'repo.key is required' } };
  const items = Array.isArray(body.learnings) ? body.learnings : [];
  const displayName = userInfo(db, user.id).name || 'Unknown';
  const refused = ensureRepo(db, ws.id, repo, displayName);
  if (refused) return { status: 409, body: { error: refused } };

  // One memory place per project: a file is the same memory whatever repo tag an older sync gave it.
  const find = db.prepare(
    "SELECT id, cli_hash, status FROM learnings WHERE workspace_id = ? AND cli_path = ? ORDER BY (status = 'active') DESC, updated_at DESC LIMIT 1",
  );
  const insert = db.prepare(
    `INSERT INTO learnings (
       id, workspace_id, kind, title, description, body, repo, files_json, tags_json, always_follow,
       author_id, author_name, status, created_at, updated_at, scope, source, cli_path, cli_hash
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, '[]', 0, ?, ?, 'active', ?, ?, 'repo', 'cli', ?, ?)`,
  );
  const update = db.prepare(
    `UPDATE learnings SET kind = ?, title = ?, body = ?, files_json = ?, author_name = ?,
            status = 'active', updated_at = ?, cli_hash = ? WHERE id = ?`,
  );

  let added = 0;
  let updated = 0;
  db.exec('BEGIN');
  try {
    for (const l of items) {
      const path = String(l?.path || '').slice(0, 500);
      const title = String(l?.title || '').trim().slice(0, 300);
      const text = String(l?.body || '');
      if (!path || !title || !text.trim() || Buffer.byteLength(text) > MAX_LEARNING_BYTES) continue;
      const kind = l.kind === 'skill' ? 'skill' : 'learning';
      const files = JSON.stringify(Array.isArray(l.touches) ? l.touches.map(String).slice(0, 50) : []);
      const hash = String(l.hash || sha256(text));
      const author = String(l.author || displayName).slice(0, 200);
      const ts = nowIso();
      const row = find.get(ws.id, path);
      if (!row) {
        insert.run(randomUUID(), ws.id, kind, title, '', text, repo.key, files, user.id, author, ts, ts, path, hash);
        added += 1;
      } else if (row.cli_hash !== hash) {
        // Only a changed file updates (and revives) a memory. An unchanged file never undoes a
        // memory check's merge or archive, or the same merge would repeat after every sync.
        update.run(kind, title, text, files, author, ts, hash, row.id);
        updated += 1;
      }
    }
    for (const path of Array.isArray(body.removed) ? body.removed : []) {
      // Forget the hash, so the same file revives the memory when it is restored unchanged.
      db.prepare(
        "UPDATE learnings SET status = 'archived', cli_hash = '', updated_at = ? WHERE workspace_id = ? AND cli_path = ? AND status = 'active'",
      ).run(nowIso(), ws.id, String(path));
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  const total = db
    .prepare("SELECT COUNT(*) AS c FROM learnings WHERE workspace_id = ? AND cli_path IS NOT NULL AND cli_path != '' AND status = 'active'")
    .get(ws.id).c;
  if (added || updated) {
    logActivity(db, {
      workspaceId: ws.id,
      userId: user.id,
      kind: 'cli_sync',
      summary: `Synced ${repo.name}: ${added} new, ${updated} updated`,
    });
  }
  return { status: 200, body: { ok: true, added, updated, learnings: Number(total) } };
}

/** `.trail/learnings/a.md` → `a`: the name the CLI's uses know a learning by. */
const learningName = (path) => String(path || '').split('/').pop().replace(/\.md$/, '');

/** Keep the CLI's uses (searches, checks, skills): who, which session and which learnings were shown. */
function storeUses(db, ws, user, events) {
  const insert = db.prepare(
    `INSERT OR IGNORE INTO cli_uses (id, workspace_id, user_id, asker, session, kind, shown_json, used_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  let stored = 0;
  db.exec('BEGIN');
  try {
    for (const e of (Array.isArray(events) ? events : []).slice(0, 500)) {
      const at = Date.parse(e?.at);
      if (!['search', 'check', 'skill'].includes(e?.kind) || !Number.isFinite(at)) continue;
      if (!isProjectRepo(db, ws.id, e.repo)) continue;
      const asker = String(e.asker || userInfo(db, user.id).name).slice(0, 200);
      const session = String(e.session || '').slice(0, 200);
      const shown = JSON.stringify(
        (Array.isArray(e.shown_paths) ? e.shown_paths : []).slice(0, 50).map((n) => learningName(n).slice(0, 300)),
      );
      const usedAt = new Date(Math.min(at, Date.now())).toISOString();
      // The CLI sends a batch again when it saw no answer: the same use gets the same id.
      const id = sha256(JSON.stringify([ws.id, user.id, asker, session, e.kind, shown, e.at]));
      stored += Number(insert.run(id, ws.id, user.id, asker, session, e.kind, shown, usedAt).changes);
    }
    db.prepare('DELETE FROM cli_uses WHERE used_at < ?').run(future(-MAX_TEAM_DAYS * DAY_MS));
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  return stored;
}

/** What `trail team` prints (the CLI's TeamView): who learned what lately, and how often it was used again. */
function teamView(db, config, ws, { repo, days }) {
  const since = future(-days * DAY_MS);
  const all = listLearnings(db, ws.id, { status: 'all', kind: 'learning', excludePersonal: true });
  const uses = db
    .prepare('SELECT user_id, asker, session, shown_json FROM cli_uses WHERE workspace_id = ? AND used_at >= ? ORDER BY used_at')
    .all(ws.id, since);

  // A learning saved in the hub carries the full name, the CLI a short one: same user, one member.
  const askerOf = new Map(uses.map((u) => [u.user_id, u.asker]));
  const cliPaths = new Map(
    db.prepare('SELECT id, cli_path FROM learnings WHERE workspace_id = ?').all(ws.id).map((r) => [r.id, r.cli_path]),
  );
  const authorOf = (l) => (!cliPaths.get(l.id) && askerOf.get(l.author_id)) || l.author_name;

  const members = new Map();
  const member = (name) => {
    if (!members.has(name)) members.set(name, { name, files: new Map(), learnings: 0, reused: 0 });
    return members.get(name);
  };
  const fresh = all.filter((l) => l.status === 'active' && l.created_at >= since);
  const fileAuthors = new Map();
  for (const l of fresh) {
    const m = member(authorOf(l));
    m.learnings += 1;
    for (const f of l.files) {
      m.files.set(f, (m.files.get(f) || 0) + 1);
      fileAuthors.set(f, (fileAuthors.get(f) || new Set()).add(m.name));
    }
  }

  // Reused: a learning shown in a session, once per session however often it came up there.
  const byName = new Map(all.filter((l) => cliPaths.get(l.id)).map((l) => [learningName(cliPaths.get(l.id)), l]));
  const sessions = new Set();
  const counted = new Set();
  for (const u of uses) {
    member(u.asker);
    sessions.add(u.session);
    for (const name of parseJson(u.shown_json, [])) {
      const l = byName.get(name);
      const key = JSON.stringify([u.session, name]);
      if (!l || counted.has(key)) continue;
      counted.add(key);
      member(authorOf(l)).reused += 1;
    }
  }

  return {
    workspace: ws.name,
    repo: repo && isProjectRepo(db, ws.id, repo) ? cleanRepo({ key: repo }).name : '',
    days,
    people: members.size,
    sessions: sessions.size,
    new_learnings: fresh.length,
    reused: counted.size,
    members: [...members.values()]
      .sort((a, b) => b.learnings - a.learnings || b.reused - a.reused || a.name.localeCompare(b.name))
      .map(({ files, ...m }) => ({
        ...m,
        topics: [...files].sort((a, b) => b[1] - a[1]).slice(0, 2).map(([f]) => f.split('/').pop()),
      })),
    overlaps: [...fileAuthors]
      .filter(([, names]) => names.size > 1)
      .slice(0, 5)
      .map(([file, names]) => ({ kind: 'file', text: `${[...names].sort().join(' and ')} have new learnings about ${file}` })),
    url: workspaceInfo(config, ws).url,
  };
}

export async function handleCliRequest(db, config, req, res, url) {
  const path = url.pathname.replace(/\/+$/, '');
  const method = req.method.toUpperCase();

  try {
    /* ---------------------------------------------------------------- public */

    if (path === '/api/cli/login-codes/claim' && method === 'POST') {
      const body = await readJsonBody(req, config.maxBodyBytes);
      const code = normalizeLoginCode(body.code);
      if (!code) return sendJson(res, 400, { error: 'That is not a Trail sign-in code' });
      const row = db.prepare('SELECT * FROM cli_login_codes WHERE code_hash = ?').get(sha256(code));
      if (!row || row.used_at || row.expires_at < nowIso()) {
        return sendJson(res, 410, { error: 'That sign-in code was already used or has expired' });
      }
      // One-time: the UPDATE only wins once even if two claims race.
      const won = db
        .prepare('UPDATE cli_login_codes SET used_at = ? WHERE code_hash = ? AND used_at IS NULL')
        .run(nowIso(), row.code_hash);
      if (!won.changes) return sendJson(res, 410, { error: 'That sign-in code was already used' });
      const ws = db.prepare('SELECT * FROM workspaces WHERE id = ?').get(row.workspace_id);
      if (!ws) return sendJson(res, 410, { error: 'The workspace no longer exists' });
      return sendJson(res, 200, await issueConnection(db, config, req, row.user_id, ws, body.machine));
    }

    if (path === '/api/cli/handoffs' && method === 'POST') {
      const body = await readJsonBody(req, config.maxBodyBytes);
      const state = String(body.state || '');
      if (state.length < 16 || state.length > 200) return sendJson(res, 400, { error: 'state is required' });
      const repos = (Array.isArray(body.repos) ? body.repos : [])
        .slice(0, 200)
        .map((r) => ({ ...cleanRepo(r), learnings: Number(r?.learnings) || 0 }))
        .filter((r) => r.key);
      db.prepare(
        `INSERT INTO cli_handoffs (state_hash, repo_json, repos_json, pair, status, expires_at, created_at)
         VALUES (?, ?, ?, ?, 'pending', ?, ?)
         ON CONFLICT(state_hash) DO NOTHING`,
      ).run(
        sha256(state),
        JSON.stringify(body.repo ? cleanRepo(body.repo) : null),
        JSON.stringify(repos),
        String(body.pair || '').slice(0, 40),
        future(HANDOFF_TTL_MS),
        nowIso(),
      );
      return sendJson(res, 200, {
        url: `${config.publicUrl}/connect?state=${encodeURIComponent(state)}`,
        features: [],
      });
    }

    if (path === '/api/cli/handoffs/claim' && method === 'POST') {
      const body = await readJsonBody(req, config.maxBodyBytes);
      const row = db.prepare('SELECT * FROM cli_handoffs WHERE state_hash = ?').get(sha256(body.state || ''));
      if (!row) return sendJson(res, 404, { error: 'Unknown sign-in link · open a new one with trail login' });
      if (row.status === 'claimed' || row.expires_at < nowIso()) {
        return sendJson(res, 410, { error: 'That sign-in link was already used or has expired' });
      }
      if (row.status !== 'approved') return sendJson(res, 202, { pending: true });
      const won = db
        .prepare("UPDATE cli_handoffs SET status = 'claimed' WHERE state_hash = ? AND status = 'approved'")
        .run(row.state_hash);
      if (!won.changes) return sendJson(res, 410, { error: 'That sign-in link was already used' });
      const ws = db.prepare('SELECT * FROM workspaces WHERE id = ?').get(row.workspace_id);
      if (!ws) return sendJson(res, 410, { error: 'The workspace no longer exists' });
      return sendJson(res, 200, await issueConnection(db, config, req, row.user_id, ws, body.machine));
    }

    if (path === '/api/cli/handoffs/progress' && method === 'POST') {
      const body = await readJsonBody(req, config.maxBodyBytes);
      const row = db.prepare('SELECT expires_at FROM cli_handoffs WHERE state_hash = ?').get(sha256(body.state || ''));
      if (!row) return sendJson(res, 404, { error: 'Unknown link' });
      if (row.expires_at < nowIso()) return sendJson(res, 410, { error: 'Link expired' });
      return sendJson(res, 200, { ok: true });
    }

    if (path === '/api/cli/pairs/fail' && method === 'POST') {
      return sendJson(res, 200, { ok: true });
    }

    /* --------------------------------------------- browser (session cookie) */

    if (path.startsWith('/api/cli/web/')) {
      const auth = authenticateRequest(db, req, config);
      if (!auth) return sendJson(res, 401, { error: 'Authentication required' });
      const { user } = auth;

      if (path === '/api/cli/web/login-codes' && method === 'POST') {
        const body = await readJsonBody(req, config.maxBodyBytes);
        const ws = findAccessibleWorkspace(db, user, body.workspace);
        if (!ws) return sendJson(res, 404, { error: 'Workspace not found' });
        const code = generateLoginCode();
        const expires = future(CODE_TTL_MS);
        db.prepare('DELETE FROM cli_login_codes WHERE expires_at < ?').run(nowIso());
        db.prepare(
          'INSERT INTO cli_login_codes (code_hash, user_id, workspace_id, expires_at, created_at) VALUES (?, ?, ?, ?, ?)',
        ).run(sha256(code), user.id, ws.id, expires, nowIso());
        return sendJson(res, 201, {
          code,
          expires_at: expires,
          workspace: ws.slug,
          command: `trail login --server ${config.publicUrl} --code ${code}`,
        });
      }

      if (path === '/api/cli/web/handoffs/info' && method === 'GET') {
        const row = db
          .prepare('SELECT * FROM cli_handoffs WHERE state_hash = ?')
          .get(sha256(url.searchParams.get('state') || ''));
        if (!row || row.expires_at < nowIso() || row.status === 'claimed') {
          return sendJson(res, 410, { error: 'This sign-in link has expired or was already used' });
        }
        return sendJson(res, 200, {
          status: row.status,
          repo: parseJson(row.repo_json, null),
          user: userInfo(db, user.id),
        });
      }

      if (path === '/api/cli/web/handoffs/approve' && method === 'POST') {
        const body = await readJsonBody(req, config.maxBodyBytes);
        const ws = findAccessibleWorkspace(db, user, body.workspace);
        if (!ws) return sendJson(res, 404, { error: 'Workspace not found' });
        const info = db
          .prepare(
            `UPDATE cli_handoffs SET status = 'approved', user_id = ?, workspace_id = ?
             WHERE state_hash = ? AND status = 'pending' AND expires_at > ?`,
          )
          .run(user.id, ws.id, sha256(body.state || ''), nowIso());
        if (!info.changes) return sendJson(res, 410, { error: 'This sign-in link has expired or was already used' });
        return sendJson(res, 200, { ok: true, workspace: ws.slug });
      }

      return sendJson(res, 404, { error: 'Not found' });
    }

    /* ------------------------------------------------- workspace token (CLI) */

    const ctx = authToken(db, config, req);
    if (!ctx) {
      return sendJson(res, 401, {
        error: "This laptop's sign-in has ended or is not a workspace token · run trail login",
      });
    }
    const { user, workspace: ws } = ctx;

    if (path === '/api/cli/me' && method === 'GET') {
      return sendJson(res, 200, {
        user: userInfo(db, user.id),
        workspace: workspaceInfo(config, ws),
        repos: repoRows(db, ws.id),
      });
    }

    if (path === '/api/cli/repos' && method === 'POST') {
      const body = await readJsonBody(req, config.maxBodyBytes);
      const repo = cleanRepo(body);
      if (!repo) return sendJson(res, 400, { error: 'key is required' });
      const refused = ensureRepo(db, ws.id, repo, userInfo(db, user.id).name);
      if (refused) return sendJson(res, 409, { error: refused });
      return sendJson(res, 200, { repos: repoRows(db, ws.id) });
    }

    if (path === '/api/cli/learnings' && method === 'PUT') {
      const body = await readJsonBody(req, Math.max(config.maxBodyBytes, 16 * 1024 * 1024));
      const out = upsertLearnings(db, ws, user, body);
      return sendJson(res, out.status, out.body);
    }

    if (path === '/api/cli/activity' && method === 'POST') {
      const body = await readJsonBody(req, config.maxBodyBytes);
      return sendJson(res, 200, { stored: storeUses(db, ws, user, body.events) });
    }

    if (path === '/api/cli/team' && method === 'GET') {
      const days = Math.max(1, Math.min(MAX_TEAM_DAYS, Number(url.searchParams.get('days')) || 7));
      return sendJson(res, 200, teamView(db, config, ws, { repo: url.searchParams.get('repo') || '', days }));
    }

    // Onboarding-page helpers for `trail init --pair`: accepted, nothing to show yet.
    if (path === '/api/cli/handoffs/repos' && method === 'POST') return sendJson(res, 200, { ok: true });
    if (path === '/api/cli/handoffs/picks' && method === 'POST') return sendJson(res, 200, { picks: null });
    if (path === '/api/cli/handoffs/repos/status' && method === 'POST') return sendJson(res, 200, { ok: true });

    return sendJson(res, 404, { error: 'Not found' });
  } catch (err) {
    const status = err.status && err.status >= 400 && err.status < 600 ? err.status : 400;
    return sendJson(res, status, { error: err.message || 'Request failed' });
  }
}

import {
  createHash,
  randomBytes,
  randomUUID,
  scryptSync,
  timingSafeEqual,
} from 'node:crypto';
import { reverse } from 'node:dns/promises';
import { isIP } from 'node:net';
import { defaultBrand, nowIso, slugify } from './db.js';

/**
 * The caller's IP. Behind a trusted proxy it is the last X-Forwarded-For entry, the one our own
 * proxy added: whatever stands before it is sent by the caller and can be made up. With more
 * proxies in a row, TRUST_PROXY_HOPS says how many of the last entries are ours.
 */
export function clientIp(req, config) {
  const hops = config?.trustProxy ? String(req.headers['x-forwarded-for'] || '').split(',').map((h) => h.trim()).filter(Boolean) : [];
  const candidate = hops[Math.max(0, hops.length - (config?.trustProxyHops || 1))] || '';
  const fwd = isIP(candidate) ? candidate : '';
  return (fwd || req.socket?.remoteAddress || '').replace(/^::ffff:/, '');
}

/** Best-effort reverse DNS for an IP, bounded so a slow resolver never holds a request. */
export async function lookupHostname(ip, timeoutMs = 800) {
  if (!ip) return '';
  try {
    const names = await Promise.race([
      reverse(ip),
      new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), timeoutMs)),
    ]);
    return String(names?.[0] || '').replace(/\.$/, '');
  } catch {
    return '';
  }
}

export const SESSION_COOKIE = 'trail_session';

export function hashPassword(password) {
  const salt = randomBytes(16).toString('hex');
  const derived = scryptSync(String(password), salt, 64).toString('hex');
  return `scrypt:${salt}:${derived}`;
}

export function verifyPassword(password, stored) {
  if (!stored || !stored.startsWith('scrypt:')) return false;
  const parts = stored.split(':');
  if (parts.length !== 3) return false;
  const [, salt, hex] = parts;
  const actual = scryptSync(String(password), salt, 64);
  const expected = Buffer.from(hex, 'hex');
  if (actual.length !== expected.length) return false;
  return timingSafeEqual(actual, expected);
}

export function sha256(value) {
  return createHash('sha256').update(String(value)).digest('hex');
}

export function generateApiToken() {
  const secret = randomBytes(24).toString('base64url');
  const raw = `trl_${secret}`;
  return {
    raw,
    prefix: raw.slice(0, 12),
    hash: sha256(raw),
  };
}

export function generateSessionToken() {
  const raw = randomBytes(32).toString('base64url');
  return {
    raw,
    hash: sha256(raw),
  };
}

export function parseCookies(header) {
  const out = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (!k) continue;
    try {
      out[k] = decodeURIComponent(v);
    } catch {
      // Another app on the domain may set a malformed cookie; keep it raw.
      out[k] = v;
    }
  }
  return out;
}

export function hasAnyUsers(db) {
  const row = db.prepare('SELECT COUNT(*) AS c FROM users').get();
  return Number(row.c) > 0;
}

export function bootstrapInitialAdmin(db, config) {
  if (hasAnyUsers(db)) return null;
  if (!config.adminUsername || !config.adminPassword) return null;
  return createUserWithStarterWorkspace(db, {
    username: config.adminUsername,
    password: config.adminPassword,
    displayName: config.adminDisplayName || config.adminUsername,
    role: 'admin',
    teamName: config.defaultTeamName || 'Default Team',
  });
}

export function createUserWithStarterWorkspace(
  db,
  { username, password, displayName, role = 'admin', teamName = 'My Team', workspaceName = 'Default Project' },
) {
  const ts = nowIso();
  const userId = randomUUID();
  const cleanUsername = String(username).trim().toLowerCase();
  const cleanDisplay = String(displayName || username).trim();

  db.prepare(
    'INSERT INTO users (id, username, display_name, password_hash, role, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(userId, cleanUsername, cleanDisplay, hashPassword(password), role, ts);

  const teamId = randomUUID();
  const teamSlug = uniqueSlug(db, 'teams', slugify(teamName));
  db.prepare('INSERT INTO teams (id, slug, name, created_at) VALUES (?, ?, ?, ?)').run(
    teamId,
    teamSlug,
    teamName.trim() || 'My Team',
    ts,
  );
  db.prepare(
    'INSERT INTO team_members (team_id, user_id, role, created_at) VALUES (?, ?, ?, ?)',
  ).run(teamId, userId, 'owner', ts);

  const wsId = randomUUID();
  const wsSlug = uniqueSlug(db, 'workspaces', slugify(workspaceName));
  db.prepare(
    'INSERT INTO workspaces (id, team_id, slug, name, description, repos_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(
    wsId,
    teamId,
    wsSlug,
    workspaceName.trim() || 'Default Project',
    'Shared team memory, brand kit, and marketing slides.',
    '[]',
    ts,
    ts,
  );

  const brand = defaultBrand(wsId);
  db.prepare(
    'INSERT INTO brands (workspace_id, website, tagline, logo_url, colors_json, fonts_json, voice_json, off_brand_json, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(
    wsId,
    brand.website,
    brand.tagline,
    brand.logo_url,
    JSON.stringify(brand.colors),
    JSON.stringify(brand.fonts),
    JSON.stringify(brand.voice),
    JSON.stringify(brand.off_brand),
    ts,
  );

  return {
    user: { id: userId, username: cleanUsername, display_name: cleanDisplay, role },
    team: { id: teamId, slug: teamSlug, name: teamName },
    workspace: { id: wsId, slug: wsSlug, name: workspaceName },
  };
}

export function uniqueSlug(db, table, base) {
  let candidate = base;
  let i = 2;
  const stmt = db.prepare(`SELECT 1 FROM ${table} WHERE slug = ?`);
  while (stmt.get(candidate)) {
    candidate = `${base}-${i++}`;
  }
  return candidate;
}

export function createSession(db, userId, ttlMs) {
  const { raw, hash } = generateSessionToken();
  const ts = nowIso();
  const expiresAt = new Date(Date.now() + ttlMs).toISOString();
  db.prepare(
    'INSERT INTO sessions (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)',
  ).run(hash, userId, expiresAt, ts);
  return { token: raw, expiresAt };
}

export function deleteSession(db, rawToken) {
  if (!rawToken) return;
  db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(sha256(rawToken));
}

export function authenticateRequest(db, req, config) {
  const authHeader = req.headers.authorization || '';
  if (authHeader.toLowerCase().startsWith('bearer ')) {
    const raw = authHeader.slice(7).trim();
    if (raw) {
      const hash = sha256(raw);
      const row = db
        .prepare(
          `SELECT t.id AS token_id, t.default_workspace_id, u.id, u.username, u.display_name, u.role
           FROM api_tokens t
           JOIN users u ON u.id = t.user_id
           WHERE t.token_hash = ?`,
        )
        .get(hash);
      if (row) {
        db.prepare('UPDATE api_tokens SET last_used_at = ?, last_ip = ? WHERE id = ?').run(
          nowIso(),
          clientIp(req, config),
          row.token_id,
        );
        return {
          user: {
            id: row.id,
            username: row.username,
            display_name: row.display_name,
            role: row.role,
          },
          authType: 'bearer',
          tokenId: row.token_id,
          defaultWorkspaceId: row.default_workspace_id || null,
        };
      }
    }
    return null;
  }

  const cookies = parseCookies(req.headers.cookie);
  const rawSession = cookies[SESSION_COOKIE];
  if (rawSession) {
    const hash = sha256(rawSession);
    const row = db
      .prepare(
        `SELECT s.expires_at, u.id, u.username, u.display_name, u.role
         FROM sessions s
         JOIN users u ON u.id = s.user_id
         WHERE s.token_hash = ?`,
      )
      .get(hash);
    if (row) {
      if (Date.parse(row.expires_at) > Date.now()) {
        return {
          user: {
            id: row.id,
            username: row.username,
            display_name: row.display_name,
            role: row.role,
          },
          authType: 'session',
          tokenId: null,
          defaultWorkspaceId: null,
        };
      }
      db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(hash);
    }
  }

  if (config.trustProxy && config.trustProxyUserHeader) {
    const proxyUser = String(req.headers[config.trustProxyUserHeader] || '').trim().toLowerCase();
    if (proxyUser) {
      const row = db
        .prepare('SELECT id, username, display_name, role FROM users WHERE username = ?')
        .get(proxyUser);
      if (row) {
        return {
          user: row,
          authType: 'proxy',
          tokenId: null,
          defaultWorkspaceId: null,
        };
      }
    }
  }

  return null;
}

export function getAccessibleWorkspaces(db, user) {
  if (user.role === 'admin') {
    return db
      .prepare(
        `SELECT w.*, t.name AS team_name, t.slug AS team_slug
         FROM workspaces w
         JOIN teams t ON t.id = w.team_id
         ORDER BY w.updated_at DESC`,
      )
      .all();
  }
  return db
    .prepare(
      `SELECT w.*, t.name AS team_name, t.slug AS team_slug
       FROM workspaces w
       JOIN teams t ON t.id = w.team_id
       JOIN team_members tm ON tm.team_id = w.team_id
       WHERE tm.user_id = ?
       ORDER BY w.updated_at DESC`,
    )
    .all(user.id);
}

/** Only admins and team owners may destroy a project and everything in it. */
export function canDeleteWorkspace(db, user, workspace) {
  if (!user || !workspace) return false;
  if (user.role === 'admin') return true;
  return Boolean(
    db
      .prepare("SELECT 1 FROM team_members WHERE team_id = ? AND user_id = ? AND role = 'owner'")
      .get(workspace.team_id, user.id),
  );
}

export function findAccessibleWorkspace(db, user, idOrSlug) {
  if (!idOrSlug) return null;
  if (user.role === 'admin') {
    return (
      db
        .prepare(
          `SELECT w.*, t.name AS team_name, t.slug AS team_slug
           FROM workspaces w
           JOIN teams t ON t.id = w.team_id
           WHERE w.id = ? OR w.slug = ?`,
        )
        .get(idOrSlug, idOrSlug) || null
    );
  }
  return (
    db
      .prepare(
        `SELECT w.*, t.name AS team_name, t.slug AS team_slug
         FROM workspaces w
         JOIN teams t ON t.id = w.team_id
         JOIN team_members tm ON tm.team_id = w.team_id
         WHERE tm.user_id = ? AND (w.id = ? OR w.slug = ?)`,
      )
      .get(user.id, idOrSlug, idOrSlug) || null
  );
}

export function logActivity(db, { workspaceId = null, userId = null, kind, targetId = '', summary }) {
  db.prepare(
    'INSERT INTO activity (id, workspace_id, user_id, kind, target_id, summary, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).run(randomUUID(), workspaceId, userId, kind, targetId, summary, nowIso());
}

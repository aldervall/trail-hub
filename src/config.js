import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

export function loadConfig(env = process.env) {
  const dataDir = resolve(env.DATA_DIR || './data');
  const uploadsDir = join(dataDir, 'uploads');
  const dbPath = resolve(env.DB_PATH || join(dataDir, 'trail.db'));
  const port = Number.parseInt(env.PORT || '3400', 10);
  const host = env.HOST || '0.0.0.0';
  const publicUrl = (env.PUBLIC_URL || `http://localhost:${port}`).replace(/\/+$/, '');
  const trustProxy = env.TRUST_PROXY === '1' || env.TRUST_PROXY === 'true';
  const trustProxyUserHeader = (env.TRUST_PROXY_USER_HEADER || '').trim().toLowerCase();
  const cookieSecure =
    env.COOKIE_SECURE === '1' ||
    env.COOKIE_SECURE === 'true' ||
    publicUrl.startsWith('https://');

  return {
    port,
    host,
    dataDir,
    uploadsDir,
    dbPath,
    publicUrl,
    trustProxy,
    trustProxyUserHeader,
    cookieSecure,
    adminUsername: (env.ADMIN_USERNAME || '').trim(),
    adminPassword: env.ADMIN_PASSWORD || '',
    adminDisplayName: (env.ADMIN_DISPLAY_NAME || 'Admin').trim(),
    defaultTeamName: (env.DEFAULT_TEAM_NAME || 'My Team').trim(),
    sessionTtlMs: Number.parseInt(env.SESSION_TTL_DAYS || '30', 10) * 86400_000,
    maxBodyBytes: Number.parseInt(env.MAX_BODY_BYTES || String(10 * 1024 * 1024), 10),
  };
}

export function ensureDataDirs(config) {
  mkdirSync(config.dataDir, { recursive: true });
  mkdirSync(config.uploadsDir, { recursive: true });
}

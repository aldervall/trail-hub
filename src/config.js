import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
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

  const oidcIssuer = (env.OIDC_ISSUER || '').trim().replace(/\/+$/, '');
  const oidcClientId = (env.OIDC_CLIENT_ID || '').trim();
  const oidcClientSecret = (env.OIDC_CLIENT_SECRET || '').trim();
  const oidcScopes = (
    env.OIDC_SCOPES || 'openid profile email urn:zitadel:iam:org:project:roles'
  ).trim();
  const oidcProviderName = (env.OIDC_PROVIDER_NAME || 'Zitadel').trim();
  const oidcAutoProvision = env.OIDC_AUTO_PROVISION !== '0' && env.OIDC_AUTO_PROVISION !== 'false';
  const oidcAdminRole = (env.OIDC_ADMIN_ROLE || 'admin').trim();
  const oidcDisableLocalLogin =
    env.OIDC_DISABLE_LOCAL_LOGIN === '1' || env.OIDC_DISABLE_LOCAL_LOGIN === 'true';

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
    sessionSecret: (env.SESSION_SECRET || '').trim(),
    adminUsername: (env.ADMIN_USERNAME || '').trim(),
    adminPassword: env.ADMIN_PASSWORD || '',
    adminDisplayName: (env.ADMIN_DISPLAY_NAME || 'Admin').trim(),
    defaultTeamName: (env.DEFAULT_TEAM_NAME || 'My Team').trim(),
    sessionTtlMs: Number.parseInt(env.SESSION_TTL_DAYS || '30', 10) * 86400_000,
    maxBodyBytes: Number.parseInt(env.MAX_BODY_BYTES || String(10 * 1024 * 1024), 10),
    oidc: {
      enabled: Boolean(oidcIssuer && oidcClientId),
      issuer: oidcIssuer,
      clientId: oidcClientId,
      clientSecret: oidcClientSecret,
      scopes: oidcScopes,
      providerName: oidcProviderName,
      autoProvision: oidcAutoProvision,
      adminRole: oidcAdminRole,
      disableLocalLogin: oidcDisableLocalLogin && Boolean(oidcIssuer && oidcClientId),
      redirectUri: `${publicUrl}/api/v1/auth/oidc/callback`,
    },
  };
}

export function ensureDataDirs(config) {
  mkdirSync(config.dataDir, { recursive: true });
  mkdirSync(config.uploadsDir, { recursive: true });
  if (!config.sessionSecret) {
    const secretFile = join(config.dataDir, '.session-secret');
    if (existsSync(secretFile)) {
      config.sessionSecret = readFileSync(secretFile, 'utf8').trim();
    } else {
      config.sessionSecret = randomBytes(32).toString('hex');
      writeFileSync(secretFile, `${config.sessionSecret}\n`, { mode: 0o600 });
    }
  }
}

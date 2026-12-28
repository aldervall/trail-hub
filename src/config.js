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
  const trustProxyHops = Math.max(1, Number.parseInt(env.TRUST_PROXY_HOPS || '1', 10) || 1);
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

  const trimUrl = (value) => String(value || '').trim().replace(/\/+$/, '');
  const clamp01 = (value, fallback) => {
    const n = Number.parseFloat(value);
    return Number.isFinite(n) && n > 0 && n <= 1 ? n : fallback;
  };
  const gatewayKey = (env.LOCAL_LLM_GATEWAY_API_KEY || '').trim();
  const claudeToken = (env.CLAUDE_CODE_OAUTH_TOKEN || '').trim();
  const claudeEnabled = env.LOCAL_LLM_CLAUDE_ENABLED === '1' || env.LOCAL_LLM_CLAUDE_ENABLED === 'true';
  const claudeModel = (env.LOCAL_LLM_CLAUDE_MODEL || 'sonnet').trim();
  const localChat = {
    // Optional self-hosted servers (no key). Nothing is built in: a server joins
    // the pool only when its URL and model are set in the environment.
    primary: {
      baseUrl: trimUrl(env.LOCAL_LLM_PRIMARY_URL),
      model: (env.LOCAL_LLM_PRIMARY_MODEL || '').trim(),
    },
    // Servers equivalent to the primary: calls are spread across primary + peers
    // round-robin. LOCAL_LLM_PEER_URLS is comma-separated.
    peers: (env.LOCAL_LLM_PEER_URLS || '')
      .split(',')
      .map((u) => trimUrl(u.trim()))
      .filter(Boolean)
      .map((baseUrl) => ({
        baseUrl,
        model: (env.LOCAL_LLM_PEER_MODEL || env.LOCAL_LLM_PRIMARY_MODEL || '').trim(),
      })),
    // Keyed OpenAI-compatible gateway that joins the pool. Without a key it stays out.
    gateway: gatewayKey
      ? {
          baseUrl: trimUrl(env.LOCAL_LLM_GATEWAY_URL || 'https://ai.aldervall.se/v1'),
          model: (env.LOCAL_LLM_GATEWAY_MODEL || 'qwen4-35b-a3b-balanced').trim(),
          apiKey: gatewayKey,
        }
      : null,
    claudeEnvToken: claudeToken,
    claudeEnvEnabled: claudeEnabled,
    claudeEnvModel: claudeModel,
    claudeSavedToken: '',
    claude: claudeToken && claudeEnabled
      ? {
          kind: 'claude-code',
          baseUrl: 'claude-code (local)',
          model: claudeModel,
          token: claudeToken,
          functions: { memory: true, github: true, gateway: true, slides: true },
        }
      : null,
    claudeSlides: claudeToken && claudeEnabled
      ? {
          model: claudeModel,
          token: claudeToken,
          tokenHint: claudeToken.length <= 8 ? '••••' : `${claudeToken.slice(0, 6)}•••${claudeToken.slice(-4)}`,
          updatedAt: null,
        }
      : null,
    timeoutMs: Number.parseInt(env.LOCAL_LLM_TIMEOUT_MS || '120000', 10),
    maxTimeoutMs: Number.parseInt(env.LOCAL_LLM_MAX_TIMEOUT_MS || '0', 10) || 0,
    // Streamed replies let the TV show the model thinking live; 0 for servers that cannot stream.
    stream: env.LOCAL_LLM_STREAM !== '0' && env.LOCAL_LLM_STREAM !== 'false',
    // reasoning_effort sent on JSON/tool calls: 'none' skips thinking, '' leaves it to the model.
    reasoningEffort: (env.LOCAL_LLM_REASONING_EFFORT ?? 'none').trim(),
  };
  const embeddings = {
    enabled: env.EMBEDDINGS_ENABLED !== '0' && env.EMBEDDINGS_ENABLED !== 'false',
    baseUrl: trimUrl(env.EMBEDDING_BASE_URL || 'http://10.10.0.5:11434/v1'),
    model: (env.EMBEDDING_MODEL || 'snowflake-arctic-embed2-8k').trim(),
    timeoutMs: Number.parseInt(env.EMBEDDING_TIMEOUT_MS || '60000', 10),
    batchSize: Math.max(1, Number.parseInt(env.EMBEDDING_BATCH_SIZE || '16', 10) || 16),
    intervalMs: Math.max(60_000, Number.parseInt(env.EMBEDDINGS_INTERVAL_MS || '300000', 10) || 300000),
    indexLimit: Math.max(1, Number.parseInt(env.EMBEDDING_INDEX_LIMIT || '500', 10) || 500),
  };
  const curation = {
    enabled: env.CURATION_ENABLED !== '0' && env.CURATION_ENABLED !== 'false',
    intervalMs: Math.max(60_000, Number.parseInt(env.CURATION_INTERVAL_MS || '3600000', 10) || 3600000),
    batchSize: Math.max(1, Number.parseInt(env.CURATION_BATCH_SIZE || '20', 10) || 20),
    retryMs: Math.max(60_000, Number.parseInt(env.CURATION_RETRY_MS || '300000', 10) || 300000),
    // High-confidence changes are applied automatically (and can be undone).
    autoApply: env.CURATION_AUTO_APPLY !== '0' && env.CURATION_AUTO_APPLY !== 'false',
    autoConfidence: clamp01(env.CURATION_AUTO_CONFIDENCE, 0.9),
    staleConfidence: clamp01(env.CURATION_STALE_CONFIDENCE, 0.95),
    linkThreshold: clamp01(env.CURATION_LINK_THRESHOLD, 0.82),
    mergeThreshold: clamp01(env.CURATION_MERGE_THRESHOLD, 0.95),
    // A proposed memory this similar to an existing one is not proposed again.
    dedupThreshold: clamp01(env.CURATION_DEDUP_THRESHOLD, 0.9),
    maxAutoPerPass: Math.max(0, Number.parseInt(env.CURATION_MAX_AUTO_PER_PASS || '5', 10) || 0),
    maxLinksPerPass: Math.max(0, Number.parseInt(env.CURATION_MAX_LINKS_PER_PASS || '10', 10) || 0),
    promptChars: Math.max(2000, Number.parseInt(env.CURATION_PROMPT_CHARS || '9000', 10) || 9000),
  };

  // GitHub App: the "Connect GitHub" button on each project. All four values
  // are needed; without them the button explains how to set the app up.
  const readKey = () => {
    const inline = String(env.GITHUB_APP_PRIVATE_KEY || '').trim();
    if (inline) return inline.replace(/\\n/g, '\n');
    const keyPath = String(env.GITHUB_APP_PRIVATE_KEY_PATH || '').trim();
    if (!keyPath) return '';
    try {
      return readFileSync(keyPath, 'utf8').trim();
    } catch {
      return '';
    }
  };
  const githubPrivateKey = readKey();
  const github = {
    appId: String(env.GITHUB_APP_ID || '').trim(),
    appSlug: String(env.GITHUB_APP_SLUG || '').trim(),
    privateKey: githubPrivateKey,
    webhookSecret: String(env.GITHUB_WEBHOOK_SECRET || '').trim(),
    apiUrl: trimUrl(env.GITHUB_API_URL || 'https://api.github.com'),
    webUrl: trimUrl(env.GITHUB_WEB_URL || 'https://github.com'),
    reviewConfidence: clamp01(env.GITHUB_REVIEW_CONFIDENCE, 0.85),
    issueConfidence: clamp01(env.GITHUB_ISSUE_CONFIDENCE, 0.9),
    autoIssue: env.GITHUB_AUTO_ISSUE !== '0' && env.GITHUB_AUTO_ISSUE !== 'false',
    maxInlineComments: Math.max(0, Number.parseInt(env.GITHUB_MAX_INLINE_COMMENTS || '5', 10) || 0),
    maxIssuesPerDay: Math.max(0, Number.parseInt(env.GITHUB_MAX_ISSUES_PER_DAY || '2', 10) || 0),
    // Findings that did not become an issue at once are opened later, best first, while the
    // AI has fewer unsolved issues than this. 0 leaves them for a person.
    maxOpenIssues: Math.max(0, Number.parseInt(env.GITHUB_MAX_OPEN_ISSUES || '10', 10) || 0),
    backlogConfidence: clamp01(env.GITHUB_BACKLOG_CONFIDENCE, 0.8),
    maxAutoIssuesPerPR: Math.max(0, Number.parseInt(env.GITHUB_MAX_AUTO_ISSUES_PER_PR || '2', 10) || 2),
    maxPRsPerPass: Math.max(1, Number.parseInt(env.GITHUB_MAX_PRS_PER_PASS || '3', 10) || 3),
    sweepFilesPerPass: Math.max(0, Number.parseInt(env.GITHUB_SWEEP_FILES_PER_PASS || '5', 10) || 0),
    sweepIntervalMs: Math.max(60_000, Number.parseInt(env.GITHUB_SWEEP_INTERVAL_MS || String(60 * 60_000), 10) || 60 * 60_000),
    // High-confidence local-AI issues can be fixed in a branch + PR. Never on default.
    autoFix: env.GITHUB_AUTO_FIX !== '0' && env.GITHUB_AUTO_FIX !== 'false',
    fixConfidence: clamp01(env.GITHUB_FIX_CONFIDENCE, 0.9),
    maxFixesPerPass: Math.max(1, Number.parseInt(env.GITHUB_MAX_FIXES_PER_PASS || '3', 10) || 3),
    maxFixesPerDay: Math.max(0, Number.parseInt(env.GITHUB_MAX_FIXES_PER_DAY || '1', 10) || 0),
    // The AI squash-merges its own fix PRs once every CI check on the head passed.
    // A repo with no CI checks is never merged automatically.
    autoMerge: env.GITHUB_AUTO_MERGE !== '0' && env.GITHUB_AUTO_MERGE !== 'false',
    // Dead code / structure findings from the sweep become `cleanup` issues.
    cleanupConfidence: clamp01(env.GITHUB_CLEANUP_CONFIDENCE, 0.9),
    maxCleanupIssuesPerDay: Math.max(0, Number.parseInt(env.GITHUB_MAX_CLEANUP_ISSUES_PER_DAY || '3', 10) || 0),
    // Who gets @mentioned on fixes/handoffs. Comma- or space-separated handles
    // are allowed; an empty value falls back to the repository owner.
    mention: String(env.GITHUB_MENTION || '').trim(),
    // The name the repo team writes in an issue or PR comment to call the local AI in.
    summon: String(env.GITHUB_SUMMON || '@AI-vall').trim().replace(/^@?/, '@'),
  };
  // Semgrep pre-scan for PR reviews (all projects). Quietly off if not installed.
  const semgrep = {
    enabled: env.SEMGREP_ENABLED !== '0' && env.SEMGREP_ENABLED !== 'false',
    bin: String(env.SEMGREP_BIN || 'semgrep').trim(),
    configs: String(env.SEMGREP_CONFIG || 'p/default').split(/[\s,]+/).filter(Boolean),
    maxFiles: Math.max(1, Number.parseInt(env.SEMGREP_MAX_FILES || '12', 10) || 12),
    timeoutMs: Math.max(5000, Number.parseInt(env.SEMGREP_TIMEOUT_MS || '90000', 10) || 90_000),
  };
  github.enabled = Boolean(github.appId && github.appSlug && github.privateKey && github.webhookSecret);
  // Web search for the local AI through a SearXNG instance. Off when no URL is set.
  const web = {
    searchUrl: trimUrl(env.WEB_SEARCH_URL || ''),
    engines: String(env.WEB_SEARCH_ENGINES || 'yahoo,mojeek,mdn,stackoverflow,github')
      .split(/[\s,]+/)
      .filter(Boolean)
      .join(','),
    researchIntervalMs: Math.max(60 * 60_000, Number.parseInt(env.WEB_RESEARCH_INTERVAL_MS || String(24 * 60 * 60_000), 10) || 24 * 60 * 60_000),
    maxResearchIssuesPerDay: Math.max(0, Number.parseInt(env.GITHUB_MAX_RESEARCH_ISSUES_PER_DAY || '1', 10) || 0),
  };
  web.enabled = Boolean(web.searchUrl);

  return {
    port,
    host,
    dataDir,
    uploadsDir,
    dbPath,
    publicUrl,
    trustProxy,
    trustProxyHops,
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
    ai: { localChat, embeddings, curation },
    github,
    semgrep,
    web,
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

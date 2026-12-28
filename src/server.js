import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureDataDirs, loadConfig } from './config.js';
import { openDatabase } from './db.js';
import { bootstrapInitialAdmin, hasAnyUsers } from './auth.js';
import { handleApiRequest } from './api.js';
import { createMcpHandler } from './mcp.js';
import { createOidcHandler } from './oidc.js';
import { createLiveHub } from './live.js';
import { handleCliRequest } from './cli-api.js';
import { createLlmHandler } from './llm-api.js';
import { loadLocalAiSwitches } from './local-ai-switches.js';
import { loadClaudeGateway } from './local-ai-claude.js';
import { createImprovementWorker } from './curation.js';
import { createMcpPool } from './mcp-client.js';
import { handleGitHubWebhook } from './integrations-api.js';
import { sendJson, sendText, serveStaticFile } from './http-utils.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = join(__dirname, '..', 'public');

export function createApp(overrides = {}) {
  const base = loadConfig();
  const config = {
    ...base,
    ...overrides,
    oidc: { ...base.oidc, ...(overrides.oidc || {}) },
    ai: {
      localChat: { ...(base.ai?.localChat || {}), ...(overrides.ai?.localChat || {}) },
      embeddings: { ...(base.ai?.embeddings || {}), ...(overrides.ai?.embeddings || {}) },
      curation: { ...(base.ai?.curation || {}), ...(overrides.ai?.curation || {}) },
    },
  };
  ensureDataDirs(config);
  const db = openDatabase(config.dbPath);
  bootstrapInitialAdmin(db, config);

  const liveHub = createLiveHub(db);
  const fetchImpl = overrides.fetchImpl || fetch;
  const handleMcp = createMcpHandler(db, config, liveHub, fetchImpl);
  const oidcHandler = createOidcHandler(db, config, fetchImpl);
  const handleLlm = createLlmHandler(db, config, { fetchImpl, ...(overrides.llm || {}) });
  const mcpPool = createMcpPool(db, config, { fetchImpl });
  const improvements = createImprovementWorker(db, config, {
    fetchImpl,
    liveHub,
    mcpPool,
    githubClient: overrides.githubClient || null,
  });
  loadClaudeGateway(db, config);
  loadLocalAiSwitches(db, config);
  improvements.start();
  const startedAt = Date.now();

  const handleRequest = async (req, res) => {
    let url;
    try {
      url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    } catch {
      return sendText(res, 400, 'Bad request');
    }
    const path = url.pathname;

    // Basic security headers
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'same-origin');

    // Health check
    if (path === '/health' || path === '/api/health') {
      const wsCount = db.prepare('SELECT COUNT(*) AS c FROM workspaces').get().c;
      const memCount = db
        .prepare("SELECT COUNT(*) AS c FROM learnings WHERE status = 'active'")
        .get().c;
      const improvementStatus = improvements.status?.() || {};
      return sendJson(res, 200, {
        status: 'ok',
        service: 'trail-hub',
        version: '0.1.0',
        initialized: hasAnyUsers(db),
        oidc_enabled: config.oidc.enabled,
        workspaces: Number(wsCount),
        memories: Number(memCount),
        uptime_seconds: Math.floor((Date.now() - startedAt) / 1000),
        local_ai: {
          running: Boolean(improvementStatus.running),
          last_run_at: improvementStatus.lastRunAt || null,
          last_success_at: improvementStatus.lastSuccessAt || null,
          consecutive_failures: improvementStatus.consecutiveFailures || 0,
          next_run_at: improvementStatus.nextRunAt || null,
        },
      });
    }

    // Streamable HTTP MCP endpoints
    if (path === '/mcp' || path === '/v1/mcp') {
      return handleMcp(req, res, url);
    }

    // Trail CLI API (trail login / workspace add / sync)
    if (path.startsWith('/api/cli/')) {
      return handleCliRequest(db, config, req, res, url);
    }

    // Shared OpenAI-compatible LLM (the local chat pool) for trail build --deep
    if (path.startsWith('/api/llm/')) {
      return handleLlm(req, res, url);
    }

    // GitHub App webhooks (HMAC-verified, no session)
    if (path === '/api/github/webhook' && req.method === 'POST') {
      return handleGitHubWebhook(db, config, req, res, improvements, { fetchImpl, client: overrides.githubClient || null });
    }

    // REST API
    if (path.startsWith('/api/v1/')) {
      return handleApiRequest(
        db,
        config,
        req,
        res,
        url,
        oidcHandler,
        fetchImpl,
        liveHub,
        improvements,
        mcpPool,
      );
    }

    // Uploaded brand assets
    if (path.startsWith('/uploads/') && req.method === 'GET') {
      const rel = path.slice('/uploads/'.length);
      // Uploads may include user-supplied SVG; never let a direct visit run script.
      res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; sandbox");
      if (serveStaticFile(res, config.uploadsDir, rel)) return;
      return sendText(res, 404, 'Not found');
    }

    // Static web UI
    if (req.method === 'GET') {
      if (path === '/connect' || path === '/connect/') {
        if (serveStaticFile(res, PUBLIC_DIR, 'connect.html')) return;
      }
      if (path === '/tv' || path === '/tv/') {
        if (serveStaticFile(res, PUBLIC_DIR, 'tv.html')) return;
      }
      const rel = path === '/' ? 'index.html' : path.slice(1);
      if (serveStaticFile(res, PUBLIC_DIR, rel)) return;
      // SPA fallback
      if (!path.includes('.')) {
        if (serveStaticFile(res, PUBLIC_DIR, 'index.html')) return;
      }
    }

    return sendText(res, 404, 'Not found');
  };

  // An error that escapes a handler must fail that request, not the whole process.
  const server = createServer((req, res) => {
    handleRequest(req, res).catch((err) => {
      console.error('[trail-hub] request failed:', err);
      if (res.headersSent) res.destroy();
      else sendText(res, 500, 'Internal server error');
    });
  });

  return {
    server,
    db,
    config,
    liveHub,
    improvements,
    mcpPool,
    close() {
      improvements.stop();
      mcpPool.close();
      liveHub.close();
      return new Promise((resolve) => {
        server.close(() => {
          try {
            db.close();
          } catch {
            /* already closed */
          }
          resolve();
        });
      });
    },
  };
}

// Run directly when executed as main module
const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const app = createApp();
  app.server.listen(app.config.port, app.config.host, () => {
    console.log(
      `[trail-hub] listening on http://${app.config.host}:${app.config.port} (public: ${app.config.publicUrl})`,
    );
  });

  const shutdown = async () => {
    await app.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

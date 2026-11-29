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
import { sendJson, sendText, serveStaticFile } from './http-utils.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = join(__dirname, '..', 'public');

export function createApp(overrides = {}) {
  const base = loadConfig();
  const config = {
    ...base,
    ...overrides,
    oidc: { ...base.oidc, ...(overrides.oidc || {}) },
  };
  ensureDataDirs(config);
  const db = openDatabase(config.dbPath);
  bootstrapInitialAdmin(db, config);

  const liveHub = createLiveHub(db);
  const handleMcp = createMcpHandler(db, config, liveHub);
  const oidcHandler = createOidcHandler(db, config, overrides.fetchImpl || fetch);
  const handleLlm = createLlmHandler(db, config, overrides.llm || {});
  const startedAt = Date.now();

  const server = createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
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
      return sendJson(res, 200, {
        status: 'ok',
        service: 'trail-hub',
        version: '0.1.0',
        initialized: hasAnyUsers(db),
        oidc_enabled: config.oidc.enabled,
        workspaces: Number(wsCount),
        memories: Number(memCount),
        uptime_seconds: Math.floor((Date.now() - startedAt) / 1000),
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

    // Shared OpenAI-compatible LLM (Claude Code in this container) for trail build --deep
    if (path.startsWith('/api/llm/')) {
      return handleLlm(req, res, url);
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
        overrides.fetchImpl || fetch,
        liveHub,
      );
    }

    // Uploaded brand assets
    if (path.startsWith('/uploads/') && req.method === 'GET') {
      const rel = path.slice('/uploads/'.length);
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
  });

  return {
    server,
    db,
    config,
    liveHub,
    close() {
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

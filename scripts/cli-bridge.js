#!/usr/bin/env node
/**
 * Trail Hub Local CLI Bridge
 *
 * Exposes locally installed & authenticated coding CLIs — Antigravity CLI (`agy`)
 * and Claude Code (`claude`) — as an authenticated OpenAI-compatible HTTP endpoint
 * so Trail Hub's Slide Studio AI Chat can use your existing CLI login without
 * requiring a separate API key.
 *
 * Security:
 * - Bind to the Docker bridge IP (e.g. BIND_HOST=172.17.0.1) or 127.0.0.1 so it is
 *   never exposed on public networks.
 * - Requires `Authorization: Bearer <CLI_BRIDGE_TOKEN>` on every completion call.
 * - Invokes binaries via execFile (no shell interpolation) in an isolated temp dir.
 */
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';

function firstExisting(candidates, fallback) {
  for (const c of candidates) {
    if (c && existsSync(c)) return c;
  }
  return fallback;
}

export function loadBridgeConfig(env = process.env) {
  const home = env.HOME || '/root';
  return {
    host: env.CLI_BRIDGE_HOST || '172.17.0.1',
    port: Number.parseInt(env.CLI_BRIDGE_PORT || '3411', 10),
    token: (env.CLI_BRIDGE_TOKEN || '').trim(),
    agyBin: firstExisting(
      [env.AGY_BIN, `${home}/.local/bin/agy`, '/usr/local/bin/agy'],
      'agy',
    ),
    claudeBin: firstExisting(
      [env.CLAUDE_BIN, `${home}/.local/bin/claude`, '/usr/local/bin/claude'],
      'claude',
    ),
    defaultAgyModel: (env.AGY_DEFAULT_MODEL || 'gemini-4-neon-medium').trim(),
    defaultClaudeModel: (env.CLAUDE_DEFAULT_MODEL || 'sonnet').trim(),
    timeoutMs: Number.parseInt(env.CLI_BRIDGE_TIMEOUT_MS || '120000', 10),
  };
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function readJson(req, maxBytes = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (c) => {
      total += c.length;
      if (total > maxBytes) {
        reject(new Error('Payload too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8').trim();
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new Error('Invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

function tokenMatches(expected, actual) {
  if (!expected) return true;
  const a = Buffer.from(String(expected));
  const b = Buffer.from(String(actual || ''));
  return a.length === b.length && timingSafeEqual(a, b);
}

export function flattenMessagesToPrompt(messages = []) {
  const parts = [];
  for (const m of messages) {
    const role = String(m.role || 'user').toUpperCase();
    const content =
      typeof m.content === 'string'
        ? m.content
        : Array.isArray(m.content)
          ? m.content.map((p) => p.text || '').join('\n')
          : JSON.stringify(m.content);
    if (role === 'SYSTEM') {
      parts.push(`[SYSTEM INSTRUCTIONS]\n${content}`);
    } else if (role === 'ASSISTANT') {
      parts.push(`[PREVIOUS ASSISTANT REPLY]\n${content}`);
    } else {
      parts.push(`[USER]\n${content}`);
    }
  }
  return parts.join('\n\n');
}

function runCommand(bin, args, { timeoutMs, env }) {
  return new Promise((resolve, reject) => {
    execFile(
      bin,
      args,
      {
        cwd: tmpdir(),
        timeout: timeoutMs,
        maxBuffer: 8 * 1024 * 1024,
        env,
      },
      (err, stdout, stderr) => {
        if (err) {
          const detail = (stderr || stdout || err.message || 'CLI execution failed').trim();
          reject(new Error(detail.slice(0, 600)));
          return;
        }
        resolve(String(stdout || '').trim());
      },
    );
  });
}

export function createBridgeServer(overrides = {}) {
  const config = { ...loadBridgeConfig(), ...overrides };
  const runner = overrides.runner || runCommand;

  return createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const path = url.pathname;

    if (path === '/health' && req.method === 'GET') {
      return sendJson(res, 200, {
        status: 'ok',
        service: 'trail-cli-bridge',
        agy_available: existsSync(config.agyBin),
        claude_available: existsSync(config.claudeBin),
      });
    }

    // Auth check for all API routes
    if (config.token) {
      const auth = String(req.headers.authorization || '');
      const bearer = auth.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : '';
      if (!tokenMatches(config.token, bearer)) {
        return sendJson(res, 401, { error: { message: 'Unauthorized bridge token' } });
      }
    }

    if (req.method === 'GET' && (path === '/v1/models' || path === '/agy/v1/models' || path === '/claude/v1/models')) {
      return sendJson(res, 200, {
        object: 'list',
        data: [
          { id: config.defaultAgyModel, object: 'model', owned_by: 'antigravity-cli' },
          { id: 'gemini-4-neon-high', object: 'model', owned_by: 'antigravity-cli' },
          { id: 'gemini-4-hydrogen-medium', object: 'model', owned_by: 'antigravity-cli' },
          { id: config.defaultClaudeModel, object: 'model', owned_by: 'claude-code' },
        ],
      });
    }

    const isChat =
      req.method === 'POST' &&
      (path === '/v1/chat/completions' ||
        path === '/agy/v1/chat/completions' ||
        path === '/claude/v1/chat/completions');

    if (!isChat) {
      return sendJson(res, 404, { error: { message: 'Not found' } });
    }

    try {
      const body = await readJson(req);
      const messages = Array.isArray(body.messages) ? body.messages : [];
      if (!messages.length) {
        return sendJson(res, 400, { error: { message: 'messages array is required' } });
      }

      const rawModel = String(body.model || '').trim();
      const useClaude =
        path.startsWith('/claude/') || rawModel.toLowerCase().startsWith('claude:');
      const prompt = flattenMessagesToPrompt(messages);

      let output = '';
      let usedModel = rawModel;

      if (useClaude) {
        const cleanModel = rawModel.replace(/^claude:/i, '') || config.defaultClaudeModel;
        usedModel = cleanModel;
        const args = ['-p', prompt, '--output-format', 'text'];
        if (cleanModel && cleanModel !== 'default') {
          args.push('--model', cleanModel);
        }
        output = await runner(config.claudeBin, args, {
          timeoutMs: config.timeoutMs,
          env: process.env,
        });
      } else {
        const cleanModel = rawModel.replace(/^agy:/i, '') || config.defaultAgyModel;
        usedModel = cleanModel;
        const timeoutSec = Math.max(15, Math.floor(config.timeoutMs / 1000) - 5);
        const args = [
          '--disable-slash-commands',
          '--sandbox',
          '--output-format',
          'text',
          `--print-timeout=${timeoutSec}s`,
        ];
        if (cleanModel && cleanModel !== 'default') {
          args.push(`--model=${cleanModel}`);
        }
        args.push(`--print=${prompt}`);
        output = await runner(config.agyBin, args, {
          timeoutMs: config.timeoutMs,
          env: process.env,
        });
      }

      return sendJson(res, 200, {
        id: `cli-${Date.now()}`,
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model: usedModel,
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: output },
            finish_reason: 'stop',
          },
        ],
      });
    } catch (err) {
      return sendJson(res, 502, {
        error: { message: err.message || 'CLI bridge execution failed' },
      });
    }
  });
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const config = loadBridgeConfig();
  const server = createBridgeServer(config);
  server.listen(config.port, config.host, () => {
    console.log(
      `[trail-cli-bridge] listening on http://${config.host}:${config.port} (agy=${config.agyBin}, claude=${config.claudeBin})`,
    );
  });
}

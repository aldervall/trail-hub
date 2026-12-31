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
 * - Requires `Authorization: Bearer <CLI_BRIDGE_TOKEN>` on every API call: it refuses
 *   to start without the token, and answers 401 if it is ever created without one.
 * - Invokes binaries via execFile (no shell interpolation) in an isolated temp dir.
 */
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';

// Linux caps one command-line argument at 128 KB; leave room for `--print=` and the terminating byte.
const MAX_PROMPT_BYTES = 128 * 1024 - 16;

function firstExisting(candidates, fallback) {
  for (const c of candidates) {
    if (c && existsSync(c)) return c;
  }
  return fallback;
}

export function loadBridgeConfig(env = process.env) {
  const home = env.HOME || '/root';
  const pathDirs = (env.PATH || '').split(delimiter).filter(Boolean);
  return {
    host: env.CLI_BRIDGE_HOST || '172.17.0.1',
    port: Number.parseInt(env.CLI_BRIDGE_PORT || '3411', 10),
    token: (env.CLI_BRIDGE_TOKEN || '').trim(),
    agyBin: firstExisting(
      [env.AGY_BIN, `${home}/.local/bin/agy`, '/usr/local/bin/agy', ...pathDirs.map((d) => join(d, 'agy'))],
      'agy',
    ),
    claudeBin: firstExisting(
      [env.CLAUDE_BIN, `${home}/.local/bin/claude`, '/usr/local/bin/claude', ...pathDirs.map((d) => join(d, 'claude'))],
      'claude',
    ),
    defaultAgyModel: (env.AGY_DEFAULT_MODEL || 'gemini-4-neon-medium').trim(),
    defaultClaudeModel: (env.CLAUDE_DEFAULT_MODEL || 'sonnet').trim(),
    timeoutMs: Number.parseInt(env.CLI_BRIDGE_TIMEOUT_MS || '240000', 10),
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
        // Keep the socket open so the handler can reply; later chunks are discarded.
        reject(Object.assign(new Error('Payload too large'), { status: 413 }));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8').trim();
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(Object.assign(new Error('Invalid JSON'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function tokenMatches(expected, actual) {
  if (!expected) return false; // no token configured: nobody is let in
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

async function runCommand(bin, args, { timeoutMs, env }) {
  // A fresh private directory: the CLIs load project files from their working directory.
  const cwd = mkdtempSync(join(tmpdir(), 'trail-cli-'));
  try {
    return await new Promise((resolve, reject) => {
      execFile(
        bin,
        args,
        {
          cwd,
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
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

/** Which quota bucket (as named by `/usage`) a model id draws from. */
export function modelQuotaGroup(modelId) {
  const id = String(modelId || '').toLowerCase();
  if (id.startsWith('claude') || id.startsWith('gpt')) return 'Claude and GPT models';
  return 'Gemini Models';
}

/** Parses `agy models` output: "<id>\t<label>" per line, after a "Fetching…" banner. */
export function parseAgyModels(output) {
  const out = [];
  for (const line of String(output || '').split('\n')) {
    const [id, ...rest] = line.replace(/\r/g, '').split('\t');
    if (!id || /\s/.test(id.trim()) || !rest.length) continue;
    const cleanId = id.trim();
    out.push({
      id: cleanId,
      label: rest.join(' ').trim() || cleanId,
      group: modelQuotaGroup(cleanId),
    });
  }
  return out;
}

/**
 * Parses `agy --print=/usage` output into groups:
 * "<group>\t<Weekly|Five Hour> Limit Remaining\t<pct>%\t<ISO reset time>"
 */
export function parseAgyUsage(output) {
  const groups = new Map();
  for (const line of String(output || '').split('\n')) {
    const cols = line.replace(/\r/g, '').split('\t');
    if (cols.length < 3) continue;
    const [group, metric, pctRaw, resetRaw] = cols.map((c) => c.trim());
    const pct = Number.parseFloat(String(pctRaw).replace('%', ''));
    if (!group || !Number.isFinite(pct)) continue;
    const key = /five\s*hour/i.test(metric) ? 'five_hour' : /week/i.test(metric) ? 'weekly' : null;
    if (!key) continue;
    // `1970-01-01…` is how agy says "no reset time reported".
    const resetsAt = resetRaw && !resetRaw.startsWith('1970-') ? resetRaw : null;
    if (!groups.has(group)) groups.set(group, { group });
    groups.get(group)[key] = { remaining_pct: pct, resets_at: resetsAt };
  }
  return [...groups.values()];
}

export function createBridgeServer(overrides = {}) {
  const config = { ...loadBridgeConfig(), ...overrides };
  const runner = overrides.runner || runCommand;
  const cache = { models: null, usage: null };

  async function getAgyModels(cfg, run) {
    if (cache.models && Date.now() - cache.models.at < 5 * 60_000) return cache.models.data;
    const out = await run(cfg.agyBin, ['models'], { timeoutMs: 45_000, env: process.env });
    const data = parseAgyModels(out);
    if (!data.length) throw new Error('agy returned no models (is the CLI signed in?)');
    cache.models = { at: Date.now(), data };
    return data;
  }

  async function getAgyUsage(cfg, run, { force = false } = {}) {
    if (!force && cache.usage && Date.now() - cache.usage.at < 60_000) return cache.usage.data;
    // Slash commands run in print mode; deliberately NOT passing --disable-slash-commands.
    const out = await run(cfg.agyBin, ['--print-timeout=40s', '--print=/usage'], {
      timeoutMs: 60_000,
      env: process.env,
    });
    const groups = parseAgyUsage(out);
    if (!groups.length) throw new Error('agy /usage returned no quota data');
    const data = { groups, fetched_at: new Date().toISOString() };
    cache.usage = { at: Date.now(), data };
    return data;
  }

  return createServer(async (req, res) => {
    let url;
    try {
      // Fixed base: the Host header is untrusted and only the path and query are used.
      url = new URL(req.url || '/', 'http://localhost');
    } catch {
      return sendJson(res, 400, { error: { message: 'Invalid request URL' } });
    }
    const path = url.pathname;

    if (path === '/health' && req.method === 'GET') {
      return sendJson(res, 200, {
        status: 'ok',
        service: 'trail-cli-bridge',
        agy_available: existsSync(config.agyBin),
        claude_available: existsSync(config.claudeBin),
      });
    }

    // Auth check for all API routes: fails closed when no token is configured.
    const auth = String(req.headers.authorization || '');
    const bearer = auth.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : '';
    if (!tokenMatches(config.token, bearer)) {
      return sendJson(res, 401, { error: { message: 'Unauthorized bridge token' } });
    }

    if (req.method === 'GET' && path === '/claude/v1/models') {
      return sendJson(res, 200, {
        object: 'list',
        data: ['sonnet', 'opus', 'haiku'].map((id) => ({
          id,
          label: `Claude ${id[0].toUpperCase()}${id.slice(1)}`,
          object: 'model',
          owned_by: 'claude-code',
        })),
      });
    }

    if (req.method === 'GET' && (path === '/v1/models' || path === '/agy/v1/models')) {
      try {
        const models = await getAgyModels(config, runner);
        return sendJson(res, 200, {
          object: 'list',
          data: models.map((m) => ({
            id: m.id,
            label: m.label,
            group: m.group,
            object: 'model',
            owned_by: 'antigravity-cli',
          })),
        });
      } catch (err) {
        return sendJson(res, 502, { error: { message: err.message || 'Could not list agy models' } });
      }
    }

    // Same data as `/usage` (alias `/quota`) inside the agy TUI.
    if (req.method === 'GET' && (path === '/agy/v1/usage' || path === '/v1/usage')) {
      try {
        const force = url.searchParams.get('refresh') === '1';
        const usage = await getAgyUsage(config, runner, { force });
        return sendJson(res, 200, usage);
      } catch (err) {
        return sendJson(res, 502, { error: { message: err.message || 'Could not read agy usage' } });
      }
    }

    if (req.method === 'GET' && path === '/claude/v1/usage') {
      return sendJson(res, 200, { groups: [], fetched_at: new Date().toISOString() });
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
      if (Buffer.byteLength(prompt) > MAX_PROMPT_BYTES) {
        return sendJson(res, 413, {
          error: { message: 'Prompt too long for the CLI (max 128 KB): shorten the conversation' },
        });
      }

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

      cache.usage = null; // a completion changes remaining quota; re-read on next /usage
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
      return sendJson(res, err.status || 502, {
        error: { message: err.message || 'CLI bridge execution failed' },
      });
    }
  });
}

export function checkBridgeExposure(config) {
  if (config.token) return { ok: true };
  // Even on the Docker bridge, every container on the host could run the logged-in CLIs and spend the quota.
  return {
    ok: false,
    message: `Refusing to listen on ${config.host || 'all interfaces'} without CLI_BRIDGE_TOKEN: the bridge would run local CLIs for anyone who can reach it.`,
  };
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const config = loadBridgeConfig();
  const exposure = checkBridgeExposure(config);
  if (!exposure.ok) {
    console.error(`[trail-cli-bridge] ${exposure.message}`);
    process.exit(1);
  }
  const server = createBridgeServer(config);
  server.listen(config.port, config.host, () => {
    console.log(
      `[trail-cli-bridge] listening on http://${config.host}:${config.port} (agy=${config.agyBin}, claude=${config.claudeBin})`,
    );
  });
}

/**
 * Minimal MCP client (no dependencies) so the local AI can use tools from
 * MCP servers installed on a project. Two transports:
 *  - http: Streamable HTTP (JSON or SSE replies, Mcp-Session-Id)
 *  - stdio: a command spawned with an isolated environment. npm-style
 *    launchers must pin an exact package version; other commands are allowed.
 * Which tools the AI may call is decided per tool (allowed_tools_json); by
 * default only tools that declare themselves read-only are allowed.
 */

import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { decryptSecret, encryptSecret } from './ai.js';
import { PROTOCOL_VERSION } from './mcp.js';
import { normalizeServerName, splitCommandLine } from './mcp-config.js';

const CALL_TIMEOUT_MS = 30_000;
const IDLE_MS = 5 * 60_000;
const MAX_STDIO = 4;
const MAX_RESULT_CHARS = 3000;
const MAX_TOOL_PAGES = 50;
const CLIENT_INFO = { name: 'trail-hub-local-ai', version: '0.1.0' };

const parse = (text, fallback) => {
  try {
    return JSON.parse(text);
  } catch {
    return fallback;
  }
};

/**
 * Manual installs may paste a whole command on one line; normalize to argv.
 * Several parts are already argv, so their spaces and quotes are left alone.
 */
function normalizeCommand(command) {
  const parts = (Array.isArray(command) ? command : []).map(String);
  return parts.length === 1 ? splitCommandLine(parts[0]) : parts;
}

export function serializeMcpServer(row) {
  if (!row) return null;
  return {
    id: row.id,
    workspace_id: row.workspace_id,
    name: row.name,
    transport: row.transport,
    url: row.url,
    package: row.package,
    args: parse(row.args_json, []),
    command: normalizeCommand(parse(row.command_json, [])),
    has_headers: Boolean(row.headers_enc),
    has_env: Boolean(row.env_enc),
    enabled: Boolean(row.enabled),
    tools: parse(row.tools_json, []),
    allowed_tools: parse(row.allowed_tools_json, []),
    status: row.status,
    last_error: row.last_error,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

/** Flattens an MCP tools/call result into text a small model can read. */
export function toolResultText(result) {
  if (!result) return '';
  const parts = Array.isArray(result.content) ? result.content : [];
  const text = parts
    .map((p) => (p?.type === 'text' ? p.text : p?.type === 'resource' ? p.resource?.text || '' : `[${p?.type || 'data'}]`))
    .join('\n')
    .trim();
  const body = text || (result.structuredContent ? JSON.stringify(result.structuredContent) : '');
  const out = result.isError ? `ERROR: ${body}` : body;
  return out.length > MAX_RESULT_CHARS ? `${out.slice(0, MAX_RESULT_CHARS)} …(truncated)` : out;
}

/** Package names must carry an exact version so an install never drifts. */
export function validPackage(spec) {
  return /^(@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*@\d+\.\d+\.\d+([-+][\w.-]+)?$/i.test(String(spec || '').trim());
}

/** The server answered, and said no to this one call: the connection itself works. */
const rpcError = (method, error) => Object.assign(new Error(`MCP ${method}: ${error.message || 'error'}`), { rpc: true });

function httpConnection(server, { headers = {}, fetchImpl }) {
  let sessionId = '';
  let nextId = 1;

  async function send(message, { expectReply = true } = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), CALL_TIMEOUT_MS);
    try {
      const r = await fetchImpl(server.url, {
        method: 'POST',
        signal: controller.signal,
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          'MCP-Protocol-Version': PROTOCOL_VERSION,
          ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {}),
          ...headers,
        },
        body: JSON.stringify(message),
      });
      const sid = r.headers?.get?.('mcp-session-id');
      if (sid) sessionId = sid;
      if (!expectReply) return null;
      if (!r.ok) {
        const msg = parse(await r.text(), null);
        if (msg?.error && msg.id === message.id) return msg;
        throw new Error(`MCP HTTP ${r.status}`);
      }
      const type = String(r.headers?.get?.('content-type') || '');
      const text = await r.text();
      if (type.includes('text/event-stream')) {
        for (const frame of text.split(/\r?\n\r?\n/)) {
          const data = frame
            .split(/\r?\n/)
            .filter((line) => line.startsWith('data:'))
            .map((line) => line.slice(5).trimStart())
            .join('\n');
          const msg = data ? parse(data, null) : null;
          // A message with a method is the server's own request; its ids may equal ours.
          if (msg && msg.method === undefined && msg.id === message.id) return msg;
        }
        throw new Error('MCP server sent no reply in the event stream');
      }
      return parse(text, null);
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    async request(method, params = {}) {
      const msg = await send({ jsonrpc: '2.0', id: nextId++, method, params });
      if (!msg) throw new Error(`MCP ${method}: empty reply`);
      if (msg.error) throw rpcError(method, msg.error);
      return msg.result;
    },
    notify: (method, params = {}) => send({ jsonrpc: '2.0', method, params }, { expectReply: false }),
    close() {},
  };
}

function stdioConnection(server, { env = {}, config, spawnImpl = spawn }) {
  const home = join(config.dataDir || '/data', 'mcp', server.id);
  mkdirSync(home, { recursive: true });
  // Older installs only have package + args; new ones store the full argv.
  // Normalize here too so a previously stored one-line command does not spawn
  // a process whose name contains spaces (ENOENT).
  const stored = normalizeCommand(parse(server.command_json, []));
  const [cmd, ...args] = stored.length
    ? stored
    : [...(config?.mcp?.stdioCommand || ['npx', '-y']), server.package, ...parse(server.args_json, [])].filter(Boolean);
  // Never hand the hub's own environment (SESSION_SECRET, OIDC keys, tokens) to
  // third-party code: only PATH, an isolated HOME and the server's own env.
  const child = spawnImpl(cmd, args, {
    cwd: home,
    env: { PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin', HOME: home, NODE_ENV: 'production', ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const pending = new Map();
  let nextId = 1;
  let buffer = '';
  let stderr = '';
  let exited = null;

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    let nl;
    while ((nl = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      const msg = line ? parse(line, null) : null;
      // A message with a method is the server's own request; its ids may equal ours.
      if (msg && msg.method === undefined && msg.id !== undefined && pending.has(msg.id)) {
        const { resolve, timer } = pending.get(msg.id);
        clearTimeout(timer);
        pending.delete(msg.id);
        resolve(msg);
      }
    }
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => {
    stderr = (stderr + chunk).slice(-2000);
  });
  const fail = (reason) => {
    exited = reason;
    for (const { reject, timer } of pending.values()) {
      clearTimeout(timer);
      reject(new Error(`${reason}${stderr ? ` — ${stderr.trim().slice(-400)}` : ''}`));
    }
    pending.clear();
  };
  child.on('error', (err) => fail(`MCP process failed to start: ${err.message}`));
  child.on('exit', (code) => fail(`MCP process exited (${code})`));
  // Writing to a process that is gone fails here (EPIPE), and unheard it would stop the hub.
  // An exit usually follows at once and says more, so it gets a moment to be the reason.
  child.stdin.on('error', (err) => {
    setTimeout(() => {
      if (!exited) fail(`MCP process closed its input: ${err.message}`);
    }, 100);
  });

  const write = (msg) => {
    if (exited) throw new Error(exited);
    child.stdin.write(`${JSON.stringify(msg)}\n`);
  };

  return {
    request(method, params = {}) {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`MCP ${method}: timeout after ${CALL_TIMEOUT_MS}ms${stderr ? ` — ${stderr.trim().slice(-400)}` : ''}`));
        }, CALL_TIMEOUT_MS);
        pending.set(id, {
          timer,
          reject,
          resolve: (msg) =>
            msg.error ? reject(rpcError(method, msg.error)) : resolve(msg.result),
        });
        try {
          write({ jsonrpc: '2.0', id, method, params });
        } catch (err) {
          clearTimeout(timer);
          pending.delete(id);
          reject(err);
        }
      });
    },
    notify(method, params = {}) {
      write({ jsonrpc: '2.0', method, params });
    },
    close() {
      try {
        child.stdin.end();
        child.kill('SIGTERM');
      } catch {
        /* already gone */
      }
    },
    get stderr() {
      return stderr;
    },
    get dead() {
      return Boolean(exited);
    },
  };
}

/** One shared pool of live MCP connections for the whole hub. */
export function createMcpPool(db, config, { fetchImpl = fetch, spawnImpl = spawn } = {}) {
  // server id -> { conn, version, lastUsed, transport, ready }; ready settles when the handshake does
  const live = new Map();

  const secretJson = (stored) => parse(decryptSecret(stored, config.sessionSecret) || '{}', {});
  const getRow = (id) => db.prepare('SELECT * FROM workspace_mcp_servers WHERE id = ?').get(id);

  function evict(id) {
    const entry = live.get(id);
    if (entry) entry.conn.close();
    live.delete(id);
  }

  async function connect(row) {
    const version = row.updated_at;
    const existing = live.get(row.id);
    if (existing && existing.version === version && !existing.conn.dead) {
      existing.lastUsed = Date.now();
      await existing.ready;
      return existing.conn;
    }
    if (existing) evict(row.id);
    if (row.transport === 'stdio') {
      const stdio = [...live.entries()].filter(([, e]) => e.transport === 'stdio');
      if (stdio.length >= MAX_STDIO) {
        stdio.sort((a, b) => a[1].lastUsed - b[1].lastUsed);
        evict(stdio[0][0]);
      }
    }
    const conn =
      row.transport === 'stdio'
        ? stdioConnection(row, { env: secretJson(row.env_enc), config, spawnImpl })
        : httpConnection(row, { headers: secretJson(row.headers_enc), fetchImpl });
    const handshake = async () => {
      await conn.request('initialize', { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: CLIENT_INFO });
      await conn.notify('notifications/initialized');
    };
    // Stored before the handshake is done, so overlapping calls share it and the pool can always close it.
    const entry = { conn, version, lastUsed: Date.now(), transport: row.transport, ready: handshake() };
    live.set(row.id, entry);
    try {
      await entry.ready;
    } catch (err) {
      conn.close();
      if (live.get(row.id) === entry) live.delete(row.id);
      throw err;
    }
    entry.lastUsed = Date.now();
    return conn;
  }

  function setStatus(id, status, error = '') {
    db.prepare('UPDATE workspace_mcp_servers SET status = ?, last_error = ? WHERE id = ?').run(status, String(error).slice(0, 1000), id);
  }

  /** initialize + tools/list; caches the tool list and picks safe defaults the first time. */
  async function test(id) {
    const row = getRow(id);
    if (!row) return null;
    let conn = null;
    try {
      conn = await connect(row);
      const listed = [];
      let cursor;
      let pages = 0;
      do {
        // A faulty server may return a cursor every time.
        if (pages++ >= MAX_TOOL_PAGES) throw new Error(`MCP tools/list: more than ${MAX_TOOL_PAGES} pages`);
        const result = await conn.request('tools/list', cursor ? { cursor } : {});
        listed.push(...(result?.tools || []));
        cursor = result?.nextCursor;
      } while (cursor);
      const tools = listed.map((t) => ({
        name: String(t.name),
        description: String(t.description || '').slice(0, 600),
        inputSchema: t.inputSchema || { type: 'object', properties: {} },
        readOnly: t.annotations?.readOnlyHint === true,
      }));
      const allowed = parse(row.allowed_tools_json, []);
      const nextAllowed =
        row.status === 'untested' && !allowed.length ? tools.filter((t) => t.readOnly).map((t) => t.name) : allowed;
      db.prepare(
        "UPDATE workspace_mcp_servers SET tools_json = ?, allowed_tools_json = ?, status = 'ok', last_error = '' WHERE id = ?",
      ).run(JSON.stringify(tools), JSON.stringify(nextAllowed), id);
      return serializeMcpServer(getRow(id));
    } catch (err) {
      if (live.get(id)?.conn === conn) evict(id);
      setStatus(id, 'error', err.message);
      return serializeMcpServer(getRow(id));
    }
  }

  /**
   * Tools the local AI may use on this project, as [{ server, tool }]. A server whose last
   * call failed is included: the next call connects again, and nothing else would.
   */
  function allowedTools(workspaceId) {
    const rows = db
      .prepare("SELECT * FROM workspace_mcp_servers WHERE workspace_id = ? AND enabled = 1 AND status IN ('ok', 'error')")
      .all(workspaceId);
    return rows.flatMap((row) => {
      const allowed = new Set(parse(row.allowed_tools_json, []));
      return parse(row.tools_json, [])
        .filter((t) => allowed.has(t.name))
        .map((tool) => ({ server: { id: row.id, name: row.name }, tool }));
    });
  }

  async function call(workspaceId, serverId, toolName, args = {}) {
    const row = getRow(serverId);
    if (!row || row.workspace_id !== workspaceId || !row.enabled) throw new Error('MCP server not available');
    if (!parse(row.allowed_tools_json, []).includes(toolName)) {
      throw new Error(`Tool ${toolName} is not allowed for the local AI on this project`);
    }
    let conn = null;
    try {
      conn = await connect(row);
      const result = await conn.request('tools/call', { name: toolName, arguments: args || {} });
      db.prepare("UPDATE workspace_mcp_servers SET status = 'ok', last_error = '' WHERE id = ? AND status = 'error'").run(serverId);
      return result;
    } catch (err) {
      if (conn && err.rpc) throw err;
      // Never sent again from here: the tool may have done its work before the connection broke.
      if (live.get(serverId)?.conn === conn) evict(serverId);
      setStatus(serverId, 'error', err.message);
      throw err;
    }
  }

  const sweeper = setInterval(() => {
    const now = Date.now();
    for (const [id, entry] of live) if (now - entry.lastUsed > IDLE_MS) evict(id);
  }, 60_000);
  sweeper.unref?.();

  return {
    test,
    allowedTools,
    call,
    evict,
    close() {
      clearInterval(sweeper);
      for (const id of [...live.keys()]) evict(id);
    },
  };
}

/** npm-style launchers are the only ones whose package must be pinned. */
function npmPackage(command) {
  const start = command[0] === 'pnpm' && command[1] === 'dlx' ? 2 : ['npx', 'bunx'].includes(command[0]) ? 1 : -1;
  return start < 0 ? null : command.slice(start).find((part) => !part.startsWith('-')) || '';
}

const asObject = (value) => (Array.isArray(value) ? Object.fromEntries(value) : value);

/** Create/update helpers for the API; secrets are encrypted at rest. */
export function saveMcpServer(db, config, workspaceId, user, payload, existing = null) {
  const name = normalizeServerName(payload.name ?? existing?.name ?? '');
  if (!name) throw Object.assign(new Error('name is required'), { status: 400 });
  const aliases = { 'streamable-http': 'http', remote: 'http', local: 'stdio' };
  const transport = aliases[payload.transport] || payload.transport || existing?.transport;
  if (!['http', 'stdio'].includes(transport)) throw Object.assign(new Error('transport must be http or stdio'), { status: 400 });
  const url = String(payload.url ?? existing?.url ?? '').trim();
  if (transport === 'http' && !/^https?:\/\//i.test(url)) throw Object.assign(new Error('A valid http(s) URL is required'), { status: 400 });

  const hasCommand = Array.isArray(payload.command);
  const command = hasCommand ? normalizeCommand(payload.command).filter(Boolean).slice(0, 50) : [];
  const storedCommand = parse(existing?.command_json, []);
  let pkg = String(payload.package ?? existing?.package ?? '').trim();
  let args = Array.isArray(payload.args) ? payload.args.map(String).slice(0, 50) : parse(existing?.args_json, []);
  // A PATCH that only toggles enabled/name must not erase a stored command.
  let commandJson = hasCommand ? command : storedCommand;
  if (transport === 'stdio') {
    if (hasCommand && command.length) {
      const npmSpec = npmPackage(command);
      pkg = npmSpec === null ? '' : npmSpec;
      if (npmSpec !== null && !validPackage(npmSpec)) {
        throw Object.assign(new Error('npm MCP packages must have an exact version, e.g. @scope/server@1.2.3'), { status: 400 });
      }
      args = command.slice(1);
    } else if (!hasCommand && payload.package !== undefined) {
      // Legacy package/args updates keep using the npx fallback path.
      commandJson = [];
      if (!validPackage(pkg)) {
        throw Object.assign(new Error('package must be an npm name with an exact version, e.g. @scope/server@1.2.3'), { status: 400 });
      }
    } else if (!commandJson.length && !validPackage(pkg)) {
      throw Object.assign(new Error('Command or package with exact version is required, e.g. @scope/server@1.2.3'), { status: 400 });
    }
  }
  if (transport === 'http') {
    pkg = '';
    commandJson = [];
  }
  const secret = (value, prev) => {
    const obj = asObject(value);
    return obj === undefined ? prev || '' : obj && Object.keys(obj).length ? encryptSecret(JSON.stringify(obj), config.sessionSecret) : '';
  };
  const headersEnc = secret(payload.headers, existing?.headers_enc);
  const envEnc = secret(payload.env, existing?.env_enc);
  const enabled = payload.enabled === undefined ? (existing ? existing.enabled : 1) : payload.enabled ? 1 : 0;
  const allowed = Array.isArray(payload.allowed_tools)
    ? JSON.stringify(payload.allowed_tools.map(String))
    : existing?.allowed_tools_json || '[]';
  const ts = new Date().toISOString();
  const commandJsonText = JSON.stringify(commandJson);
  const connectionChanged =
    !existing || url !== existing.url || pkg !== existing.package || commandJsonText !== (existing.command_json || '[]') ||
    headersEnc !== existing.headers_enc || envEnc !== existing.env_enc;

  if (existing) {
    db.prepare(
      `UPDATE workspace_mcp_servers SET name = ?, transport = ?, url = ?, headers_enc = ?, package = ?, args_json = ?,
         command_json = ?, env_enc = ?, enabled = ?, allowed_tools_json = ?, status = ?, updated_at = ? WHERE id = ?`,
    ).run(name, transport, url, headersEnc, pkg, JSON.stringify(args), commandJsonText, envEnc, enabled, allowed,
      connectionChanged ? 'untested' : existing.status, ts, existing.id);
    return existing.id;
  }
  const id = randomUUID();
  db.prepare(
    `INSERT INTO workspace_mcp_servers (id, workspace_id, name, transport, url, headers_enc, package, args_json, command_json, env_enc,
       enabled, allowed_tools_json, status, created_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'untested', ?, ?, ?)`,
  ).run(id, workspaceId, name, transport, url, headersEnc, pkg, JSON.stringify(args), commandJsonText, envEnc, enabled, allowed, user?.id || null, ts, ts);
  return id;
}

/**
 * One config shape for MCP servers, in both directions:
 *   pasted client config → canonical entry → project install
 *   stored project server → canonical entry → client config snippet
 *
 * Canonical entry: { name, transport, url, headers, command, env, warnings }
 * No external dependencies: client configs are plain JSON/JSONC or a small
 * TOML subset, and commands are parsed into argv without invoking a shell.
 */

const MAX_CONFIG_CHARS = 64_000;
const MAX_LIST_ITEMS = 50;
const MAX_VALUE_CHARS = 4096;

export const CLIENT_OPTIONS = [
  { id: 'claude', label: 'Claude Code (.mcp.json)', filename: '.mcp.json' },
  { id: 'cursor', label: 'Cursor (.cursor/mcp.json)', filename: 'mcp.json' },
  { id: 'vscode', label: 'VS Code (.mcp.json)', filename: '.mcp.json' },
  { id: 'opencode', label: 'OpenCode (opencode.json)', filename: 'opencode.json' },
  { id: 'codex', label: 'Codex (.codex/config.toml)', filename: 'config.toml' },
];

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/** Same sanitising as saveMcpServer, so a preview shows the installed name. */
export function normalizeServerName(value) {
  return String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
}

/** Strip JSONC comments and trailing commas while leaving string contents alone. */
function jsoncToJson(text) {
  let out = '';
  let i = 0;
  let quote = '';
  let escaped = false;
  while (i < text.length) {
    const ch = text[i];
    if (quote) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === quote) quote = '';
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      // TOML-style single quotes are not JSON; keep them visible as an error
      // rather than silently rewriting a pasted config.
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end < 0 ? text.length : end + 2;
      continue;
    }
    if (ch === '}' || ch === ']') {
      // Comments are already gone from `out`, so only whitespace can follow the comma.
      const kept = out.trimEnd();
      if (kept.endsWith(',')) out = kept.slice(0, -1);
    }
    out += ch;
    i += 1;
  }
  return out;
}

/** Tokenise a bare launch command; quotes group arguments, no shell expansion. */
export function splitCommandLine(text) {
  const out = [];
  let word = '';
  let started = false; // a word has begun, even if it is still empty ("")
  let quote = '';
  let escaped = false;
  for (const ch of String(text).trim()) {
    if (escaped) {
      // Only \" and \\ are escapes; keep the backslash otherwise (Windows paths).
      word += ch === '"' || ch === '\\' ? ch : `\\${ch}`;
      escaped = false;
    } else if (ch === '\\' && quote === '"') {
      escaped = true;
    } else if (quote) {
      if (ch === quote) quote = '';
      else word += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      started = true;
    } else if (/\s/.test(ch)) {
      if (started) out.push(word);
      word = '';
      started = false;
    } else {
      word += ch;
      started = true;
    }
  }
  if (quote) throw new Error('Unclosed quote in command');
  if (started) out.push(word);
  return out;
}

function splitTopLevel(text, delimiter = ',') {
  const parts = [];
  let depth = 0;
  let quote = '';
  let escaped = false;
  let current = '';
  for (const ch of text) {
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (quote) {
      current += ch;
      if (ch === '\\' && quote === '"') escaped = true;
      else if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
    } else if (ch === '[' || ch === '{') {
      depth += 1;
      current += ch;
    } else if (ch === ']' || ch === '}') {
      depth -= 1;
      current += ch;
    } else if (ch === delimiter && depth === 0) {
      parts.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  if (current.trim()) parts.push(current);
  return parts;
}

function tomlKey(raw) {
  const key = String(raw).trim();
  if ((key.startsWith('"') && key.endsWith('"')) || (key.startsWith("'") && key.endsWith("'"))) {
    return key.slice(1, -1);
  }
  return key;
}

function tomlValue(raw) {
  const value = String(raw).trim();
  if (!value) return '';
  if (value.startsWith('"')) {
    try {
      return JSON.parse(value);
    } catch {
      throw new Error('Invalid quoted string in TOML config');
    }
  }
  if (value.startsWith("'") && value.endsWith("'")) return value.slice(1, -1);
  if (value.startsWith('[') && value.endsWith(']')) {
    return splitTopLevel(value.slice(1, -1)).map((part) => String(tomlValue(part)));
  }
  if (value.startsWith('{') && value.endsWith('}')) {
    const table = {};
    for (const pair of splitTopLevel(value.slice(1, -1))) {
      const eq = pair.indexOf('=');
      if (eq < 0) continue;
      table[tomlKey(pair.slice(0, eq))] = tomlValue(pair.slice(eq + 1));
    }
    return table;
  }
  if (value === 'true') return true;
  if (value === 'false') return false;
  return value;
}

/** Drop a trailing TOML comment while leaving # inside quotes alone. */
function stripTomlComment(line) {
  let quote = '';
  let escaped = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (escaped) escaped = false;
    else if (quote) {
      if (ch === '\\' && quote === '"') escaped = true;
      else if (ch === quote) quote = '';
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '#') return line.slice(0, i);
  }
  return line;
}

/** Count of [ minus ] in one line of TOML, ignoring brackets inside quotes. */
function bracketBalance(line) {
  const bare = line.replace(/"(?:\\.|[^"\\])*"|'[^']*'/g, '');
  return bare.split('[').length - bare.split(']').length;
}

/**
 * Minimal TOML reader for Codex's [mcp_servers.<name>] tables. Anything else
 * in the file is ignored, rather than pretending to support all of TOML.
 */
function parseCodexToml(text) {
  const servers = new Map();
  const lines = String(text).split(/\r?\n/);
  let current = null;
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = stripTomlComment(lines[i]).trim();
    if (!trimmed) continue;
    const header = trimmed.match(/^\[mcp_servers\.(.+?)\]$/);
    if (header) {
      const parts = splitTopLevel(header[1], '.').map(tomlKey);
      const name = parts.shift();
      if (!name) throw new Error('Invalid Codex MCP server name');
      if (!servers.has(name)) servers.set(name, {});
      current = { server: servers.get(name), section: parts.join('.') };
      continue;
    }
    if (trimmed.startsWith('[')) {
      current = null;
      continue;
    }
    if (!current) continue;
    const eq = trimmed.indexOf('=');
    if (eq < 0) continue;
    const key = tomlKey(trimmed.slice(0, eq));
    let rawValue = trimmed.slice(eq + 1).trim();
    if (rawValue.startsWith('[')) {
      // An array may span lines: keep reading until its brackets close.
      let open = bracketBalance(rawValue);
      while (open > 0) {
        i += 1;
        if (i >= lines.length) throw new Error('Unclosed array in TOML config');
        const next = stripTomlComment(lines[i]).trim();
        rawValue += ` ${next}`;
        open += bracketBalance(next);
      }
    }
    const value = tomlValue(rawValue);
    if (current.section === 'env') current.server.env = { ...(current.server.env || {}), [key]: value };
    else if (current.section === 'http_headers') current.server.headers = { ...(current.server.headers || {}), [key]: value };
    else current.server[key] = value;
  }
  return servers.size ? { mcp_servers: Object.fromEntries(servers) } : null;
}

function stringMap(value, label, warnings) {
  if (value === undefined || value === null) return {};
  if (!isObject(value)) throw new Error(`${label} must be an object`);
  const out = {};
  for (const [key, item] of Object.entries(value)) {
    if (item === undefined || item === null || typeof item === 'object') {
      warnings.push(`Ignored ${label}.${key}: expected a string value`);
      continue;
    }
    const text = String(item);
    if (text.length > MAX_VALUE_CHARS) throw new Error(`${label}.${key} is too long`);
    out[key] = text;
  }
  if (Object.keys(out).length > MAX_LIST_ITEMS) throw new Error(`${label} has too many entries`);
  return out;
}

function normalizeEntry(raw, fallbackName, warnings) {
  if (typeof raw === 'string') {
    const value = raw.trim();
    if (/^https?:\/\//i.test(value)) {
      return { name: normalizeServerName(fallbackName), transport: 'http', url: value, headers: {}, command: [], env: [], warnings };
    }
    return {
      name: normalizeServerName(fallbackName),
      transport: 'stdio',
      url: '',
      headers: {},
      command: splitCommandLine(value),
      env: [],
      warnings,
    };
  }
  if (!isObject(raw)) throw new Error('MCP server config must be an object or a URL/command');

  const type = String(raw.type || '').toLowerCase();
  if (['sse', 'ws', 'websocket', 'sdk'].includes(type)) {
    throw new Error(`${type} MCP servers are not supported; use a Streamable HTTP URL`);
  }
  if (type && !['http', 'streamable-http', 'remote', 'stdio', 'local'].includes(type)) {
    warnings.push(`Ignored unknown type "${type}"`);
  }

  const command = Array.isArray(raw.command)
    ? raw.command.map(String)
    : raw.command
      ? splitCommandLine(String(raw.command))
      : [];
  if (Array.isArray(raw.args)) command.push(...raw.args.map(String));
  else if (raw.args) throw new Error('args must be an array');
  if (command.length > MAX_LIST_ITEMS) throw new Error('command has too many arguments');

  const url = String(raw.url || '').trim();
  if (url && command.length) warnings.push('Ignored URL because a command was supplied');
  const remote = Boolean(url) && !command.length;
  if (remote && !/^https?:\/\//i.test(url)) throw new Error('A valid http(s) URL is required');
  if (!remote && !command.length) throw new Error('Config needs either a URL or a command');

  const headers = stringMap(raw.headers || raw.http_headers, 'headers', warnings);
  const envObject = stringMap(raw.environment || raw.env, 'env', warnings);
  if (raw.bearer_token_env_var) throw new Error('bearer_token_env_var cannot be resolved by the hub; paste the header value instead');
  if (raw.enabled === false) warnings.push('Disabled server will be installed enabled');
  if (raw.cwd) warnings.push('cwd from the client config is ignored; servers run in an isolated home');

  const name = normalizeServerName(fallbackName || raw.name);
  if (!name) throw new Error('A server name is required');
  return { name, transport: remote ? 'http' : 'stdio', url: remote ? url : '', headers, command: remote ? [] : command, env: Object.entries(envObject), warnings };
}

function unwrap(doc) {
  if (typeof doc === 'string') return new Map([['', doc]]);
  if (Array.isArray(doc)) {
    const entries = new Map();
    doc.forEach((item, index) => {
      const name = normalizeServerName(item?.name || `server-${index + 1}`);
      if (entries.has(name)) throw new Error(`Duplicate MCP server name: ${name}`);
      entries.set(name, item);
    });
    return entries;
  }
  if (!isObject(doc)) throw new Error('MCP config must be a JSON or TOML object');
  for (const key of ['mcpServers', 'servers', 'mcp_servers']) {
    if (isObject(doc[key])) return new Map(Object.entries(doc[key]));
  }
  if (isObject(doc.mcp)) {
    if (isObject(doc.mcp.servers)) return new Map(Object.entries(doc.mcp.servers));
    // Older OpenCode configs put server names directly under "mcp".
    const legacy = Object.entries(doc.mcp).filter(([, value]) => isObject(value) || typeof value === 'string');
    if (legacy.length) return new Map(legacy);
  }
  return new Map([['', doc]]);
}

/**
 * Parse config pasted from Claude Code, Cursor, VS Code, OpenCode or Codex.
 * Accepts a full config file, a single entry, a bare URL or a launch command.
 */
export function parseMcpConfig(text, { name: nameOverride = '', index = null } = {}) {
  const source = typeof text === 'string' ? text.trim() : text;
  if (!source || (typeof source === 'string' && source.length > MAX_CONFIG_CHARS)) {
    throw new Error(`Paste an MCP config (max ${MAX_CONFIG_CHARS} characters)`);
  }
  if (/\$\{|\{env:/.test(typeof source === 'string' ? source : JSON.stringify(source))) {
    throw new Error('Environment placeholders cannot be resolved by the hub; paste literal values instead');
  }

  let doc;
  if (typeof source !== 'string') {
    doc = source;
  } else {
    // Detect on the stripped text: a JSONC config may start with a comment.
    const json = jsoncToJson(source).trimStart();
    const isToml = source.includes('[mcp_servers.') && !json.startsWith('{');
    const looksJson = json.startsWith('{') || (json.startsWith('[') && !isToml);
    if (/^https?:\/\//i.test(source) || (!looksJson && !isToml)) {
      doc = source;
    } else if (isToml) {
      doc = parseCodexToml(source);
      if (!doc) throw new Error('No [mcp_servers.<name>] tables found in the TOML config');
    } else {
      try {
        doc = JSON.parse(json);
      } catch (err) {
        throw new Error(`Invalid JSON MCP config: ${err.message}`);
      }
    }
  }

  const wrappers = unwrap(doc);
  const keys = [...wrappers.keys()];
  if (!keys.length) throw new Error('No MCP servers found in the config');
  if (index !== null && keys[index] === undefined) throw new Error('MCP server index is out of range');
  if (index === null && nameOverride && keys.length > 1) {
    throw new Error('This config contains several servers; choose one to install');
  }
  const chosen = index !== null ? [keys[index]] : nameOverride ? [keys[0]] : keys;
  const warnings = [];
  const entries = chosen.map((key) => {
    const ownName = key || normalizeServerName(wrappers.get(key)?.name) || 'mcp-server';
    const fallback = chosen.length === 1 && nameOverride ? nameOverride : ownName;
    const entry = normalizeEntry(wrappers.get(key), fallback, warnings);
    if (!entry.name) throw new Error(`Invalid server name: ${key}`);
    return entry;
  });
  return { entries, warnings };
}

function tomlString(value) {
  return JSON.stringify(String(value));
}

function tomlKeyOutput(key) {
  return /^[A-Za-z0-9_-]+$/.test(key) ? key : tomlString(key);
}

/** Render a canonical entry as a config snippet for one MCP client. */
export function formatClientConfig(entry, client = 'claude', { includeSecrets = false } = {}) {
  const option = CLIENT_OPTIONS.find((c) => c.id === client);
  if (!option) throw new Error(`Unknown MCP client: ${client}`);
  const name = normalizeServerName(entry.name);
  if (!name) throw new Error('A server name is required');
  const remote = entry.transport === 'http';
  const command = remote ? [] : entry.command || [];
  const headers = entry.headers || {};
  const env = entry.env || {};
  const secret = (value) => (!includeSecrets ? '<YOUR_VALUE>' : value);
  const headerMap = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k, secret(v)]));
  const envMap = Object.fromEntries(Object.entries(env).map(([k, v]) => [k, secret(v)]));

  if (client === 'codex') {
    const lines = [`[mcp_servers.${tomlKeyOutput(name)}]`];
    if (remote) {
      lines.push(`url = ${tomlString(entry.url)}`);
      if (Object.keys(headerMap).length) {
        const pairs = Object.entries(headerMap).map(([k, v]) => `${tomlString(k)} = ${tomlString(v)}`);
        lines.push(`http_headers = { ${pairs.join(', ')} }`);
      }
    } else {
      if (!command.length) throw new Error('A command is required for a stdio server');
      lines.push(`command = ${tomlString(command[0])}`);
      if (command.length > 1) lines.push(`args = [${command.slice(1).map(tomlString).join(', ')}]`);
    }
    const envEntries = Object.entries(envMap);
    if (envEntries.length) {
      lines.push('', `[mcp_servers.${tomlKeyOutput(name)}.env]`);
      for (const [key, value] of envEntries) lines.push(`${tomlKeyOutput(key)} = ${tomlString(value)}`);
    }
    return lines.join('\n');
  }

  if (client === 'opencode') {
    const server = remote
      ? { type: 'remote', url: entry.url, ...(Object.keys(headerMap).length ? { headers: headerMap, oauth: false } : {}) }
      : { type: 'local', command, ...(Object.keys(envMap).length ? { environment: envMap } : {}) };
    return `${JSON.stringify({ $schema: 'https://opencode.ai/config.json', mcp: { servers: { [name]: server } } }, null, 2)}\n`;
  }

  if (!remote && !command.length) throw new Error('A command is required for a stdio server');
  const local = {
    command: command[0],
    ...(command.length > 1 ? { args: command.slice(1) } : {}),
    ...(Object.keys(envMap).length ? { env: envMap } : {}),
  };
  const remoteConfig = { url: entry.url, ...(Object.keys(headerMap).length ? { headers: headerMap } : {}) };
  let server;
  if (client === 'claude') server = remote ? { type: 'http', ...remoteConfig } : { type: 'stdio', ...local };
  else if (client === 'cursor') server = remote ? remoteConfig : local;
  else server = remote ? { type: 'http', ...remoteConfig } : { type: 'stdio', ...local };
  return `${JSON.stringify({ mcpServers: { [name]: server } }, null, 2)}\n`;
}

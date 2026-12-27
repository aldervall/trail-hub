import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  randomUUID,
} from 'node:crypto';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { nowIso } from './db.js';
import { logActivity } from './auth.js';
import { listLearnings } from './memory.js';
import { getBrand, getDeck, listMediaAssets, updateDeck } from './slides.js';

export const PROVIDER_PRESETS = {
  'antigravity-cli': {
    label: 'Antigravity CLI (agy)',
    defaultBaseUrl: 'http://host.docker.internal:3411/agy/v1',
    defaultModel: 'gemini-4-neon-medium',
  },
  // base_url `local` runs the `claude` CLI baked into the hub image, signed in with a
  // `claude setup-token` token (provider key, or CLAUDE_CODE_OAUTH_TOKEN). A URL still
  // points at the host CLI bridge (scripts/cli-bridge.js).
  'claude-code': {
    label: 'Claude Code CLI (claude)',
    defaultBaseUrl: 'local',
    defaultModel: 'haiku',
  },
  anthropic: {
    label: 'Anthropic (Claude)',
    defaultBaseUrl: 'https://api.anthropic.com',
    defaultModel: 'claude-sonnet-5-6',
  },
  gemini: {
    label: 'Google Gemini',
    defaultBaseUrl: 'https://generativelanguage.googleapis.com',
    defaultModel: 'gemini-2.5-flash',
  },
  openai: {
    label: 'OpenAI',
    defaultBaseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-4.1-mini',
  },
  // Any type without a special case in callAiModel speaks OpenAI chat completions.
  'aldervall-gateway': {
    label: 'Aldervall AI Gateway',
    defaultBaseUrl: 'https://ai.aldervall.se/v1',
    defaultModel: 'qwen4-35b-a3b-balanced',
  },
  'openai-compatible': {
    label: 'OpenAI-Compatible (OpenRouter / GPUStack / Ollama)',
    defaultBaseUrl: 'https://openrouter.ai/api/v1',
    defaultModel: 'anthropic/claude-sonnet-5.6',
  },
};

function deriveKey(secret) {
  return createHash('sha256').update(`trail-hub-ai-key:${secret}`).digest();
}

export function encryptSecret(plaintext, secret) {
  const clean = String(plaintext || '').trim();
  if (!clean) return '';
  const key = deriveKey(secret);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(clean, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString('base64')}:${tag.toString('base64')}:${encrypted.toString('base64')}`;
}

export function decryptSecret(stored, secret) {
  if (!stored) return '';
  const parts = String(stored).split(':');
  if (parts.length !== 4 || parts[0] !== 'v1') return '';
  const [, ivB64, tagB64, dataB64] = parts;
  const key = deriveKey(secret);
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(ivB64, 'base64'));
  decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
  const plain = Buffer.concat([
    decipher.update(Buffer.from(dataB64, 'base64')),
    decipher.final(),
  ]);
  return plain.toString('utf8');
}

export function maskApiKey(key) {
  const s = String(key || '').trim();
  if (!s) return '';
  if (s.length <= 8) return '••••';
  return `${s.slice(0, 6)}•••${s.slice(-4)}`;
}

export const HUB_CLAUDE_PROVIDER_ID = 'hub-claude-code';

export function getHubClaudeSlideProvider(config, { teamId = null, isDefault = false } = {}) {
  const slides = config?.ai?.localChat?.claudeSlides;
  if (!slides?.token) return null;
  return {
    id: HUB_CLAUDE_PROVIDER_ID,
    team_id: teamId,
    workspace_id: null,
    name: 'Claude Code (hub setup-token)',
    provider_type: 'claude-code',
    base_url: 'local',
    model: slides.model || 'sonnet',
    api_key_enc: '',
    api_key_hint: slides.tokenHint || '',
    has_api_key: true,
    is_default: Boolean(isDefault),
    is_hub_managed: true,
    created_at: slides.updatedAt || '',
    updated_at: slides.updatedAt || '',
  };
}

function serializeProvider(row) {
  if (!row) return null;
  return {
    id: row.id,
    team_id: row.team_id,
    workspace_id: row.workspace_id || null,
    name: row.name,
    provider_type: row.provider_type,
    base_url: row.base_url,
    model: row.model,
    has_api_key: Boolean(row.api_key_enc || row.has_api_key),
    api_key_hint: row.api_key_hint || '',
    is_default: Boolean(row.is_default),
    is_hub_managed: Boolean(row.is_hub_managed),
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export function listAiProviders(db, { teamId, workspaceId = null, config = null }) {
  const rows = db
    .prepare(
      `SELECT * FROM ai_providers
       WHERE team_id = ? AND (workspace_id IS NULL OR workspace_id = ?)
       ORDER BY (workspace_id IS NOT NULL) DESC, is_default DESC, updated_at DESC`,
    )
    .all(teamId, workspaceId || '');
  const list = rows.map(serializeProvider);
  const hub = getHubClaudeSlideProvider(config, { teamId, isDefault: rows.length === 0 });
  if (hub) list.push(serializeProvider(hub));
  return list;
}

const SETUP_TOKEN_WRONG_PROVIDER =
  'That is a Claude Code setup token (sk-ant-oat…), not an Anthropic API key (sk-ant-api…). Choose "Claude Code (your subscription)" as the provider instead.';
const isSetupToken = (key) => /^sk-ant-oat/i.test(String(key || '').trim());

export function createAiProvider(db, config, user, { teamId, workspaceId = null, payload }) {
  const providerType = Object.keys(PROVIDER_PRESETS).includes(payload.provider_type)
    ? payload.provider_type
    : 'openai-compatible';
  const preset = PROVIDER_PRESETS[providerType];
  const name = String(payload.name || preset.label).trim();
  const baseUrl = String(payload.base_url || preset.defaultBaseUrl).trim().replace(/\/+$/, '');
  const model = String(payload.model || preset.defaultModel).trim();
  if (!name || !model) throw new Error('Provider name and model are required');

  const rawKey = String(payload.api_key || '').trim();
  if (providerType === 'anthropic' && isSetupToken(rawKey)) {
    throw Object.assign(new Error(SETUP_TOKEN_WRONG_PROVIDER), { status: 400 });
  }
  const apiKeyEnc = rawKey ? encryptSecret(rawKey, config.sessionSecret) : '';
  const apiKeyHint = maskApiKey(rawKey);
  const isDefault = Boolean(payload.is_default);
  const id = randomUUID();
  const ts = nowIso();

  if (isDefault) {
    if (workspaceId) {
      db.prepare('UPDATE ai_providers SET is_default = 0 WHERE team_id = ? AND workspace_id = ?').run(
        teamId,
        workspaceId,
      );
    } else {
      db.prepare('UPDATE ai_providers SET is_default = 0 WHERE team_id = ? AND workspace_id IS NULL').run(
        teamId,
      );
    }
  }

  db.prepare(
    `INSERT INTO ai_providers (
      id, team_id, workspace_id, name, provider_type, base_url, model,
      api_key_enc, api_key_hint, is_default, created_by, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    teamId,
    workspaceId || null,
    name,
    providerType,
    baseUrl,
    model,
    apiKeyEnc,
    apiKeyHint,
    isDefault ? 1 : 0,
    user?.id || null,
    ts,
    ts,
  );

  return serializeProvider(db.prepare('SELECT * FROM ai_providers WHERE id = ?').get(id));
}

export function updateAiProvider(db, config, teamId, id, payload) {
  const row = db.prepare('SELECT * FROM ai_providers WHERE id = ? AND team_id = ?').get(id, teamId);
  if (!row) return null;

  const providerType = Object.keys(PROVIDER_PRESETS).includes(payload.provider_type)
    ? payload.provider_type
    : row.provider_type;
  const name = payload.name !== undefined ? String(payload.name).trim() : row.name;
  const baseUrl =
    payload.base_url !== undefined ? String(payload.base_url).trim().replace(/\/+$/, '') : row.base_url;
  const model = payload.model !== undefined ? String(payload.model).trim() : row.model;
  const isDefault = payload.is_default !== undefined ? Boolean(payload.is_default) : Boolean(row.is_default);

  let apiKeyEnc = row.api_key_enc;
  let apiKeyHint = row.api_key_hint;
  const newKey = payload.api_key !== undefined && String(payload.api_key).trim() !== '';
  // A saved key only ever goes to the server it was entered for.
  if (row.api_key_enc && !newKey && (baseUrl !== row.base_url || providerType !== row.provider_type)) {
    const err = new Error('Enter the API key again to change the provider type or base URL');
    err.status = 400;
    throw err;
  }
  if (newKey) {
    const rawKey = String(payload.api_key).trim();
    if (providerType === 'anthropic' && isSetupToken(rawKey)) {
      throw Object.assign(new Error(SETUP_TOKEN_WRONG_PROVIDER), { status: 400 });
    }
    apiKeyEnc = encryptSecret(rawKey, config.sessionSecret);
    apiKeyHint = maskApiKey(rawKey);
  }

  if (isDefault) {
    if (row.workspace_id) {
      db.prepare('UPDATE ai_providers SET is_default = 0 WHERE team_id = ? AND workspace_id = ?').run(
        teamId,
        row.workspace_id,
      );
    } else {
      db.prepare('UPDATE ai_providers SET is_default = 0 WHERE team_id = ? AND workspace_id IS NULL').run(
        teamId,
      );
    }
  }

  db.prepare(
    `UPDATE ai_providers
     SET name = ?, provider_type = ?, base_url = ?, model = ?, api_key_enc = ?, api_key_hint = ?, is_default = ?, updated_at = ?
     WHERE id = ? AND team_id = ?`,
  ).run(name, providerType, baseUrl, model, apiKeyEnc, apiKeyHint, isDefault ? 1 : 0, nowIso(), id, teamId);

  return serializeProvider(db.prepare('SELECT * FROM ai_providers WHERE id = ?').get(id));
}

export function deleteAiProvider(db, teamId, id) {
  const info = db.prepare('DELETE FROM ai_providers WHERE id = ? AND team_id = ?').run(id, teamId);
  return info.changes > 0;
}

const estimateTokens = (chars) => Math.ceil(Number(chars || 0) / 4);

/** Records one AI call so `/usage` can show how much this workspace has used. */
export function recordAiUsage(db, { workspaceId, provider, user, kind, promptChars, completionChars, durationMs, ok, error = '' }) {
  db.prepare(
    `INSERT INTO ai_usage (
      id, workspace_id, provider_id, provider_name, model, user_id, kind,
      tokens_in, tokens_out, duration_ms, ok, error, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    randomUUID(),
    workspaceId,
    provider?.id || null,
    provider?.name || '',
    provider?.model || '',
    user?.id || null,
    kind,
    estimateTokens(promptChars),
    estimateTokens(completionChars),
    Math.round(durationMs || 0),
    ok ? 1 : 0,
    String(error || '').slice(0, 300),
    nowIso(),
  );
}

function usageWindow(db, workspaceId, sinceIso) {
  const rows = db
    .prepare(
      `SELECT model, COUNT(*) AS calls, SUM(ok) AS ok_calls, SUM(tokens_in) AS tokens_in,
              SUM(tokens_out) AS tokens_out, AVG(duration_ms) AS avg_ms
       FROM ai_usage WHERE workspace_id = ? AND created_at >= ? GROUP BY model ORDER BY calls DESC`,
    )
    .all(workspaceId, sinceIso);
  const by_model = rows.map((r) => ({
    model: r.model,
    calls: Number(r.calls),
    failed: Number(r.calls) - Number(r.ok_calls || 0),
    tokens_in: Number(r.tokens_in || 0),
    tokens_out: Number(r.tokens_out || 0),
    avg_seconds: Math.round(Number(r.avg_ms || 0) / 100) / 10,
  }));
  return {
    calls: by_model.reduce((a, r) => a + r.calls, 0),
    failed: by_model.reduce((a, r) => a + r.failed, 0),
    tokens_in: by_model.reduce((a, r) => a + r.tokens_in, 0),
    tokens_out: by_model.reduce((a, r) => a + r.tokens_out, 0),
    by_model,
  };
}

/** Usage this workspace has generated through Trail Hub (token counts are estimates: ~4 chars/token). */
export function getLocalUsage(db, workspaceId) {
  const now = Date.now();
  return {
    last_24h: usageWindow(db, workspaceId, new Date(now - 86_400_000).toISOString()),
    last_7d: usageWindow(db, workspaceId, new Date(now - 7 * 86_400_000).toISOString()),
    tokens_are_estimates: true,
  };
}

/** A Claude Code provider that runs the `claude` CLI inside this container instead of via the host bridge. */
export function isLocalClaude(provider) {
  const base = String(provider?.base_url || '').trim().toLowerCase();
  return provider?.provider_type === 'claude-code' && (base === '' || base === 'local');
}

const LOCAL_CLAUDE_MODELS = ['haiku', 'sonnet', 'opus'].map((id) => ({
  id,
  label: `Claude ${id[0].toUpperCase()}${id.slice(1)}`,
  group: 'Claude Code',
}));

/** Prior turns as one prompt; the system prompt goes in `--system-prompt`. */
function flattenTurns(turns) {
  if (turns.length === 1 && turns[0].role !== 'assistant') return String(turns[0].content || '');
  return turns
    .map((m) => `${m.role === 'assistant' ? '[PREVIOUS ASSISTANT REPLY]' : '[USER]'}\n${String(m.content || '')}`)
    .join('\n\n');
}

/**
 * One headless `claude -p` call. The prompt goes on stdin (deck JSON can be past
 * the 128 KB argv limit); no tools, MCP, slash commands or saved sessions.
 * Auth: `token` (from `claude setup-token`) or CLAUDE_CODE_OAUTH_TOKEN in the env.
 * `json: true` resolves with Claude Code's JSON result (`result`, `usage`, and
 * `structured_output` when `jsonSchema` is given) instead of plain text.
 */
export function runLocalClaude({ systemPrompt, prompt, model, token, timeoutMs, bin, json = false, jsonSchema = null, signal = null }) {
  return new Promise((resolve, reject) => {
    const abortError = () => {
      const e = new Error('aborted');
      e.name = 'AbortError';
      return e;
    };
    if (signal?.aborted) {
      reject(abortError());
      return;
    }

    const args = [
      '-p',
      '--output-format', json || jsonSchema ? 'json' : 'text',
      '--tools', '',
      '--strict-mcp-config',
      '--disable-slash-commands',
      '--no-session-persistence',
    ];
    if (jsonSchema) args.push('--json-schema', JSON.stringify(jsonSchema));
    if (systemPrompt) args.push('--system-prompt', systemPrompt);
    if (model && model !== 'default') args.push('--model', model);
    const env = { ...process.env, DISABLE_AUTOUPDATER: '1' };
    if (token) {
      env.CLAUDE_CODE_OAUTH_TOKEN = token;
      // Ensure a stale ANTHROPIC_API_KEY in the container cannot override the setup token.
      delete env.ANTHROPIC_API_KEY;
    }
    if (!env.CLAUDE_CODE_OAUTH_TOKEN && !env.ANTHROPIC_API_KEY) {
      reject(new Error('Claude Code is not signed in: run `claude setup-token` and save the token as this provider\'s key (or CLAUDE_CODE_OAUTH_TOKEN in the hub\'s .env)'));
      return;
    }

    let out = '';
    let err = '';
    let timedOut = false;
    let aborted = false;
    const child = spawn(bin || process.env.CLAUDE_BIN || 'claude', args, {
      cwd: tmpdir(),
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const onAbort = () => {
      aborted = true;
      child.kill('SIGTERM');
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    const cleanup = () => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
    }, timeoutMs);
    child.stdout.on('data', (c) => { out += c; });
    child.stderr.on('data', (c) => { err += c; });
    child.on('error', (e) => {
      cleanup();
      reject(new Error(e.code === 'ENOENT' ? 'The claude CLI is not installed in this container' : e.message));
    });
    child.on('close', (code) => {
      cleanup();
      if (timedOut || aborted) {
        reject(abortError());
      } else if (json || jsonSchema) {
        let parsed = null;
        try {
          parsed = JSON.parse(out);
        } catch {
          /* not JSON: report the CLI's own words below */
        }
        if (parsed && !parsed.is_error && code === 0) resolve(parsed);
        else reject(new Error(String(parsed?.result || err || out || `claude exited with code ${code}`).trim().slice(0, 600)));
      } else if (code !== 0) {
        reject(new Error((err || out || `claude exited with code ${code}`).trim().slice(0, 600)));
      } else {
        resolve(out.trim());
      }
    });
    child.stdin.on('error', () => {});
    child.stdin.end(prompt);
  });
}

function bridgeRoot(provider) {
  // base_url looks like http://host.docker.internal:3411/agy/v1
  return provider.base_url.replace(/\/+$/, '');
}

/** Models the provider can use. Local CLI bridges and OpenAI-style APIs expose GET /models. */
export async function fetchProviderModels(provider, apiKey, fetchImpl = fetch) {
  const fallback = [{ id: provider.model, label: provider.model }];
  if (isLocalClaude(provider)) return LOCAL_CLAUDE_MODELS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 60_000);
  try {
    if (provider.provider_type === 'gemini') {
      const r = await fetchImpl(
        `${provider.base_url}/v1beta/models?key=${encodeURIComponent(apiKey)}`,
        { signal: controller.signal },
      );
      const data = await r.json().catch(() => ({}));
      const list = (data.models || [])
        .filter((m) => (m.supportedGenerationMethods || []).includes('generateContent'))
        .map((m) => ({ id: String(m.name || '').replace(/^models\//, ''), label: m.displayName || m.name }));
      return list.length ? list : fallback;
    }

    const headers = {};
    let url = `${bridgeRoot(provider)}/models`;
    if (provider.provider_type === 'anthropic') {
      if (isSetupToken(apiKey)) throw new Error(SETUP_TOKEN_WRONG_PROVIDER);
      url = `${provider.base_url}/v1/models`;
      headers['x-api-key'] = apiKey;
      headers['anthropic-version'] = '2023-06-01';
    } else if (apiKey) {
      headers.Authorization = `Bearer ${apiKey}`;
    }
    const r = await fetchImpl(url, { headers, signal: controller.signal });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(data.error?.message || `HTTP ${r.status}`);
    const list = (data.data || []).map((m) => ({
      id: m.id,
      label: m.label || m.display_name || m.id,
      group: m.group || '',
    }));
    return list.length ? list : fallback;
  } catch (err) {
    const e = new Error(err?.name === 'AbortError' ? 'Timeout when listing models' : err.message);
    e.fallback = fallback;
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

/** Live quota — only the Antigravity CLI bridge reports this (same data as `/usage` in agy). */
export async function fetchProviderQuota(provider, apiKey, fetchImpl = fetch, { refresh = false } = {}) {
  if (provider.provider_type !== 'antigravity-cli') return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 90_000);
  try {
    const r = await fetchImpl(`${bridgeRoot(provider)}/usage${refresh ? '?refresh=1' : ''}`, {
      headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
      signal: controller.signal,
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(data.error?.message || `HTTP ${r.status}`);
    return data;
  } finally {
    clearTimeout(timer);
  }
}

export function getProviderForUser(db, workspace, providerId = null, config = null) {
  return getRawProvider(db, workspace.team_id, workspace.id, providerId, config);
}

export function providerSecret(provider, config) {
  return decryptSecret(provider.api_key_enc, config.sessionSecret);
}

/** The key a call uses: the provider's own, or for Claude Code in the hub the hub-wide setup token. */
function providerKey(provider, config) {
  const own = providerSecret(provider, config);
  if (own || !isLocalClaude(provider)) return own;
  const chat = config?.ai?.localChat;
  return chat?.claudeSlides?.token || chat?.claude?.token || chat?.claudeSavedToken || chat?.claudeEnvToken || '';
}

/**
 * Asks a provider for one short reply, so a wrong key, address or model shows up before anyone
 * needs it. Takes a saved provider's id, or the values of one not saved yet.
 */
export async function testAiProvider(db, config, { workspace, id = '', payload = {} }, fetchImpl = fetch) {
  let row;
  let key;
  if (id) {
    row = getRawProvider(db, workspace.team_id, workspace.id, id, config);
    if (!row) throw Object.assign(new Error('AI provider not found'), { status: 404 });
    key = providerKey(row, config);
  } else {
    const type = Object.hasOwn(PROVIDER_PRESETS, payload.provider_type) ? payload.provider_type : 'openai-compatible';
    const preset = PROVIDER_PRESETS[type];
    row = {
      provider_type: type,
      base_url: String(payload.base_url || preset.defaultBaseUrl).trim().replace(/\/+$/, ''),
      model: String(payload.model || preset.defaultModel).trim(),
      api_key_enc: '',
    };
    key = String(payload.api_key || '').trim() || providerKey(row, config);
  }
  const started = Date.now();
  try {
    const reply = await callAiModel(
      row,
      key,
      {
        systemPrompt: 'This is a connection test. Reply with JSON only.',
        userPrompt: 'Reply with {"ok":true}',
        timeoutMs: 45_000,
        claudeRunner: config?.ai?.localChat?.claudeRunner || runLocalClaude,
      },
      fetchImpl,
    );
    if (!String(reply || '').trim()) throw new Error('It answered, but the reply was empty. Check the model ID.');
    return { ok: true, model: row.model, ms: Date.now() - started };
  } catch (err) {
    const message = String(err?.message || 'The test failed');
    return { ok: false, model: row.model, error: (key ? message.split(key).join('[key]') : message).slice(0, 400) };
  }
}

/** Adds a pointer to /usage and /model when a failure looks like an exhausted quota. */
function decorateQuotaError(err) {
  const msg = String(err?.message || '');
  if (/quota|limit|exhaust|resource_exhausted|\b429\b|rate/i.test(msg)) {
    err.message = `${msg}\nThe quota for this model seems to be used up. Type /usage to see it and /model <id> to switch model.`;
  }
  return err;
}

function getRawProvider(db, teamId, workspaceId, providerId = null, config = null) {
  if (providerId === HUB_CLAUDE_PROVIDER_ID) {
    return getHubClaudeSlideProvider(config, { teamId });
  }
  if (providerId) {
    return (
      db
        .prepare(
          'SELECT * FROM ai_providers WHERE id = ? AND team_id = ? AND (workspace_id IS NULL OR workspace_id = ?)',
        )
        .get(providerId, teamId, workspaceId || '') || null
    );
  }
  return (
    db
      .prepare(
        `SELECT * FROM ai_providers
         WHERE team_id = ? AND (workspace_id IS NULL OR workspace_id = ?)
         ORDER BY (workspace_id = ?) DESC, is_default DESC, updated_at DESC
         LIMIT 1`,
      )
      .get(teamId, workspaceId || '', workspaceId || '') ||
    getHubClaudeSlideProvider(config, { teamId, isDefault: true }) ||
    null
  );
}

function extractJsonObject(text) {
  const s = String(text || '').trim();
  if (!s) throw new Error('AI returned an empty response');
  try {
    return JSON.parse(s);
  } catch {
    // Strip markdown code fences if present
    const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fence) {
      return JSON.parse(fence[1].trim());
    }
    const first = s.indexOf('{');
    const last = s.lastIndexOf('}');
    if (first !== -1 && last > first) {
      return JSON.parse(s.slice(first, last + 1));
    }
    throw new Error('Could not parse JSON slide response from AI provider');
  }
}

export async function callAiModel(
  providerRow,
  apiKey,
  {
    systemPrompt,
    userPrompt,
    messages = null,
    timeoutMs = Number.parseInt(process.env.AI_TIMEOUT_MS || '240000', 10),
    claudeRunner = runLocalClaude,
  },
  fetchImpl = fetch,
) {
  const type = providerRow.provider_type;
  const baseUrl = String(providerRow.base_url || '').replace(/\/+$/, '');
  const model = providerRow.model;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const turns =
    Array.isArray(messages) && messages.length
      ? messages
      : [{ role: 'user', content: userPrompt }];

  try {
    if (isLocalClaude(providerRow)) {
      const out = await claudeRunner({
        systemPrompt,
        prompt: flattenTurns(turns),
        model,
        token: apiKey,
        timeoutMs,
      });
      return typeof out === 'string' ? out : String(out?.result || '');
    }

    if (type === 'anthropic') {
      if (!apiKey) throw new Error('Anthropic provider requires an API key');
      if (isSetupToken(apiKey)) throw new Error(SETUP_TOKEN_WRONG_PROVIDER);
      const r = await fetchImpl(`${baseUrl}/v1/messages`, {
        method: 'POST',
        signal: controller.signal,
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify({
          model,
          // Thinking counts toward this on current models, so leave room for a whole deck.
          max_tokens: 16_000,
          system: systemPrompt,
          messages: turns.map((m) => ({
            role: m.role === 'assistant' ? 'assistant' : 'user',
            content: String(m.content || ''),
          })),
        }),
      });
      const data = await r.json().catch(() => ({}));
      if (!r.ok) {
        throw new Error(data.error?.message || `Anthropic HTTP ${r.status}`);
      }
      if (data.stop_reason === 'refusal') throw new Error('Claude declined this request. Try wording it differently.');
      if (data.stop_reason === 'max_tokens') throw new Error('The answer was too long and got cut off. Try "Current slide", or ask for fewer changes at once.');
      return (data.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('');
    }

    if (type === 'gemini') {
      if (!apiKey) throw new Error('Gemini provider requires an API key');
      const url = `${baseUrl}/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
      const r = await fetchImpl(url, {
        method: 'POST',
        signal: controller.signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: systemPrompt }] },
          contents: turns.map((m) => ({
            role: m.role === 'assistant' ? 'model' : 'user',
            parts: [{ text: String(m.content || '') }],
          })),
          generationConfig: { responseMimeType: 'application/json' },
        }),
      });
      const data = await r.json().catch(() => ({}));
      if (!r.ok) {
        throw new Error(data.error?.message || `Gemini HTTP ${r.status}`);
      }
      return data.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('') || '';
    }

    // OpenAI / OpenAI-compatible (OpenRouter, GPUStack, Ollama, LiteLLM, vLLM, Groq)
    const endpoint = baseUrl.endsWith('/chat/completions')
      ? baseUrl
      : `${baseUrl}/chat/completions`;
    const headers = { 'Content-Type': 'application/json' };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

    const r = await fetchImpl(endpoint, {
      method: 'POST',
      signal: controller.signal,
      headers,
      body: JSON.stringify({
        model,
        temperature: 0.5,
        messages: [
          { role: 'system', content: systemPrompt },
          ...turns.map((m) => ({
            role: m.role === 'assistant' ? 'assistant' : 'user',
            content: String(m.content || ''),
          })),
        ],
      }),
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) {
      throw new Error(data.error?.message || data.message || `OpenAI-compatible HTTP ${r.status}`);
    }
    return data.choices?.[0]?.message?.content || '';
  } catch (err) {
    if (err?.name === 'AbortError' || /aborted/i.test(String(err?.message || ''))) {
      throw new Error(
        `The AI took too long (stopped after ${Math.round(timeoutMs / 1000)}s). Try "Current slide" for quicker changes, or a faster model.`,
      );
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

export function buildCliHandoffPrompt({ publicUrl, workspace, deck, instruction = '' }) {
  const task = instruction.trim() || `Improve and sharpen the marketing presentation "${deck.title}"`;
  return `Use the Trail Hub MCP server (${publicUrl}/mcp?workspace=${workspace.slug}) for project "${workspace.name}":

1. Call \`get_brand\` and \`get_context\` (query: "${workspace.name} brand marketing product") and \`make_collateral\` (kind: "deck").
2. Review deck "${deck.title}" (slug: "${deck.slug}") and all unresolved iteration feedback notes.
3. Follow every always_follow guardrail and avoid all off-brand terms.
4. Task: ${task}
5. Save the updated slides directly back to Slide Studio using \`save_deck\` with id: "${deck.id}", title: "${deck.title}", and the full updated \`slides\` array (layouts: cover, bullets, two-col, metrics, quote, cta, image-split, image-full; optional imageUrl, imageCaption, imageFit, diagramSvg).`;
}

export async function iterateDeckWithAi(
  db,
  config,
  workspace,
  deckIdOrSlug,
  user,
  { providerId = null, instruction, scope = 'deck', slideIndex = 0 },
  fetchImpl = fetch,
) {
  const cleanInstruction = String(instruction || '').trim();
  if (!cleanInstruction) throw new Error('Enter an instruction for the AI slide co-pilot');

  const deck = getDeck(db, workspace.id, deckIdOrSlug);
  if (!deck) throw new Error('Deck not found');

  const provider = getRawProvider(db, workspace.team_id, workspace.id, providerId, config);
  if (!provider) {
    throw new Error('No AI provider configured yet. Add an API key (Claude, Gemini, OpenAI, or local GPUStack/Ollama) first.');
  }

  const apiKey = providerKey(provider, config);
  const brand = getBrand(db, workspace.id);
  const mediaAssets = listMediaAssets(db, workspace.id);
  const learnings = listLearnings(db, workspace.id, { status: 'active' });
  const rules = learnings.filter((l) => l.always_follow);
  const topMemories = learnings.filter((l) => !l.always_follow && l.kind !== 'skill').slice(0, 10);

  const systemPrompt = `You are a sharp, brand-faithful presentation designer working inside Trail Hub Slide Studio.
Respond with ONLY a valid JSON object — no prose outside JSON.

Allowed slide layouts: "cover", "bullets", "two-col", "metrics", "quote", "cta", "image-split", "image-full".
- Use "image-split" for text/bullets on the left + a screenshot or custom SVG diagram on the right.
- Use "image-full" for a large centered diagram or product screenshot with title and caption.
- Images & Diagrams ARE FULLY SUPPORTED: set "imageUrl" to any uploaded workspace media URL (from workspace_media) or an image URL, with optional "imageCaption" and "imageFit" ("contain" or "cover"); or set "diagramSvg" to a clean, compact, brand-colored inline SVG (<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 360">...</svg>, no scripts).
Each slide object schema:
{
  "layout": "cover|bullets|two-col|metrics|quote|cta|image-split|image-full",
  "eyebrow": "SHORT UPPERCASE LABEL",
  "title": "Crisp headline (under 10 words)",
  "subtitle": "Optional concise supporting sentence",
  "bullets": ["Point 1", "Point 2"],
  "rightTitle": "Optional right column heading (for two-col)",
  "rightBullets": ["Right point 1"],
  "metrics": [{"value": "10x", "label": "Short metric label"}],
  "quote": "Quote text (for quote layout)",
  "quoteAuthor": "Attribution",
  "cta": "Button label (for cta layout)",
  "imageUrl": "Optional image URL from workspace_media or https://...",
  "imageCaption": "Optional caption below image/diagram",
  "imageFit": "contain|cover",
  "diagramSvg": "Optional inline SVG diagram",
  "speakerNotes": "Brief presenter guidance"
}

Return JSON in this exact shape:
{
  "summary": "One sentence summarizing what you improved",
  "slides": [ ... ]
}

Strictly obey the project's brand voice, off-brand rules, and always-follow guardrails.`;

  const singleMode = scope === 'slide' && deck.slides[slideIndex];
  const contextPayload = {
    project: { name: workspace.name, slug: workspace.slug, description: workspace.description },
    brand: {
      website: brand.website,
      tagline: brand.tagline,
      voice: brand.voice,
      off_brand: brand.off_brand,
      colors: brand.colors,
      fonts: brand.fonts,
    },
    workspace_media: mediaAssets.map((m) => ({ label: m.label, url: m.url })),
    always_follow_rules: rules.map((r) => ({ title: r.title, body: r.body })),
    project_knowledge: topMemories.map((m) => ({ title: m.title, body: m.body.slice(0, 350) })),
    deck_meta: {
      title: deck.title,
      subtitle: deck.subtitle,
      audience: deck.audience,
      unresolved_feedback: (deck.feedback || []).filter((f) => !f.resolved).map((f) => f.text),
    },
    mode: singleMode ? `Improve ONLY slide #${slideIndex + 1} and return a 1-element slides array.` : 'Return the complete updated slides array for the deck.',
    current_slides: singleMode ? [deck.slides[slideIndex]] : deck.slides,
    user_instruction: cleanInstruction,
  };

  const iterUserPrompt = JSON.stringify(contextPayload, null, 2);
  const iterStarted = Date.now();
  let rawText;
  try {
    rawText = await callAiModel(
      provider,
      apiKey,
      { systemPrompt, userPrompt: iterUserPrompt, claudeRunner: config?.ai?.localChat?.claudeRunner || runLocalClaude },
      fetchImpl,
    );
  } catch (err) {
    recordAiUsage(db, {
      workspaceId: workspace.id,
      provider,
      user,
      kind: 'iterate',
      promptChars: systemPrompt.length + iterUserPrompt.length,
      completionChars: 0,
      durationMs: Date.now() - iterStarted,
      ok: false,
      error: err.message,
    });
    throw decorateQuotaError(err);
  }
  recordAiUsage(db, {
    workspaceId: workspace.id,
    provider,
    user,
    kind: 'iterate',
    promptChars: systemPrompt.length + iterUserPrompt.length,
    completionChars: rawText.length,
    durationMs: Date.now() - iterStarted,
    ok: true,
  });

  const parsed = extractJsonObject(rawText);
  if (!Array.isArray(parsed.slides) || !parsed.slides.length) {
    throw new Error('AI response did not include a non-empty slides array');
  }

  let nextSlides;
  if (singleMode) {
    nextSlides = [...deck.slides];
    nextSlides[slideIndex] = { ...parsed.slides[0], id: deck.slides[slideIndex].id };
  } else {
    nextSlides = parsed.slides;
  }

  const updated = updateDeck(db, workspace.id, deck.id, user, { slides: nextSlides });
  logActivity(db, {
    workspaceId: workspace.id,
    userId: user?.id || null,
    kind: 'deck_ai_iterated',
    targetId: deck.id,
    summary: `AI (${provider.name}/${provider.model}) updated "${deck.title}": ${parsed.summary || cleanInstruction}`,
  });

  return {
    deck: updated,
    summary: String(parsed.summary || 'Slides updated with AI'),
    provider: { id: provider.id, name: provider.name, model: provider.model },
  };
}

export function listDeckChat(db, deckId) {
  return db
    .prepare(
      'SELECT id, deck_id, role, content, thinking, changes_json, slides_updated, provider_label, created_at FROM deck_chats WHERE deck_id = ? ORDER BY created_at ASC',
    )
    .all(deckId)
    .map((r) => {
      let changes = [];
      try {
        changes = JSON.parse(r.changes_json || '[]');
      } catch {
        changes = [];
      }
      return {
        id: r.id,
        deck_id: r.deck_id,
        role: r.role,
        content: r.content,
        thinking: r.thinking || '',
        changes: Array.isArray(changes) ? changes : [],
        slides_updated: Number(r.slides_updated || 0),
        provider_label: r.provider_label || '',
        created_at: r.created_at,
      };
    });
}

export function clearDeckChat(db, deckId) {
  db.prepare('DELETE FROM deck_chats WHERE deck_id = ?').run(deckId);
}

function slideSignature(s) {
  return JSON.stringify({
    layout: s.layout || '',
    eyebrow: s.eyebrow || '',
    title: s.title || '',
    subtitle: s.subtitle || '',
    bullets: s.bullets || [],
    rightTitle: s.rightTitle || '',
    rightBullets: s.rightBullets || [],
    metrics: s.metrics || [],
    quote: s.quote || '',
    quoteAuthor: s.quoteAuthor || '',
    cta: s.cta || '',
    imageUrl: s.imageUrl || '',
    imageCaption: s.imageCaption || '',
    imageFit: s.imageFit || 'contain',
    diagramSvg: s.diagramSvg || '',
  });
}

/**
 * Computes human-readable slide-level changes between before/after arrays
 * so the UI shows exact edits (and lets the user click straight to any edited slide).
 */
export function computeSlideChanges(beforeSlides = [], afterSlides = []) {
  const beforeById = new Map(beforeSlides.map((s, idx) => [s.id, { slide: s, idx }]));
  const beforeSigs = new Set(beforeSlides.map(slideSignature));
  const afterById = new Map(afterSlides.map((s, idx) => [s.id, { slide: s, idx }]));
  const afterSigs = new Set(afterSlides.map(slideSignature));
  const changes = [];

  afterSlides.forEach((s, idx) => {
    const sig = slideSignature(s);
    const prev = beforeById.get(s.id);
    if (!prev && !beforeSigs.has(sig)) {
      changes.push({
        action: 'added',
        slideIndex: idx,
        title: s.title || `Slide ${idx + 1}`,
        detail: `Lade till Slide ${idx + 1}: "${s.title}" (${s.layout})`,
      });
    } else if (prev && slideSignature(prev.slide) !== sig) {
      changes.push({
        action: 'edited',
        slideIndex: idx,
        title: s.title || `Slide ${idx + 1}`,
        detail: `Changed slide ${idx + 1}: "${s.title}"`,
      });
    } else if (!prev && beforeSlides[idx] && slideSignature(beforeSlides[idx]) !== sig) {
      // Same content moved to a new position
      changes.push({
        action: 'moved',
        slideIndex: idx,
        title: s.title || `Slide ${idx + 1}`,
        detail: `Flyttade "${s.title}" till Slide ${idx + 1}`,
      });
    }
  });

  beforeSlides.forEach((s, idx) => {
    const sig = slideSignature(s);
    if (!afterById.has(s.id) && !afterSigs.has(sig)) {
      changes.push({
        action: 'removed',
        slideIndex: null,
        title: s.title || `Slide ${idx + 1}`,
        detail: `Tog bort "${s.title}"`,
      });
    }
  });

  return changes;
}

/**
 * Multi-turn conversational AI slide assistant.
 * Can both answer questions/brainstorm AND directly edit the deck's slides.
 * Returns structured `thinking` (reasoning) and `changes` (exact slide actions).
 */
export async function chatWithDeckAi(
  db,
  config,
  workspace,
  deckIdOrSlug,
  user,
  { providerId = null, message, scope = 'deck', slideIndex = 0 },
  fetchImpl = fetch,
) {
  const userMessage = String(message || '').trim();
  if (!userMessage) throw new Error('Message cannot be empty');

  const deck = getDeck(db, workspace.id, deckIdOrSlug);
  if (!deck) throw new Error('Deck not found');

  const provider = getRawProvider(db, workspace.team_id, workspace.id, providerId, config);
  if (!provider) {
    throw new Error(
      'No AI provider configured yet. Click "+ Key" to add Claude, Gemini, OpenAI, or Antigravity CLI.',
    );
  }

  const apiKey = providerKey(provider, config);
  const brand = getBrand(db, workspace.id);
  const mediaAssets = listMediaAssets(db, workspace.id);
  const learnings = listLearnings(db, workspace.id, { status: 'active', viewerUserId: user?.id || null });
  const rules = learnings.filter((l) => l.always_follow);
  const topMemories = learnings.filter((l) => !l.always_follow && l.kind !== 'skill').slice(0, 10);

  const singleMode = scope === 'slide' && deck.slides[slideIndex];
  const systemPrompt = `You are a collaborative, brand-faithful AI presentation designer chatting live with the user inside Trail Hub Slide Studio.
Reply in the same language the user writes (e.g. Swedish if they write Swedish, English if English).

Respond with ONLY a valid JSON object matching this exact schema:
{
  "thinking": "2-4 concise sentences showing your reasoning: what brand rules/memories you considered, why you chose this layout/placement, and what trade-offs you made",
  "reply": "Short, clear conversational reply to the user",
  "changes": ["Short bullet describing each concrete action you took, e.g. Lade till Slide 2 om filosofin"],
  "slide_updates": null or [{"index": 1, "slide": { ...updated slide object... }}],
  "slides": null or [ ...full updated slides array... ]
}

Rules:
- FAST PATCHING (preferred when modifying 1-4 specific slides without adding/removing/reordering): set "slide_updates" to an array of {"index": 0-based slide index, "slide": {...}} and leave "slides": null. This is much faster and keeps all other slides untouched!
- FULL DECK (only when adding, deleting, reordering, or rewriting almost all slides): set "slides" to the complete updated array (preserving existing slide "id" fields) and leave "slide_updates": null.
  - ${singleMode ? `The user selected CURRENT SLIDE ONLY (slide #${slideIndex + 1}). Return a 1-element "slides" array (or 1-element "slide_updates") for that slide.` : 'Prefer "slide_updates" when only editing specific slides; use "slides" when adding/removing/reordering.'}
- When the user is only asking a question or brainstorming without wanting slide edits yet, set both "slides": null and "slide_updates": null and "changes": [].
- Allowed slide layouts: "cover", "bullets", "two-col", "metrics", "quote", "cta", "image-split", "image-full".
  - Use "image-split" for text/bullets on the left + a screenshot or custom SVG diagram on the right.
  - Use "image-full" for a large centered diagram or product screenshot with title and caption.
- Images & Diagrams ARE FULLY SUPPORTED:
  - Set "imageUrl" to any uploaded workspace media URL (from workspace_media below) or an image URL, with optional "imageCaption" and "imageFit" ("contain" or "cover").
  - For flowcharts, architecture diagrams, security flows, or concept sketches, generate clean, compact, brand-colored inline SVG directly in "diagramSvg" (e.g. <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 360">...</svg> — keep each SVG concise, clean rounded boxes, arrows, readable text >=14px, no scripts).
- Slide fields: id, layout, eyebrow, title, subtitle, bullets (string[]), rightTitle, rightBullets (string[]), metrics ([{value,label}]), quote, quoteAuthor, cta, imageUrl, imageCaption, imageFit, diagramSvg, speakerNotes.
- Strictly obey the workspace Brand Kit (voice, off-brand list) and all always-follow rules.

Workspace Context:
${JSON.stringify({
    project: { name: workspace.name, description: workspace.description },
    brand: {
      website: brand.website,
      tagline: brand.tagline,
      voice: brand.voice,
      off_brand: brand.off_brand,
      colors: brand.colors,
      fonts: brand.fonts,
    },
    workspace_media: mediaAssets.map((m) => ({ label: m.label, url: m.url })),
    always_follow_rules: rules.map((r) => ({ title: r.title, body: r.body })),
    project_memories: topMemories.map((m) => ({ title: m.title, body: m.body.slice(0, 260) })),
    deck: {
      title: deck.title,
      audience: deck.audience,
      unresolved_feedback: (deck.feedback || []).filter((f) => !f.resolved).map((f) => f.text),
      active_slide_index: slideIndex,
      slides: singleMode ? [deck.slides[slideIndex]] : deck.slides,
    },
  })}`;

  // Include up to last 12 chat turns for conversational memory
  const history = listDeckChat(db, deck.id).slice(-12);
  const messages = [
    ...history.map((h) => ({ role: h.role, content: h.content })),
    { role: 'user', content: userMessage },
  ];

  const chatPromptChars =
    systemPrompt.length + messages.reduce((sum, m) => sum + String(m.content || '').length, 0);
  const chatStarted = Date.now();
  let rawText;
  try {
    rawText = await callAiModel(
      provider,
      apiKey,
      { systemPrompt, messages, claudeRunner: config?.ai?.localChat?.claudeRunner || runLocalClaude },
      fetchImpl,
    );
  } catch (err) {
    recordAiUsage(db, {
      workspaceId: workspace.id,
      provider,
      user,
      kind: 'chat',
      promptChars: chatPromptChars,
      completionChars: 0,
      durationMs: Date.now() - chatStarted,
      ok: false,
      error: err.message,
    });
    throw decorateQuotaError(err);
  }
  recordAiUsage(db, {
    workspaceId: workspace.id,
    provider,
    user,
    kind: 'chat',
    promptChars: chatPromptChars,
    completionChars: rawText.length,
    durationMs: Date.now() - chatStarted,
    ok: true,
  });
  const parsed = extractJsonObject(rawText);
  const replyText = String(parsed.reply || parsed.summary || 'Done!').trim();
  const thinkingText = String(parsed.thinking || '').trim();
  const aiChanges = Array.isArray(parsed.changes)
    ? parsed.changes.map((c) => String(c || '').trim()).filter(Boolean)
    : [];

  let updatedDeck = deck;
  let slidesUpdatedCount = 0;
  let finalChanges = [];

  const hasPatchUpdates = Array.isArray(parsed.slide_updates) && parsed.slide_updates.length > 0;
  const hasFullSlides = Array.isArray(parsed.slides) && parsed.slides.length > 0;

  if (hasPatchUpdates || hasFullSlides) {
    let nextSlides;
    if (hasPatchUpdates && !hasFullSlides) {
      nextSlides = deck.slides.map((s) => ({ ...s }));
      for (const patch of parsed.slide_updates) {
        const idx = Number(patch?.index);
        if (Number.isInteger(idx) && idx >= 0 && idx < nextSlides.length && patch.slide) {
          nextSlides[idx] = { ...patch.slide, id: nextSlides[idx].id };
        }
      }
    } else if (singleMode) {
      nextSlides = [...deck.slides];
      nextSlides[slideIndex] = { ...parsed.slides[0], id: deck.slides[slideIndex].id };
    } else {
      nextSlides = parsed.slides;
    }
    updatedDeck = updateDeck(db, workspace.id, deck.id, user, { slides: nextSlides });
    const diffChanges = computeSlideChanges(deck.slides, updatedDeck.slides);
    const meaningfulDiff = diffChanges.filter((c) => c.action !== 'moved');
    slidesUpdatedCount = meaningfulDiff.length || (diffChanges.length ? diffChanges.length : 1);
    finalChanges = diffChanges.length
      ? diffChanges.slice(0, 10)
      : aiChanges.map((detail) => ({ action: 'edited', slideIndex: null, title: '', detail }));

    logActivity(db, {
      workspaceId: workspace.id,
      userId: user?.id || null,
      kind: 'deck_ai_chat_edit',
      targetId: deck.id,
      summary: `AI chat (${provider.name}) updated "${deck.title}": ${replyText.slice(0, 120)}`,
    });
  } else if (aiChanges.length) {
    finalChanges = aiChanges.map((detail) => ({ action: 'note', slideIndex: null, title: '', detail }));
  }

  const userTs = nowIso();
  const assistantTs = new Date(Date.now() + 1).toISOString();
  const providerLabel = `${provider.name} · ${provider.model}`;

  db.prepare(
    'INSERT INTO deck_chats (id, deck_id, role, content, thinking, changes_json, slides_updated, provider_label, created_at) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)',
  ).run(randomUUID(), deck.id, 'user', userMessage, '', '[]', '', userTs);

  db.prepare(
    'INSERT INTO deck_chats (id, deck_id, role, content, thinking, changes_json, slides_updated, provider_label, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(
    randomUUID(),
    deck.id,
    'assistant',
    replyText,
    thinkingText,
    JSON.stringify(finalChanges),
    slidesUpdatedCount,
    providerLabel,
    assistantTs,
  );

  return {
    deck: updatedDeck,
    reply: replyText,
    thinking: thinkingText,
    changes: finalChanges,
    slides_updated: slidesUpdatedCount,
    provider: { id: provider.id, name: provider.name, model: provider.model },
    messages: listDeckChat(db, deck.id),
  };
}

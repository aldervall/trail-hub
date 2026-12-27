import { decryptSecret, encryptSecret, maskApiKey, runLocalClaude } from './ai.js';
import { abortLocalTarget, localTargets } from './local-llm.js';
import { saveLocalAiSwitch } from './local-ai-switches.js';

export const CLAUDE_GATEWAY_MODELS = [
  { id: 'sonnet', label: 'Claude Sonnet' },
  { id: 'haiku', label: 'Claude Haiku' },
  { id: 'opus', label: 'Claude Opus' },
];

export const CLAUDE_FUNCTIONS = ['memory', 'github', 'gateway', 'slides'];

const MODEL_IDS = new Set(CLAUDE_GATEWAY_MODELS.map((m) => m.id));

const bad = (message) => Object.assign(new Error(message), { status: 400 });

const readRow = (db) => db.prepare("SELECT * FROM local_ai_claude WHERE id = 'default'").get() || null;

const rowFunctions = (row) => ({
  memory: row ? Boolean(row.use_memory ?? 1) : true,
  github: row ? Boolean(row.use_github ?? 1) : true,
  gateway: row ? Boolean(row.use_gateway ?? 1) : true,
  slides: row ? Boolean(row.use_slides ?? 1) : true,
});

/**
 * Loads the saved Claude Code setup-token configuration from SQLite into
 * `config.ai.localChat` IN PLACE. Never replace `config.ai.localChat` itself:
 * `src/local-llm.js` keys its switchState WeakMap by that object reference.
 */
export function loadClaudeGateway(db, config) {
  if (!config?.ai?.localChat) return null;
  const chat = config.ai.localChat;
  const row = readRow(db);
  if (row) {
    const savedToken = row.token_enc ? decryptSecret(row.token_enc, config.sessionSecret) : '';
    chat.claudeSavedToken = savedToken;
    const effectiveToken = savedToken || chat.claudeEnvToken || '';
    const functions = rowFunctions(row);
    const anyPoolFn = functions.memory || functions.github || functions.gateway;
    if (Boolean(row.enabled) && anyPoolFn && effectiveToken) {
      chat.claude = {
        kind: 'claude-code',
        baseUrl: 'claude-code (local)',
        model: row.model || 'sonnet',
        token: effectiveToken,
        functions,
      };
    } else {
      chat.claude = null;
    }
    if (Boolean(row.enabled) && functions.slides && effectiveToken) {
      chat.claudeSlides = {
        model: row.model || 'sonnet',
        token: effectiveToken,
        tokenHint: row.token_hint || maskApiKey(effectiveToken),
        updatedAt: row.updated_at || null,
      };
    } else {
      chat.claudeSlides = null;
    }
    return chat.claude;
  }

  chat.claudeSavedToken = '';
  if (chat.claudeEnvToken && chat.claudeEnvEnabled) {
    chat.claude = {
      kind: 'claude-code',
      baseUrl: 'claude-code (local)',
      model: chat.claudeEnvModel || 'sonnet',
      token: chat.claudeEnvToken,
      functions: { memory: true, github: true, gateway: true, slides: true },
    };
    chat.claudeSlides = {
      model: chat.claudeEnvModel || 'sonnet',
      token: chat.claudeEnvToken,
      tokenHint: maskApiKey(chat.claudeEnvToken),
      updatedAt: null,
    };
  } else {
    chat.claude = null;
    chat.claudeSlides = null;
  }
  return chat.claude;
}

/** Public status of the hub-wide Claude Code setup-token gateway (never exposes raw tokens). */
export function getClaudeGatewayStatus(db, config, user = null) {
  const chat = config?.ai?.localChat || {};
  const row = readRow(db);
  const envToken = String(chat.claudeEnvToken || '').trim();
  const hasAppToken = Boolean(row?.token_enc);
  const hasEnvToken = Boolean(envToken);
  const configured = hasAppToken || hasEnvToken;
  const model = row?.model || chat.claude?.model || chat.claudeEnvModel || 'sonnet';
  const functions = row
    ? rowFunctions(row)
    : chat.claude?.functions
      ? { ...chat.claude.functions }
      : { memory: true, github: true, gateway: true, slides: true };
  return {
    configured,
    enabled: Boolean(chat.claude?.token || chat.claudeSlides?.token),
    model,
    models: CLAUDE_GATEWAY_MODELS,
    functions,
    token_hint: hasAppToken ? row.token_hint || '' : hasEnvToken ? maskApiKey(envToken) : '',
    source: hasAppToken ? 'app' : hasEnvToken ? 'env' : 'none',
    has_app_token: hasAppToken,
    has_env_token: hasEnvToken,
    updated_at: row?.updated_at || null,
    targets: localTargets(config),
    can_manage: user?.role === 'admin',
  };
}

/** Saves (or updates) the encrypted Claude Code setup-token config and activates it immediately. */
export function saveClaudeGateway(db, config, { token, model, enabled, functions } = {}, user = null) {
  const row = readRow(db);
  const chat = config?.ai?.localChat || {};

  let nextModel = row?.model || chat.claudeEnvModel || 'sonnet';
  if (model !== undefined) {
    const cleanModel = String(model || '').trim().toLowerCase();
    if (!MODEL_IDS.has(cleanModel)) {
      throw bad(`Choose one of: ${[...MODEL_IDS].join(', ')}`);
    }
    nextModel = cleanModel;
  }

  let nextFunctions = rowFunctions(row);
  if (functions !== undefined) {
    if (!functions || typeof functions !== 'object' || Array.isArray(functions)) {
      throw bad('"functions" must be an object with boolean values for memory, github, gateway, and slides');
    }
    for (const key of CLAUDE_FUNCTIONS) {
      if (functions[key] !== undefined) {
        if (typeof functions[key] !== 'boolean') {
          throw bad(`"functions.${key}" must be true or false`);
        }
        nextFunctions[key] = functions[key];
      }
    }
  }
  const anyPoolFn = nextFunctions.memory || nextFunctions.github || nextFunctions.gateway;
  const anyFn = anyPoolFn || nextFunctions.slides;

  let tokenEnc = row?.token_enc || '';
  let tokenHint = row?.token_hint || '';
  let newToken = '';
  if (token !== undefined && String(token).trim() !== '') {
    newToken = String(token).trim();
    if (/\s/.test(newToken)) {
      throw bad('Setup token must not contain spaces or newlines');
    }
    tokenEnc = encryptSecret(newToken, config.sessionSecret);
    tokenHint = maskApiKey(newToken);
  }

  let nextEnabled;
  if (enabled !== undefined) {
    if (typeof enabled !== 'boolean') throw bad('"enabled" must be true or false');
    nextEnabled = enabled;
  } else if (functions !== undefined) {
    nextEnabled = anyFn;
  } else if (newToken) {
    nextEnabled = true;
  } else if (row) {
    nextEnabled = Boolean(row.enabled);
  } else {
    nextEnabled = true;
  }

  const effectiveToken = newToken || (row?.token_enc ? decryptSecret(row.token_enc, config.sessionSecret) : '') || chat.claudeEnvToken || '';
  if (nextEnabled && anyFn && !effectiveToken) {
    throw bad('Paste a token from `claude setup-token` first');
  }

  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO local_ai_claude (id, enabled, model, token_enc, token_hint, use_memory, use_github, use_gateway, use_slides, updated_by, updated_at)
     VALUES ('default', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       enabled = excluded.enabled,
       model = excluded.model,
       token_enc = excluded.token_enc,
       token_hint = excluded.token_hint,
       use_memory = excluded.use_memory,
       use_github = excluded.use_github,
       use_gateway = excluded.use_gateway,
       use_slides = excluded.use_slides,
       updated_by = excluded.updated_by,
       updated_at = excluded.updated_at`,
  ).run(
    nextEnabled ? 1 : 0,
    nextModel,
    tokenEnc,
    tokenHint,
    nextFunctions.memory ? 1 : 0,
    nextFunctions.github ? 1 : 0,
    nextFunctions.gateway ? 1 : 0,
    nextFunctions.slides ? 1 : 0,
    user?.id || null,
    now,
  );

  if (!nextEnabled || !anyPoolFn) {
    abortLocalTarget(config, 'claude-code');
  }

  loadClaudeGateway(db, config);

  if (nextEnabled && anyPoolFn && config?.ai?.localChat?.claude?.token) {
    saveLocalAiSwitch(db, config, 'claude-code', true, user);
  }

  return getClaudeGatewayStatus(db, config, user);
}

/** Removes the saved Claude Code setup-token config from the database and pool. */
export function clearClaudeGateway(db, config, user = null) {
  abortLocalTarget(config, 'claude-code');
  db.prepare("DELETE FROM local_ai_claude WHERE id = 'default'").run();
  db.prepare("DELETE FROM local_ai_switches WHERE target_id = 'claude-code'").run();
  loadClaudeGateway(db, config);
  return getClaudeGatewayStatus(db, config, user);
}

/** Runs a quick `claude -p` check using either the provided token or the saved/env token. */
export async function testClaudeGateway(db, config, { token, model } = {}) {
  const chat = config?.ai?.localChat || {};
  const provided = token !== undefined ? String(token).trim() : '';
  if (provided && /\s/.test(provided)) {
    throw bad('Setup token must not contain spaces or newlines');
  }
  const chosenToken = provided || chat.claude?.token || chat.claudeSavedToken || chat.claudeEnvToken || '';
  if (!chosenToken) {
    throw bad('No Claude Code setup token to test. Paste a token from `claude setup-token` first.');
  }

  const row = readRow(db);
  const chosenModel = model !== undefined && String(model).trim() !== ''
    ? String(model).trim().toLowerCase()
    : row?.model || chat.claude?.model || chat.claudeEnvModel || 'sonnet';
  if (!MODEL_IDS.has(chosenModel)) {
    throw bad(`Choose one of: ${[...MODEL_IDS].join(', ')}`);
  }

  const runner = chat.claudeRunner || runLocalClaude;
  const started = Date.now();
  try {
    const res = await runner({
      systemPrompt: 'Reply with OK only.',
      prompt: 'Reply with OK',
      model: chosenModel,
      token: chosenToken,
      timeoutMs: 30_000,
      json: true,
    });
    return {
      ok: true,
      model: chosenModel,
      reply: String(res?.result || 'OK').trim().slice(0, 120),
      ms: Date.now() - started,
    };
  } catch (err) {
    const msg = String(err?.message || 'Claude Code test failed').split(chosenToken).join('[redacted]');
    const safeErr = new Error(msg);
    safeErr.name = err?.name || 'Error';
    throw safeErr;
  }
}

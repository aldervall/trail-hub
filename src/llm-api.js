import { randomUUID } from 'node:crypto';
import { authenticateRequest } from './auth.js';
import { recordAiUsage, runLocalClaude } from './ai.js';
import { callLocalChat } from './local-llm.js';
import { readJsonBody, sendJson } from './http-utils.js';

/**
 * Shared LLM endpoint: an OpenAI-compatible `/api/llm/v1` for every signed-in
 * trail CLI to run `trail build --deep` without its own key:
 *
 *   GRAFT_PROVIDER=openai GRAFT_BASE_URL=https://<hub>/api/llm/v1
 *   GRAFT_API_KEY=<trl_ workspace token> GRAFT_MODEL=local
 *
 * HUB_LLM_BACKEND=local (default) uses the local chat pool (gateway and any
 * self-hosted servers, see local-llm.js);
 * `claude` uses the bundled Claude Code CLI login. Auth is a hub Bearer token
 * (`trail login` or an MCP token). Only models in HUB_LLM_MODELS run; any other
 * id is served by the first. At most HUB_LLM_CONCURRENCY calls run at once.
 * A forced tool call or a json_schema response_format asks for structured JSON.
 */

const MAX_BODY = 16 * 1024 * 1024;

export function llmSettings(env = process.env) {
  const backend = String(env.HUB_LLM_BACKEND || 'local').toLowerCase() === 'claude' ? 'claude' : 'local';
  // For `local` the id is only a label: the pool picks the real model.
  const defaults = backend === 'local' ? ['local'] : ['haiku'];
  const models = String(env.HUB_LLM_MODELS || defaults.join(','))
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return {
    enabled: env.HUB_LLM_ENABLED !== '0',
    backend,
    models: models.length ? models : defaults,
    concurrency: Math.max(1, Number.parseInt(env.HUB_LLM_CONCURRENCY || '4', 10) || 4),
    timeoutMs: Number.parseInt(env.AI_TIMEOUT_MS || '240000', 10) || 240000,
  };
}

/** A tiny FIFO semaphore so a deep build can't fork a claude per file at once. */
export function createLimiter(max) {
  let active = 0;
  const queue = [];
  const next = () => {
    if (active >= max || !queue.length) return;
    active += 1;
    const { fn, resolve, reject } = queue.shift();
    Promise.resolve()
      .then(fn)
      .then(resolve, reject)
      .finally(() => {
        active -= 1;
        next();
      });
  };
  return (fn) =>
    new Promise((resolve, reject) => {
      queue.push({ fn, resolve, reject });
      next();
    });
}

function partText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((p) => (typeof p === 'string' ? p : p?.text || '')).join('');
  if (content == null) return '';
  return JSON.stringify(content);
}

/** OpenAI messages → system prompt + one flattened prompt for `claude -p`. */
export function toClaudePrompt(messages = []) {
  const system = [];
  const turns = [];
  for (const m of messages) {
    const text = partText(m?.content);
    if (m?.role === 'system' || m?.role === 'developer') {
      system.push(text);
    } else if (m?.role === 'assistant') {
      const calls = (m.tool_calls || [])
        .map((c) => `[TOOL CALL ${c.function?.name}] ${c.function?.arguments || ''}`)
        .join('\n');
      turns.push(`[PREVIOUS ASSISTANT REPLY]\n${[text, calls].filter(Boolean).join('\n')}`);
    } else if (m?.role === 'tool') {
      turns.push(`[TOOL RESULT]\n${text}`);
    } else {
      turns.push({ user: text });
    }
  }
  const onlyUser = turns.length === 1 && typeof turns[0] === 'object';
  const prompt = onlyUser
    ? turns[0].user
    : turns.map((t) => (typeof t === 'object' ? `[USER]\n${t.user}` : t)).join('\n\n');
  return { systemPrompt: system.join('\n\n'), prompt };
}

/** Which structured answer the request wants: a forced tool, a JSON schema, or none. */
export function structuredTarget(body) {
  const tools = Array.isArray(body.tools) ? body.tools.filter((t) => t?.function?.name) : [];
  const choice = body.tool_choice;
  if (tools.length && choice !== 'none') {
    let tool = null;
    if (choice && typeof choice === 'object') {
      tool = tools.find((t) => t.function.name === choice.function?.name) || null;
    } else if (choice === 'required' || tools.length === 1) {
      tool = tools[0];
    }
    if (tool) {
      return {
        kind: 'tool',
        name: tool.function.name,
        schema: tool.function.parameters || { type: 'object' },
      };
    }
  }
  const rf = body.response_format;
  if (rf?.type === 'json_schema' && rf.json_schema?.schema) {
    return { kind: 'json_schema', schema: rf.json_schema.schema };
  }
  return null;
}

export function createLlmHandler(
  db,
  config,
  { runner = null, settings = llmSettings(), fetchImpl = fetch } = {},
) {
  const limit = createLimiter(settings.concurrency);
  const localRunner = (opts) => callLocalChat({ ...opts, purpose: 'gateway', config, fetchImpl });
  const claudeRunner = (opts) => {
    const runnerFn = config?.ai?.localChat?.claudeRunner || runLocalClaude;
    const token =
      opts.token ||
      config?.ai?.localChat?.claude?.token ||
      config?.ai?.localChat?.claudeSavedToken ||
      config?.ai?.localChat?.claudeEnvToken ||
      '';
    return runnerFn({ ...opts, token });
  };
  const activeRunner = runner || (settings.backend === 'local' ? localRunner : claudeRunner);

  return async function handleLlm(req, res, url) {
    const path = url.pathname.replace(/\/+$/, '');
    if (!settings.enabled) return sendJson(res, 404, { error: { message: 'The shared LLM endpoint is turned off' } });

    const auth = (req.headers.authorization || '').toLowerCase().startsWith('bearer ')
      ? authenticateRequest(db, req, config)
      : null;
    if (!auth) {
      return sendJson(res, 401, {
        error: { message: 'A Trail Hub token is required (Authorization: Bearer trl_…) · run trail login', type: 'invalid_request_error' },
      });
    }

    if (path === '/api/llm/v1/models' && req.method === 'GET') {
      return sendJson(res, 200, {
        object: 'list',
        data: settings.models.map((id) => ({ id, object: 'model', owned_by: 'trail-hub' })),
      });
    }

    if (path !== '/api/llm/v1/chat/completions' || req.method !== 'POST') {
      return sendJson(res, 404, { error: { message: 'Not found' } });
    }

    let body;
    try {
      body = await readJsonBody(req, MAX_BODY);
    } catch (err) {
      return sendJson(res, err.status || 400, { error: { message: err.message || 'Invalid JSON' } });
    }
    if (!Array.isArray(body.messages) || !body.messages.length) {
      return sendJson(res, 400, { error: { message: 'messages array is required' } });
    }
    if (body.stream) {
      return sendJson(res, 400, { error: { message: 'stream is not supported here; send stream: false' } });
    }

    const asked = String(body.model || '').replace(/^claude:/i, '').trim();
    const model = settings.models.includes(asked) ? asked : settings.models[0];
    const { systemPrompt, prompt } = toClaudePrompt(body.messages);
    const target = structuredTarget(body);
    const started = Date.now();
    const usageRow = { id: null, name: `Shared LLM (${settings.backend})`, model };

    try {
      const result = await limit(() =>
        activeRunner({
          systemPrompt,
          prompt,
          model,
          timeoutMs: settings.timeoutMs,
          json: true,
          jsonSchema: target?.schema || null,
        }),
      );
      const usage = result?.usage || {};
      const promptTokens =
        Number(usage.input_tokens || 0) +
        Number(usage.cache_read_input_tokens || 0) +
        Number(usage.cache_creation_input_tokens || 0);
      const completionTokens = Number(usage.output_tokens || 0);

      let message;
      let finish = 'stop';
      if (target?.kind === 'tool') {
        const args = result.structured_output ?? null;
        if (args === null) throw new Error('Model returned no structured output for the tool call');
        message = {
          role: 'assistant',
          content: null,
          tool_calls: [
            {
              id: `call_${randomUUID().replace(/-/g, '').slice(0, 24)}`,
              type: 'function',
              function: { name: target.name, arguments: JSON.stringify(args) },
            },
          ],
        };
        finish = 'tool_calls';
      } else if (target?.kind === 'json_schema') {
        const out = result.structured_output ?? null;
        message = { role: 'assistant', content: out === null ? String(result.result || '') : JSON.stringify(out) };
      } else {
        message = { role: 'assistant', content: String(result?.result || '') };
      }

      try {
        recordAiUsage(db, {
          workspaceId: auth.defaultWorkspaceId,
          provider: usageRow,
          user: auth.user,
          kind: 'llm_api',
          promptChars: prompt.length + systemPrompt.length,
          completionChars: JSON.stringify(message).length,
          durationMs: Date.now() - started,
          ok: true,
        });
      } catch {
        /* usage logging must not fail a finished answer */
      }

      return sendJson(res, 200, {
        id: `chatcmpl-${randomUUID()}`,
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model,
        choices: [{ index: 0, message, finish_reason: finish }],
        usage: {
          prompt_tokens: promptTokens,
          completion_tokens: completionTokens,
          total_tokens: promptTokens + completionTokens,
        },
      });
    } catch (err) {
      const msg = err?.name === 'AbortError' ? 'Model took too long to answer' : String(err?.message || 'Model call failed');
      try {
        recordAiUsage(db, {
          workspaceId: auth.defaultWorkspaceId,
          provider: usageRow,
          user: auth.user,
          kind: 'llm_api',
          promptChars: prompt.length + systemPrompt.length,
          completionChars: 0,
          durationMs: Date.now() - started,
          ok: false,
          error: msg,
        });
      } catch {
        /* usage logging must not hide the real error */
      }
      const status = err?.name === 'LocalAiOffError' ? 503 : /limit|quota|rate|overloaded|\b429\b/i.test(msg) ? 429 : 502;
      return sendJson(res, status, { error: { message: msg, type: 'upstream_error' } });
    }
  };
}

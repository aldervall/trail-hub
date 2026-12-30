/**
 * Local OpenAI-compatible chat pool. Calls rotate over the primary, its peers
 * and the optional gateway, and fail over inside the pool. Only a target with
 * its own apiKey (the gateway) gets an Authorization header.
 */

import { traceCall } from './llm-trace.js';
import { runLocalClaude } from './ai.js';

const DEFAULT_CHAT = { primary: null, peers: [], gateway: null, claude: null, timeoutMs: 120_000 };

const TOOL_STEP_SCHEMA = {
  type: 'object',
  properties: {
    tool_calls: {
      type: 'array',
      description:
        'Host-executed tool calls to run now. Non-empty whenever you need data from a host tool before answering; empty array [] only when returning final_answer.',
      items: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Exact host tool name from the list in the system prompt' },
          arguments: { type: 'object', description: 'JSON arguments object for the host tool' },
        },
        required: ['name', 'arguments'],
      },
    },
    final_answer: {
      type: 'string',
      description: 'Your complete final JSON answer as a string. Omit or leave empty whenever tool_calls is non-empty.',
    },
  },
  required: ['tool_calls'],
};

/** OpenAI-style messages → system prompt + one flattened prompt for `claude -p`. */
export function flattenMessagesForClaude(messages = []) {
  const system = [];
  const turns = [];
  for (const m of messages) {
    const text = messageText(m?.content);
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

/**
 * Small models sometimes cut a JSON answer off mid-list or close a bracket with
 * the wrong character. Keep everything up to the last complete value, fix the
 * closers, and close what is still open, so finished findings are not thrown
 * away with the broken tail. Returns null when nothing complete can be kept.
 */
export function repairJson(text) {
  const stack = [];
  let out = '';
  let inString = false;
  let escaped = false;
  let safe = null; // { length, open } at the last point a value was complete
  for (const ch of text) {
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    if (ch === '{' || ch === '[') stack.push(ch === '{' ? '}' : ']');
    if (ch === '}' || ch === ']') {
      if (!stack.length) break;
      out += stack.pop(); // a mismatched closer becomes the one that was expected
      safe = { length: out.length, open: [...stack] };
      if (!stack.length) return out;
      continue;
    }
    out += ch;
  }
  if (!safe) return null;
  const kept = out.slice(0, safe.length);
  return kept + safe.open.reverse().join('');
}

export function parseJsonObject(text) {
  const raw = String(text || '').trim();
  // Only a fence that opens the object is a wrapper: the answer's own text may hold code blocks.
  const fence = raw.startsWith('{') ? null : /```(?:json)?\s*(?=\{\s*["}])/i.exec(raw);
  const candidate = fence ? raw.slice(fence.index + fence[0].length) : raw;
  const start = candidate.search(/\{\s*["}]/);
  const end = candidate.lastIndexOf('}');
  if (start < 0) throw new Error('Local model did not return a JSON object');
  try {
    return JSON.parse(candidate.slice(start, end + 1));
  } catch (err) {
    // Cut off, or followed by more text: keep the object that starts at the first brace.
    const repaired = repairJson(candidate.slice(start));
    if (repaired) {
      try {
        return JSON.parse(repaired);
      } catch {
        /* fall through to the original error */
      }
    }
    if (end <= start) throw new Error('Local model did not return a JSON object');
    throw err;
  }
}

/**
 * Read an OpenAI-compatible reply into the non-streamed shape, whether the
 * server streamed it (text/event-stream) or not. While it streams, onDelta gets
 * the thinking and answer text so far. Tool calls arrive in pieces and are
 * joined by index.
 */
export async function readChatReply(r, onDelta = () => {}, onActivity = () => {}, signal = null) {
  const type = String(r.headers?.get?.('content-type') || '');
  if (!type.includes('text/event-stream') || !r.body) return r.json().catch(() => ({}));
  const message = { role: 'assistant', content: '', reasoning_content: '' };
  const calls = [];
  let finish = null;
  let usage = null;
  let error = null;
  const handle = (raw) => {
    const line = raw.trim();
    if (!line.startsWith('data:')) return; // `: keep-alive` comments and blank lines
    const body = line.slice(5).trim();
    if (!body || body === '[DONE]') return;
    let d;
    try {
      d = JSON.parse(body);
    } catch {
      return;
    }
    if (d.error) {
      error = d.error;
      return;
    }
    if (d.usage) usage = d.usage;
    const choice = d.choices?.[0];
    if (!choice) return;
    if (choice.finish_reason) finish = choice.finish_reason;
    const delta = choice.delta || {};
    const think = delta.reasoning_content ?? delta.reasoning;
    if (typeof think === 'string') message.reasoning_content += think;
    if (typeof delta.content === 'string') message.content += delta.content;
    const hasToolDelta = Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0;
    for (const part of hasToolDelta ? delta.tool_calls : []) {
      const i = Number.isInteger(part.index) ? part.index : calls.length;
      calls[i] ||= { id: '', type: 'function', function: { name: '', arguments: '' } };
      if (part.id) calls[i].id = part.id;
      if (part.type) calls[i].type = part.type;
      if (part.function?.name) calls[i].function.name += part.function.name;
      if (part.function?.arguments) calls[i].function.arguments += part.function.arguments;
    }
    if (think || delta.content || hasToolDelta) onActivity();
    if (think || delta.content) onDelta({ thinking: message.reasoning_content, text: message.content });
  };
  const decoder = new TextDecoder();
  let buffer = '';
  const reader = typeof r.body.getReader === 'function' ? r.body.getReader() : null;
  const abortError = () => Object.assign(new Error('Aborted'), { name: 'AbortError' });
  const onAbort = reader ? () => reader.cancel(abortError()).catch(() => {}) : null;
  if (signal && onAbort) {
    if (signal.aborted) {
      await reader.cancel(abortError()).catch(() => {});
      throw signal.reason || abortError();
    }
    signal.addEventListener('abort', onAbort, { once: true });
  }
  try {
    if (reader) {
      while (true) {
        const { done, value } = await reader.read();
        if (signal?.aborted) throw signal.reason || abortError();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let at;
        while ((at = buffer.indexOf('\n')) >= 0) {
          handle(buffer.slice(0, at));
          buffer = buffer.slice(at + 1);
        }
      }
    } else {
      for await (const chunk of r.body) {
        if (signal?.aborted) throw signal.reason || abortError();
        buffer += decoder.decode(chunk, { stream: true });
        let at;
        while ((at = buffer.indexOf('\n')) >= 0) {
          handle(buffer.slice(0, at));
          buffer = buffer.slice(at + 1);
        }
      }
    }
  } finally {
    if (signal && onAbort) signal.removeEventListener('abort', onAbort);
    reader?.releaseLock?.();
  }
  buffer += decoder.decode();
  if (buffer) handle(buffer);
  if (error) return { error };
  if (calls.length) message.tool_calls = calls.filter(Boolean);
  return { choices: [{ message, finish_reason: finish }], usage: usage || {} };
}

function messageText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((part) => (typeof part === 'string' ? part : part?.text || '')).join('');
  }
  return String(content || '');
}

let turn = 0;

const chatConfig = (config) => config?.ai?.localChat || DEFAULT_CHAT;
const isTarget = (t) => Boolean(t?.model && (t?.baseUrl || t?.kind === 'claude-code'));

/** The primary, its peers, the optional gateway, and optional Claude Code CLI: `primary`, `peer-1`, …, `gateway`, `claude-code`. */
function poolOf(config) {
  const cfg = chatConfig(config);
  const peers = Array.isArray(cfg.peers) ? cfg.peers : [];
  return [
    { ...cfg.primary, id: 'primary', role: 'primary' },
    ...peers.map((p, i) => ({ ...p, id: `peer-${i + 1}`, role: 'peer' })),
    { ...cfg.gateway, id: 'gateway', role: 'gateway' },
    ...(cfg.claude?.token
      ? [{ ...cfg.claude, id: 'claude-code', role: 'claude-code', kind: 'claude-code', baseUrl: cfg.claude.baseUrl || 'claude-code (local)' }]
      : []),
  ].filter(isTarget);
}

/**
 * Order in which one call tries the endpoints. The primary and its peers are
 * equivalent servers: each call starts at the next one in turn (round-robin),
 * so concurrent calls spread across them, and the rest of the pool is still
 * tried in order if that server fails.
 */
export function orderedTargets(config, n = 0) {
  const pool = poolOf(config);
  const start = pool.length ? ((n % pool.length) + pool.length) % pool.length : 0;
  return [...pool.slice(start), ...pool.slice(0, start)];
}

// Kill switches, kept per config object so two hubs in one process (tests) stay apart.
const switchState = new WeakMap();
function switchesFor(config) {
  const key = chatConfig(config);
  let state = switchState.get(key);
  if (!state) {
    state = { off: new Set(), inflight: new Map(), silent: new Map() };
    switchState.set(key, state);
  }
  return state;
}

/** Thrown when every local model has been switched off by an admin. */
export class LocalAiOffError extends Error {
  constructor() {
    super('Local AI is switched off');
    this.name = 'LocalAiOffError';
    this.status = 503;
  }
}

/** Every configured model with whether it may run: [{ id, role, baseUrl, model, enabled, functions? }]. */
export function localTargets(config) {
  const { off } = switchesFor(config);
  return poolOf(config).map((t) => ({
    id: t.id,
    role: t.role,
    baseUrl: t.baseUrl,
    model: t.model,
    enabled: !off.has(t.id),
    ...(t.functions ? { functions: { ...t.functions } } : {}),
  }));
}

/** True when at least one chat target is configured in the pool. */
export function hasAnyTarget(config) {
  return poolOf(config).length > 0;
}

/** True when at least one enabled chat target can serve the given purpose ('memory' | 'github' | 'gateway'). */
export function hasTargetFor(config, purpose) {
  return targetsFor(config, purpose).length > 0;
}

/** True when models are configured but every one of them is switched off. */
export function allTargetsOff(config) {
  const targets = localTargets(config);
  return targets.length > 0 && targets.every((t) => !t.enabled);
}

/** Aborts any in-flight requests currently running on one pool target. */
export function abortLocalTarget(config, id) {
  const state = switchesFor(config);
  for (const controller of state.inflight.get(id) || []) controller.abort(new Error('switched off by an admin'));
}

/**
 * Switch one model (`primary`, `peer-1`, …, `gateway`, `claude-code`) or `all` on or off.
 * Switching off also aborts the requests that model is answering right now. Returns the new states.
 */
export function setTargetEnabled(config, id, enabled) {
  const state = switchesFor(config);
  const ids = id === 'all' ? poolOf(config).map((t) => t.id) : [id];
  const known = new Set(poolOf(config).map((t) => t.id));
  for (const one of ids) {
    if (!known.has(one)) throw Object.assign(new Error(`Unknown local model "${one}"`), { status: 400 });
  }
  for (const one of ids) {
    if (enabled) {
      state.off.delete(one);
    } else {
      state.off.add(one);
      abortLocalTarget(config, one);
    }
  }
  return localTargets(config);
}

const SILENT_MS = 5 * 60_000; // how long a server that did not answer goes last
const serverKey = (t) => `${t.baseUrl}|${t.model}`;
const isConnectionError = (err) => /^(E[A-Z]|UND_ERR)/.test(String(err?.cause?.code || err?.code || '')) || (err instanceof TypeError && /fetch failed|terminated/.test(err.message));

/** Servers that just timed out go last, so each call does not wait for them again. They stay in the pool. */
function answeringFirst(config, targets) {
  const { silent } = switchesFor(config);
  const quiet = (t) => silent.get(serverKey(t)) > Date.now();
  return [...targets.filter((t) => !quiet(t)), ...targets.filter(quiet)];
}

/** Enabled targets for a purpose, in the order turn `n` tries them. Only reads the turn; callLocalChat advances it. */
function targetsFor(config, purpose = null, n = turn) {
  const { off } = switchesFor(config);
  const pool = poolOf(config);
  if (purpose === 'memory' || purpose === 'github' || purpose === 'gateway') {
    const claude = pool.find((t) => t.id === 'claude-code');
    if (claude && claude.functions?.[purpose] !== false) {
      return off.has('claude-code') ? [] : [claude];
    }
    return answeringFirst(config, orderedTargets(config, n).filter((t) => t.id !== 'claude-code' && !off.has(t.id)));
  }
  return answeringFirst(config, orderedTargets(config, n).filter((t) => !off.has(t.id)));
}

/**
 * Returns the same shape as runLocalClaude so the shared /api/llm/v1 handler
 * and the curation worker can use one runner contract.
 */
export async function callLocalChat({
  systemPrompt = '',
  prompt = '',
  timeoutMs,
  maxTimeoutMs,
  jsonSchema = null,
  temperature = 0.2,
  messages: conversation = null,
  tools = null,
  purpose = null,
  config,
  fetchImpl = fetch,
  claudeRunner = null,
} = {}) {
  const next = (turn + 1) % Number.MAX_SAFE_INTEGER;
  const targets = targetsFor(config, purpose, next);
  if (targets.length > 1) turn = next; // a call with one possible server does not use up a turn
  if (!targets.length) {
    if (allTargetsOff(config)) throw new LocalAiOffError();
    if (purpose) throw new Error(`No AI endpoint is configured for ${purpose}`);
    throw new Error('No local chat endpoint is configured');
  }
  const limit = Number.parseInt(timeoutMs || config?.ai?.localChat?.timeoutMs || DEFAULT_CHAT.timeoutMs, 10);
  const maxLimit =
    Number.parseInt(maxTimeoutMs || config?.ai?.localChat?.maxTimeoutMs || 0, 10) ||
    Math.max(limit * 6, 15 * 60_000);
  const failed = [];
  let unusable = false; // a model answered, but with nothing to use
  const activeClaudeRunner = claudeRunner || config?.ai?.localChat?.claudeRunner || runLocalClaude;

  const switches = switchesFor(config);
  for (const target of targets) {
    if (switches.off.has(target.id)) continue; // switched off while an earlier model was failing
    const controller = new AbortController();
    let timedOut = '';
    let idleTimer = null;
    const bumpIdle = () => {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        timedOut = 'idle';
        controller.abort();
      }, limit);
    };
    bumpIdle();
    const maxTimer = setTimeout(() => {
      timedOut = 'max';
      controller.abort();
    }, maxLimit);
    if (!switches.inflight.has(target.id)) switches.inflight.set(target.id, new Set());
    switches.inflight.get(target.id).add(controller);
    let trace = null;
    let seenText = '';
    let seenThinking = '';
    try {
      if (target.kind === 'claude-code') {
        const { systemPrompt: claudeSystem, prompt: claudePrompt } =
          Array.isArray(conversation) && conversation.length
            ? flattenMessagesForClaude(conversation)
            : { systemPrompt, prompt };
        trace = traceCall({
          kind: 'chat',
          model: target.model,
          endpoint: 'claude-code://claude-code',
          effort: '',
          prompt: claudePrompt,
          attempt: failed.length + 1,
          fallback: failed.length > 0,
        });
        const usageOf = (raw) => {
          const u = raw?.usage || {};
          return {
            input_tokens:
              Number(u.input_tokens || 0) +
              Number(u.cache_read_input_tokens || 0) +
              Number(u.cache_creation_input_tokens || 0),
            output_tokens: Number(u.output_tokens || 0),
          };
        };

        if (tools?.length) {
          const toolSpecs = tools.map((t) => ({
            name: t.function?.name,
            description: t.function?.description,
            parameters: t.function?.parameters,
          }));
          const augmentedSystem = [
            claudeSystem,
            'HOST TOOL BRIDGE (IMPORTANT): Native CLI tools are intentionally disabled here. Instead, the Trail Hub host executes the tools listed below whenever you output them in StructuredOutput under tool_calls. Do NOT say a tool is unavailable — request it in tool_calls and the host will execute it and return the [TOOL RESULT] on the next turn.',
            `Host tools:\n${JSON.stringify(toolSpecs)}`,
            'To call host tools now: respond with {"tool_calls":[{"name":"<tool_name>","arguments":{...}}]} and omit final_answer.',
            'Only after you have the information you need: respond with {"tool_calls":[],"final_answer":"<complete final JSON answer string>"}.',
          ]
            .filter(Boolean)
            .join('\n\n');
          const raw = await activeClaudeRunner({
            systemPrompt: augmentedSystem,
            prompt: claudePrompt,
            model: target.model,
            token: target.token,
            timeoutMs: limit,
            json: true,
            jsonSchema: TOOL_STEP_SCHEMA,
            signal: controller.signal,
          });
          const usage = usageOf(raw);
          const out = raw?.structured_output || null;
          if (Array.isArray(out?.tool_calls) && out.tool_calls.length) {
            const now = Date.now();
            const toolCalls = out.tool_calls.map((c, idx) => ({
              id: `call_claude_${idx}_${now}`,
              type: 'function',
              function: {
                name: String(c?.name || ''),
                arguments: typeof c?.arguments === 'string' ? c.arguments : JSON.stringify(c?.arguments || {}),
              },
            }));
            trace.end({
              promptTokens: usage.input_tokens,
              outputTokens: usage.output_tokens,
              finish: 'tool_calls',
              response: `calls ${toolCalls.map((c) => c.function?.name).filter(Boolean).join(', ')}`,
            });
            return {
              result: '',
              tool_calls: toolCalls,
              structured_output: null,
              usage,
              provider: { name: 'claude-code', baseUrl: target.baseUrl, model: target.model },
            };
          }
          const finalText =
            typeof out?.final_answer === 'string'
              ? out.final_answer
              : out?.final_answer != null
                ? JSON.stringify(out.final_answer)
                : String(raw?.result || '');
          seenText = finalText;
          if (!finalText) throw new Error('Empty response from Claude Code CLI');
          trace.end({
            promptTokens: usage.input_tokens,
            outputTokens: usage.output_tokens,
            finish: 'stop',
            response: finalText,
          });
          return {
            result: finalText,
            structured_output: null,
            usage,
            provider: { name: 'claude-code', baseUrl: target.baseUrl, model: target.model },
          };
        }

        const raw = await activeClaudeRunner({
          systemPrompt: claudeSystem,
          prompt: claudePrompt,
          model: target.model,
          token: target.token,
          timeoutMs: limit,
          json: true,
          jsonSchema: jsonSchema || null,
          signal: controller.signal,
        });
        const usage = usageOf(raw);
        let structured_output = null;
        let result;
        if (jsonSchema) {
          structured_output = raw?.structured_output ?? parseJsonObject(String(raw?.result || ''));
          result = typeof raw?.result === 'string' && raw.result.trim() ? raw.result : JSON.stringify(structured_output);
        } else {
          result = String(raw?.result || '');
          if (!result) throw new Error('Empty response from Claude Code CLI');
        }
        seenText = result;
        trace.end({
          promptTokens: usage.input_tokens,
          outputTokens: usage.output_tokens,
          finish: 'stop',
          response: result,
        });
        return {
          result,
          structured_output,
          usage,
          provider: { name: 'claude-code', baseUrl: target.baseUrl, model: target.model },
        };
      }

      const endpoint = target.baseUrl.endsWith('/chat/completions')
        ? target.baseUrl
        : `${target.baseUrl}/chat/completions`;
      const userPrompt = jsonSchema
        ? `${prompt}\n\nRespond with JSON only, matching this schema:\n${JSON.stringify(jsonSchema)}`
        : prompt;
      // A tool-using agent passes its whole conversation (with tool results);
      // everyone else sends one system + user turn.
      const messages = Array.isArray(conversation) && conversation.length
        ? conversation
        : [
            ...(systemPrompt ? [{ role: 'system', content: systemPrompt }] : []),
            { role: 'user', content: userPrompt },
          ];

      // Thinking models can spend a small context window on reasoning and leave
      // `content` empty. Structured calls only need the JSON, so they send the
      // configured reasoning_effort (default 'none': skip thinking).
      const reasoningEffort = config?.ai?.localChat?.reasoningEffort ?? 'none';
      const payload = { model: target.model, temperature, messages };
      if ((jsonSchema || tools?.length) && reasoningEffort) payload.reasoning_effort = reasoningEffort;
      // Stream, so the TV can show the thinking and answer as they are written.
      if (config?.ai?.localChat?.stream !== false) {
        payload.stream = true;
        payload.stream_options = { include_usage: true };
      }
      if (tools?.length) payload.tools = tools;
      const lastTurn = messages[messages.length - 1];
      trace = traceCall({
        kind: 'chat',
        model: target.model,
        endpoint,
        effort: (jsonSchema || tools?.length) && reasoningEffort ? reasoningEffort : '',
        prompt: typeof lastTurn?.content === 'string' ? lastTurn.content : '',
        attempt: failed.length + 1,
        fallback: failed.length > 0,
      });
      const r = await fetchImpl(endpoint, {
        method: 'POST',
        signal: controller.signal,
        headers: {
          'Content-Type': 'application/json',
          ...(target.apiKey ? { Authorization: `Bearer ${target.apiKey}` } : {}),
        },
        body: JSON.stringify(payload),
      });
      switches.silent.delete(serverKey(target));
      const data = r.ok
        ? await readChatReply(
            r,
            (so_far) => {
              seenThinking = so_far.thinking || '';
              seenText = so_far.text || '';
              trace.progress(so_far);
            },
            bumpIdle,
            controller.signal,
          )
        : await r.json().catch(() => ({}));
      if (!r.ok || data?.error) throw new Error(data?.error?.message || data?.message || `HTTP ${r.status}`);
      const choice = data?.choices?.[0] || {};
      const result = messageText(choice.message?.content);
      // Thinking models (qwen4 on the gateway) return their reasoning next to the answer.
      seenThinking = messageText(choice.message?.reasoning_content ?? choice.message?.reasoning);
      const toolCalls = Array.isArray(choice.message?.tool_calls) ? choice.message.tool_calls : [];
      if (toolCalls.length) {
        const usage = data?.usage || {};
        trace.end({
          promptTokens: Number(usage.prompt_tokens || 0),
          outputTokens: Number(usage.completion_tokens || 0),
          finish: choice.finish_reason || '',
          response: `calls ${toolCalls.map((c) => c.function?.name).filter(Boolean).join(', ')}`,
          thinking: seenThinking,
        });
        return {
          result,
          tool_calls: toolCalls,
          structured_output: null,
          usage: { input_tokens: Number(usage.prompt_tokens || 0), output_tokens: Number(usage.completion_tokens || 0) },
          provider: { name: 'local', baseUrl: target.baseUrl, model: target.model },
        };
      }
      seenText = result;
      if (!result) {
        const used = data?.usage?.total_tokens ? `, ${data.usage.total_tokens} tokens used` : '';
        unusable = true;
        throw new Error(`Empty chat completion (finish: ${choice.finish_reason || 'unknown'}${used})`);
      }
      let structured_output = null;
      if (jsonSchema) {
        try {
          structured_output = parseJsonObject(result);
        } catch (err) {
          // Say why: a cut-off answer (finish: length) and a malformed one need different fixes.
          const tail = result.slice(-80).replace(/\s+/g, ' ');
          throw new Error(`${err.message} (finish: ${choice.finish_reason || 'unknown'}, ${result.length} chars, ends "${tail}")`);
        }
      }
      const usage = data?.usage || {};
      trace.end({
        promptTokens: Number(usage.prompt_tokens || 0),
        outputTokens: Number(usage.completion_tokens || 0),
        finish: choice.finish_reason || '',
        response: result,
        thinking: seenThinking,
      });
      return {
        result,
        structured_output,
        usage: {
          input_tokens: Number(usage.prompt_tokens || 0),
          output_tokens: Number(usage.completion_tokens || 0),
        },
        provider: { name: 'local', baseUrl: target.baseUrl, model: target.model },
      };
    } catch (err) {
      if (timedOut || isConnectionError(err)) switches.silent.set(serverKey(target), Date.now() + SILENT_MS);
      const reason =
        timedOut === 'max'
          ? `max timeout after ${maxLimit}ms`
          : err?.name === 'AbortError' || timedOut === 'idle'
            ? `timeout after ${limit}ms`
            : String(err?.message || err);
      failed.push(`${target.baseUrl} (${target.model}): ${reason}`);
      trace?.end({ ok: false, error: reason, response: seenText, thinking: seenThinking });
    } finally {
      clearTimeout(idleTimer);
      clearTimeout(maxTimer);
      switches.inflight.get(target.id)?.delete(controller);
    }
  }

  if (allTargetsOff(config)) throw new LocalAiOffError();
  throw Object.assign(new Error(`All local chat endpoints failed — ${failed.join('; ')}`), { unusable });
}

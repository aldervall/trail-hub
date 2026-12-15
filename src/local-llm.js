/**
 * Local OpenAI-compatible chat pool. Calls rotate over the primary, its peers
 * and the optional gateway, and fail over inside the pool. Only a target with
 * its own apiKey (the gateway) gets an Authorization header.
 */

import { traceCall } from './llm-trace.js';

const DEFAULT_CHAT = { primary: null, peers: [], gateway: null, timeoutMs: 120_000 };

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
  const kept = out.slice(0, safe.length).replace(/,\s*$/, '');
  return kept + safe.open.reverse().join('');
}

export function parseJsonObject(text) {
  const raw = String(text || '').trim();
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = (fenced ? fenced[1] : raw).trim();
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error('Local model did not return a JSON object');
  try {
    return JSON.parse(candidate.slice(start, end + 1));
  } catch (err) {
    // An unfenced, cut-off answer has no closing fence: repair from the first brace.
    const repaired = repairJson(candidate.slice(start));
    if (repaired) {
      try {
        return JSON.parse(repaired);
      } catch {
        /* fall through to the original error */
      }
    }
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
const isTarget = (t) => Boolean(t?.baseUrl && t?.model);

/** The primary, its peers and the optional gateway, each with a stable id: `primary`, `peer-1`, …, `gateway`. */
function poolOf(config) {
  const cfg = chatConfig(config);
  const peers = Array.isArray(cfg.peers) ? cfg.peers : [];
  return [
    { ...cfg.primary, id: 'primary', role: 'primary' },
    ...peers.map((p, i) => ({ ...p, id: `peer-${i + 1}`, role: 'peer' })),
    { ...cfg.gateway, id: 'gateway', role: 'gateway' },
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
    state = { off: new Set(), inflight: new Map() };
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

/** Every configured model with whether it may run: [{ id, role, baseUrl, model, enabled }]. */
export function localTargets(config) {
  const { off } = switchesFor(config);
  return poolOf(config).map((t) => ({ id: t.id, role: t.role, baseUrl: t.baseUrl, model: t.model, enabled: !off.has(t.id) }));
}

/** True when models are configured but every one of them is switched off. */
export function allTargetsOff(config) {
  const targets = localTargets(config);
  return targets.length > 0 && targets.every((t) => !t.enabled);
}

/**
 * Switch one model (`primary`, `peer-1`, …) or `all` on or off. Switching off also
 * aborts the requests that model is answering right now. Returns the new states.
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
      for (const controller of state.inflight.get(one) || []) controller.abort(new Error('switched off by an admin'));
    }
  }
  return localTargets(config);
}

function targetsFor(config) {
  turn = (turn + 1) % Number.MAX_SAFE_INTEGER;
  const { off } = switchesFor(config);
  return orderedTargets(config, turn).filter((t) => !off.has(t.id));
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
  config,
  fetchImpl = fetch,
} = {}) {
  const targets = targetsFor(config);
  if (!targets.length) {
    if (allTargetsOff(config)) throw new LocalAiOffError();
    throw new Error('No local chat endpoint is configured');
  }
  const limit = Number.parseInt(timeoutMs || config?.ai?.localChat?.timeoutMs || DEFAULT_CHAT.timeoutMs, 10);
  const maxLimit =
    Number.parseInt(maxTimeoutMs || config?.ai?.localChat?.maxTimeoutMs || 0, 10) ||
    Math.max(limit * 6, 15 * 60_000);
  const failed = [];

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
  throw new Error(`All local chat endpoints failed — ${failed.join('; ')}`);
}

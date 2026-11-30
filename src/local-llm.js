/**
 * Local OpenAI-compatible chat chain. The primary (NVIDIA Ollama) answers
 * ordinary requests; the Lemonade box takes over when it is unreachable or
 * returns a bad structured answer. Both are self-hosted, so no API key is sent.
 */

import { traceCall } from './llm-trace.js';

const DEFAULT_CHAT = {
  primary: { baseUrl: 'http://10.10.0.47:1234/v1', model: 'google/gemma-4-12b-qat' },
  peers: [{ baseUrl: 'http://10.10.0.45:1234/v1', model: 'google/gemma-4-12b-qat' }],
  fallback: { baseUrl: 'http://10.10.0.14:13305/v1', model: 'Gemma-4-E2B-it-GGUF' },
  timeoutMs: 120_000,
};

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

function messageText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((part) => (typeof part === 'string' ? part : part?.text || '')).join('');
  }
  return String(content || '');
}

let turn = 0;

/**
 * Order in which one call tries the endpoints. The primary and its peers are
 * equivalent servers: each call starts at the next one in turn (round-robin),
 * so concurrent calls spread across them, and the rest of the pool is still
 * tried in order if that server fails. The fallback always comes last.
 */
export function orderedTargets(config, n = 0) {
  const cfg = config?.ai?.localChat || DEFAULT_CHAT;
  const valid = (t) => t?.baseUrl && t?.model;
  const pool = [cfg.primary, ...(Array.isArray(cfg.peers) ? cfg.peers : [])].filter(valid);
  const start = pool.length ? ((n % pool.length) + pool.length) % pool.length : 0;
  return [...pool.slice(start), ...pool.slice(0, start), cfg.fallback].filter(valid);
}

function targetsFor(config) {
  turn = (turn + 1) % Number.MAX_SAFE_INTEGER;
  return orderedTargets(config, turn);
}

/**
 * Returns the same shape as runLocalClaude so the shared /api/llm/v1 handler
 * and the curation worker can use one runner contract.
 */
export async function callLocalChat({
  systemPrompt = '',
  prompt = '',
  timeoutMs,
  jsonSchema = null,
  temperature = 0.2,
  messages: conversation = null,
  tools = null,
  config,
  fetchImpl = fetch,
} = {}) {
  const targets = targetsFor(config);
  if (!targets.length) throw new Error('No local chat endpoint is configured');
  const limit = Number.parseInt(timeoutMs || config?.ai?.localChat?.timeoutMs || DEFAULT_CHAT.timeoutMs, 10);
  const failed = [];

  for (const target of targets) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), limit);
    let trace = null;
    let seenText = '';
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

      // Gemma 4 is a thinking model: on a small context window the reasoning
      // can use up the budget and leave `content` empty. Structured calls only
      // need the JSON, so ask both servers (Ollama, Lemonade) to skip thinking.
      const reasoningEffort = config?.ai?.localChat?.reasoningEffort ?? 'none';
      const payload = { model: target.model, temperature, messages };
      if ((jsonSchema || tools?.length) && reasoningEffort) payload.reasoning_effort = reasoningEffort;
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
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(data?.error?.message || data?.message || `HTTP ${r.status}`);
      const choice = data?.choices?.[0] || {};
      const result = messageText(choice.message?.content);
      const toolCalls = Array.isArray(choice.message?.tool_calls) ? choice.message.tool_calls : [];
      if (toolCalls.length) {
        const usage = data?.usage || {};
        trace.end({
          promptTokens: Number(usage.prompt_tokens || 0),
          outputTokens: Number(usage.completion_tokens || 0),
          finish: choice.finish_reason || '',
          response: `calls ${toolCalls.map((c) => c.function?.name).filter(Boolean).join(', ')}`,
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
      const reason = err?.name === 'AbortError' ? `timeout after ${limit}ms` : String(err?.message || err);
      failed.push(`${target.baseUrl} (${target.model}): ${reason}`);
      trace?.end({ ok: false, error: reason, response: seenText });
    } finally {
      clearTimeout(timer);
    }
  }

  throw new Error(`Both local chat endpoints failed — ${failed.join('; ')}`);
}

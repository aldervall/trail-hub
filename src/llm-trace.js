/**
 * Live trace of every local-model call, so the TV view can show each run
 * on the project it belongs to. Nothing here is persisted: events go to
 * listeners (the live hub) and are gone.
 *
 * The project/task a call belongs to travels in an AsyncLocalStorage context, so
 * callLocalChat does not need to know about workspaces. Listeners receive the
 * prompt/response excerpts; the live hub only forwards them to viewers who asked
 * for verbose mode.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { secretReason } from './memory-guard.js';

const store = new AsyncLocalStorage();
const listeners = new Set();
let seq = 0;

export const PROMPT_EXCERPT = 240;
export const RESPONSE_EXCERPT = 400;
// What a thinking model reasoned before it answered (reasoning_content). Shown on the TV log.
export const THINKING_EXCERPT = 420;
// Live progress of a running call: the newest part of the text, a few times a second.
export const LIVE_TAIL = 360;
export const LIVE_EVERY_MS = 250;

/**
 * The newest `max` characters of text (whitespace collapsed) and the length of
 * all of it, so a viewer can append only what is new instead of redrawing.
 * Withheld when a secret appears anywhere in the text: the clipped part alone may
 * hold the rest of a secret without the prefix that gives it away.
 */
export function tail(text, max) {
  const flat = String(text || '').replace(/\s+/g, ' ').replace(/^ /, '');
  if (secretReason(flat)) return { text: '', length: flat.length, hidden: true };
  return { text: flat.slice(-max), length: flat.length, hidden: false };
}

/** Subscribe to llm_start / llm_delta / llm_end events. Returns an unsubscribe function. */
export function onLlmEvent(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Run fn with a project and task label attached to every model call made inside it. */
export function runWithLlmContext(context, fn) {
  return store.run({ ...(store.getStore() || {}), ...context }, fn);
}

export const llmContext = () => store.getStore() || {};

/** One flat, short excerpt; hides anything that looks like a secret. */
export function excerpt(text, max) {
  const flat = String(text || '').replace(/\s+/g, ' ').trim();
  if (!flat) return '';
  // Check before clipping: a secret cut at the edge no longer looks like one.
  if (secretReason(flat)) return '[hidden: looks like a secret]';
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

const hostOf = (url) => {
  try {
    return new URL(url).host;
  } catch {
    return String(url || '');
  }
};

function emit(event) {
  for (const listener of [...listeners]) {
    try {
      listener(event);
    } catch {
      /* telemetry must never break a model call */
    }
  }
}

/**
 * Announce a model call and get back { end(result) }. kind is 'chat' or 'embed';
 * embeddings carry no text. Safe to call with no listeners.
 */
export function traceCall({ kind = 'chat', model = '', endpoint = '', effort = '', prompt = '', attempt = 1, fallback = false } = {}) {
  const ctx = store.getStore() || {};
  const startedAt = Date.now();
  const base = {
    id: `llm-${startedAt.toString(36)}-${++seq}`,
    kind,
    model,
    host: hostOf(endpoint),
    effort,
    attempt,
    fallback,
    workspace_id: ctx.workspaceId || '',
    workspace_slug: ctx.workspaceSlug || '',
    repo: ctx.repo || '',
    path: ctx.path || '',
    task: ctx.task || (kind === 'embed' ? 'embedding' : 'model call'),
    started_at: new Date(startedAt).toISOString(),
  };
  emit({ type: 'llm_start', ...base, prompt_excerpt: kind === 'chat' ? excerpt(prompt, PROMPT_EXCERPT) : '' });
  let ended = false;
  let lastProgress = 0;
  return {
    id: base.id,
    /** Text so far while a reply streams in. Sent at most every LIVE_EVERY_MS. */
    progress({ thinking = '', text = '' } = {}) {
      if (ended || kind !== 'chat') return;
      const now = Date.now();
      if (now - lastProgress < LIVE_EVERY_MS) return;
      lastProgress = now;
      const think = tail(thinking, LIVE_TAIL);
      const reply = tail(text, LIVE_TAIL);
      emit({
        type: 'llm_delta',
        id: base.id,
        workspace_id: base.workspace_id,
        workspace_slug: base.workspace_slug,
        model: base.model,
        task: base.task,
        phase: text ? 'writing' : 'thinking',
        thinking_tail: think.text,
        thinking_len: think.length,
        thinking_hidden: think.hidden,
        response_tail: reply.text,
        response_len: reply.length,
      });
    },
    end({ ok = true, error = '', promptTokens = 0, outputTokens = 0, finish = '', response = '', thinking = '' } = {}) {
      if (ended) return;
      ended = true;
      const ms = Date.now() - startedAt;
      emit({
        type: 'llm_end',
        ...base,
        ok,
        error: ok ? '' : String(error || '').slice(0, 200),
        ms,
        prompt_tokens: promptTokens,
        output_tokens: outputTokens,
        tokens_per_s: outputTokens && ms > 0 ? Math.round((outputTokens / ms) * 10_000) / 10 : 0,
        finish,
        prompt_excerpt: '',
        response_excerpt: kind === 'chat' ? excerpt(response, RESPONSE_EXCERPT) : '',
        thinking_excerpt: kind === 'chat' ? excerpt(thinking, THINKING_EXCERPT) : '',
      });
    },
  };
}

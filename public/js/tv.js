import { esc } from './esc.js';
import { MemoryGraphView, modelName } from './graph.js?v=20261228b';
import { retryDelay } from './retry.js?v=20261227a';
import { baseName, githubUrls, layoutTreemap, topFolder } from './repo-map.js?v=20261130i';

const STORAGE_KEY_WS = 'trail_tv_project';
const STORAGE_KEY_VERBOSE = 'trail_tv_verbose';

// Inside the hub's graph page the hub picks the project and shows the details.
const EMBED = new URLSearchParams(window.location.search).get('embed') === '1' && window.parent !== window;
const tellHub = (message) => window.parent.postMessage(message, window.location.origin);
document.documentElement.classList.toggle('embed', EMBED);

const state = {
  workspaces: [],
  selectedWorkspace: 'all',
  graphView: null,
  liveSource: null,
  events: [],
  autoFollow: true,
  pairTimer: null,
  pairCode: '',
  pairSecret: '',
  reconnectAttempt: 0,
  reconnectTimer: null,
  bootTimer: null,
  verbose: false,
  llm: new Map(), // model calls running right now (llm id -> llm_start)
  llmLog: [], // finished chat calls, newest first, for the log
  llmTps: 0,
  repos: new Map(), // owner/name -> what the AI is doing in that GitHub repo (cards)
};

try {
  state.verbose = localStorage.getItem(STORAGE_KEY_VERBOSE) === '1';
} catch {
  /* ignore */
}

const $ = (id) => document.getElementById(id);

function toolLabel(ev) {
  if (ev.tool === 'check_diff' && Number(ev.meta?.conflicts || 0) > 0) return 'CONFLICT';
  const labels = {
    ai_embedding: 'AI EMBED',
    ai_curation: 'AI CURATE',
    ai_improvement_done: 'AI DONE',
    ai_improvement_error: 'AI ERROR',
    ai_working: 'AI WORKING',
    ai_link: 'AI LINK',
    ai_sharpen: 'AI SHARPEN',
    ai_merge: 'AI MERGE',
    ai_stale: 'AI ARCHIVE',
    ai_github_review: 'AI REVIEW',
    ai_github_issue: 'AI ISSUE',
    ai_github_finding: 'AI SWEEP',
    ai_github_scan: 'AI AUDIT',
    ai_tool: 'AI TOOL',
  };
  return labels[ev.tool] || String(ev.tool || 'event').replace(/_/g, ' ').toUpperCase();
}

// ── AI panel ─────────────────────────────────────────────────
function formatUntil(iso) {
  const ms = Date.parse(iso || '') - Date.now();
  if (!Number.isFinite(ms)) return '';
  if (ms <= 0) return 'any moment';
  const mins = Math.round(ms / 60000);
  if (mins < 1) return 'in <1 min';
  if (mins < 60) return `in ${mins} min`;
  return `in ${Math.floor(mins / 60)}h ${mins % 60}m`;
}

const fmtPct = (n) => `${Number(n || 0).toLocaleString('en', { maximumFractionDigits: 1 })}%`;

/** Top bar: what AI has actually done, all time. */
function renderAiStats(data) {
  const el = $('tvAiStats');
  const t = data?.totals;
  if (!t || (!data.enabled?.embeddings && !data.enabled?.curation)) {
    el.hidden = true;
    return;
  }
  const w = data.worker || {};
  const working = Boolean(w.running || w.current);
  const stat = (value, label, title) =>
    `<span class="tv-ai-stat" title="${esc(title)}"><b>${esc(value)}</b> ${esc(label)}</span>`;
  const parts = [
    stat(`${t.embedded}/${t.memories}`, 'embedded', `${fmtPct(t.embeddedPct)} of active memories have a vector`),
    stat(t.links, 'links', 'Related memories the AI linked'),
    stat(t.improved, `improved · ${fmtPct(t.improvedPct)}`, 'Memories the AI rewrote, merged or archived (not undone), as a share of all it has touched'),
    stat(fmtPct(t.reviewedPct), 'reviewed', 'Share of active memories the AI has reviewed at least once'),
  ];
  if (t.prs) parts.push(stat(t.prs, 'PRs', 'Pull requests the AI reviewed'));
  if (t.issues) parts.push(stat(t.issues, 'issues', 'Issues the AI opened'));
  el.innerHTML = `<span class="tv-ai-label${working ? ' working' : ''}"><i aria-hidden="true"></i>AI</span>${parts.join('<span class="sep">·</span>')}`;
  el.hidden = false;
}

/** "Up next": each project's best-ranked task, numbered, the one being worked on lit. */
function renderQueue(worker) {
  const el = $('tvQueue');
  const rows = (worker?.queue || []).filter((q) => q.rank).slice(0, 5);
  if (!rows.length) {
    el.hidden = true;
    return;
  }
  const busy = worker.current?.workspaceSlug || '';
  $('tvQueueList').innerHTML = rows
    .map(
      (q) => `<li class="${[q.slug === busy ? 'now' : '', q.star ? 'asked' : ''].join(' ').trim()}"><span class="n">${q.star ? '★' : q.rank}</span><span class="what">${intentHtml(q.intent)} · ${esc(q.workspace)}</span><span class="why">${esc(q.why)}</span></li>`,
    )
    .join('');
  el.hidden = false;
}

function renderAiPanel(data) {
  renderAiStats(data);
  renderQueue(data?.worker);
  syncTopInset();
  pinLogBottom({ snapFlows: true });
}

async function refreshAiPanel() {
  try {
    renderAiPanel(await api('/api/v1/ai/status'));
  } catch {
    /* panel is optional; keep the last state on a network blip */
  }
}

let aiRefreshQueued = null;
function queueAiRefresh() {
  if (aiRefreshQueued) return;
  aiRefreshQueued = setTimeout(() => {
    aiRefreshQueued = null;
    refreshAiPanel();
  }, 600);
}

async function api(path, opts = {}) {
  const res = await fetch(path, {
    method: opts.method || 'GET',
    headers: {
      ...(opts.body ? { 'Content-Type': 'application/json' } : {}),
      ...(opts.headers || {}),
    },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
    credentials: 'same-origin',
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

async function exchangeHashTokenIfPresent() {
  const hash = window.location.hash.replace(/^#/, '');
  if (!hash) return;
  const params = new URLSearchParams(hash);
  const token = params.get('token');
  const w = params.get('w');
  if (w && !EMBED) {
    try {
      localStorage.setItem(STORAGE_KEY_WS, w);
    } catch {
      /* ignore */
    }
  }
  if (!token) return;
  params.delete('token');
  const nextHash = params.toString() ? `#${params.toString()}` : '';
  window.history.replaceState({}, '', `${window.location.pathname}${window.location.search}${nextHash}`);
  try {
    await fetch('/api/v1/auth/token-cookie', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      credentials: 'same-origin',
    });
  } catch {
    /* ignore */
  }
}

// ---------------- TV PAIRING ----------------

function stopPairingPoll() {
  if (state.pairTimer) {
    clearInterval(state.pairTimer);
    state.pairTimer = null;
  }
}

async function startPairingFlow(oidc = null) {
  stopPairingPoll();
  $('tvMapScreen').hidden = true;
  $('tvAuthScreen').hidden = false;
  $('tvPairHost').textContent = window.location.origin;

  if (oidc?.enabled) {
    $('tvOidcBtn').hidden = false;
    $('tvOidcBtn').textContent = `Sign in with ${oidc.providerName || 'SSO'}`;
    $('tvOidcBtn').href = oidc.loginUrl || '/api/v1/auth/oidc/login';
  }

  try {
    const res = await api('/api/v1/tv/pair', { method: 'POST' });
    state.pairCode = res.code;
    state.pairSecret = res.poll_secret;
    $('tvPairCode').textContent = res.code;
    $('tvPairStatus').textContent = 'Waiting for approval… (expires in 5m)';

    state.pairTimer = setInterval(async () => {
      try {
        const claim = await fetch(`/api/v1/tv/pair/${encodeURIComponent(state.pairCode)}/claim`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ poll_secret: state.pairSecret }),
          credentials: 'same-origin',
        });
        const data = await claim.json().catch(() => ({}));
        if (claim.ok && data.status === 'approved') {
          stopPairingPoll();
          $('tvPairStatus').textContent = 'Paired! Loading live memory map…';
          await startLiveMap();
        } else if (claim.status === 410) {
          stopPairingPoll();
          $('tvPairStatus').textContent = 'Code expired — generating a fresh code…';
          setTimeout(() => startPairingFlow(oidc), 1200);
        }
      } catch {
        /* keep polling */
      }
    }, 2500);
  } catch (err) {
    waitForHub(err);
  }
}

/** The hub did not answer. Nobody may be near the TV, so keep trying instead of asking for a new pairing. */
function waitForHub(err) {
  stopPairingPoll();
  $('tvMapScreen').hidden = true;
  $('tvAuthScreen').hidden = false;
  $('tvPairCode').textContent = 'OFFLINE';
  $('tvPairStatus').textContent = `The hub is not answering (${err?.message || 'no connection'}). Trying again…`;
  clearTimeout(state.bootTimer);
  state.bootTimer = setTimeout(start, 5000);
}

$('tvNewCodeBtn').addEventListener('click', () => startPairingFlow());
$('tvToggleDirectBtn').addEventListener('click', () => {
  $('tvDirectForm').hidden = !$('tvDirectForm').hidden;
});

$('tvDirectForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const errEl = $('tvAuthErr');
  errEl.hidden = true;
  const token = $('tvTokenInput').value.trim();
  const username = $('tvUserInput').value.trim();
  const password = $('tvPassInput').value;
  try {
    if (token) {
      const res = await fetch('/api/v1/auth/token-cookie', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        credentials: 'same-origin',
      });
      if (!res.ok) throw new Error('Invalid device token');
    } else if (username && password) {
      await api('/api/v1/auth/login', { method: 'POST', body: { username, password } });
    } else {
      throw new Error('Enter a device token or username and password');
    }
    stopPairingPoll();
    await startLiveMap();
  } catch (err) {
    errEl.textContent = err.message;
    errEl.hidden = false;
  }
});

// ---------------- LIVE MAP ----------------

function setLiveStatus(connected, label = null) {
  const pill = $('tvLivePill');
  pill.classList.toggle('offline', !connected);
  $('tvLiveText').textContent = label || (connected ? 'LIVE' : 'RECONNECTING');
}

function populateProjectDropdown() {
  const sel = $('tvProjectSelect');
  const opts = [
    `<option value="all">All Projects (Live)</option>`,
    ...state.workspaces.map(
      (w) => `<option value="${esc(w.slug)}">${esc(w.name)} (${w.learning_count} memories)</option>`,
    ),
  ];
  sel.innerHTML = opts.join('');

  const valid =
    state.selectedWorkspace === 'all' ||
    state.workspaces.some((w) => w.slug === state.selectedWorkspace);
  if (!valid) {
    state.selectedWorkspace = state.workspaces[0]?.slug || 'all';
  }
  sel.value = state.selectedWorkspace;
}

// An AI pass emits many graph-changing events in a row; reload at most every 3 s.
let graphReloadTimer = null;
let graphReloadedAt = 0;
function scheduleGraphReload() {
  if (graphReloadTimer) return;
  const wait = Math.max(0, 3000 - (Date.now() - graphReloadedAt));
  graphReloadTimer = setTimeout(async () => {
    graphReloadTimer = null;
    graphReloadedAt = Date.now();
    await loadGraph().catch(() => {});
  }, wait);
}

async function loadGraph() {
  const ws = state.selectedWorkspace || 'all';
  const data = await api(`/api/v1/graph?workspace=${encodeURIComponent(ws)}&tags=1`);
  $('tvStats').textContent = `${data.stats.nodeCount} nodes · ${data.stats.edgeCount} links`;
  state.graphView.setData(data);
  // Constellation is the TV standard; keep it on project switches/reloads.
  state.graphView.setLayout('constellation');
  $('tvLayoutBtn').textContent = 'Layout: Constellation';
  state.graphView.resize();
}

const AI_ACTOR = /^(local )?ai$/i;

function clockTime(iso) {
  const d = new Date(iso || Date.now());
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
}

/** Intents group by colour: memory work, code work, GitHub changes, failures. */
function intentFamily(intent) {
  if (/fail/i.test(intent)) return 'fail';
  if (/^Planning/.test(intent)) return 'plan';
  if (/issue|PR$|^Creating PR|^Merging PR|person/i.test(intent) && !/^Reviewing|^Learning/.test(intent)) return 'change';
  if (/memor/i.test(intent)) return 'memory';
  return 'code';
}

const intentHtml = (intent) => `<b class="intent ${intentFamily(intent)}">${esc(intent)}</b>`;

/** A model call's task, "Solving GitHub issue #3 · step 2/6": the intent in bold, then the rest. */
function taskHtml(task) {
  const text = String(task || 'model call');
  const at = text.indexOf(' · ');
  if (at < 0) return intentHtml(text);
  return `${intentHtml(text.slice(0, at))} · ${esc(text.slice(at + 3))}`;
}

/** One log line: who did what to which file, in which project. */
function describeEvent(ev) {
  const meta = ev.meta || {};
  const isAi = AI_ACTOR.test(ev.actor_name || '') || String(ev.tool || '').startsWith('ai_');
  let action = String(ev.summary || ev.query || toolLabel(ev).toLowerCase()).replace(/^(Local\s+)?AI\s+/i, '');
  if (ev.workspace_slug) action = action.replace(new RegExp(`\\s+(—|in|for|on)\\s+${ev.workspace_name || ev.workspace_slug}$`, 'i'), '');
  const files = [meta.path, ...(Array.isArray(meta.files) ? meta.files : []), meta.file].filter(Boolean);
  const file = files.find((f) => !action.includes(String(f))) || '';
  return {
    time: clockTime(ev.created_at),
    actor: isAi ? 'AI' : ev.actor_name || 'Agent',
    kind: isAi ? 'ai' : ev.tool === 'check_diff' && Number(meta.conflicts || 0) > 0 ? 'conflict' : 'agent',
    action,
    file: file ? String(file) : '',
    title: meta.title && !action.includes(meta.title) ? meta.title : '',
    project: ev.workspace_slug || ev.workspace_name || '',
    intent: meta.intent || '',
  };
}

/** Events and finished model calls in one stream, newest first. */
function logItems() {
  const items = state.events.map((ev) => ({ at: Date.parse(ev.created_at || '') || 0, ev }));
  for (const call of state.llmLog) items.push({ at: call.endedAt, call });
  return items.sort((a, b) => b.at - a.at);
}

/**
 * Model calls still running. Each keeps its own element, and new words are paced
 * onto the end instead of the block being redrawn, so lines stay where they are,
 * move up as rows are added and fade out above. Only what is new is appended:
 * each update carries the newest text and the length of all of it.
 */
const live = new Map(); // llm id -> { el, think, reply, startedAt, transitionUntil }
const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
let typing = 0;
let lastFrameAt = 0;

function liveStream(flow, txt, box) {
  const settled = document.createTextNode('');
  txt.append(settled);
  return { flow, txt, box, settled, tokens: [], length: 0, pending: '', budget: 0, rate: 60, lastFeedAt: 0, scrollY: 0, lastScrollTop: 0 };
}

function syncLiveClasses() {
  const log = $('tvLog');
  if (!log) return;
  const visibleCount = Math.min(live.size, 2);
  log.classList.toggle('has-live', visibleCount > 0);
  log.classList.toggle('multi-live', visibleCount > 1);
}

function liveEntry(call) {
  let entry = live.get(call.id);
  if (entry) return entry;
  // A line of the log itself, kept across redraws (renderLog puts it back at the bottom).
  const el = document.createElement('li');
  el.className = 'tv-log-line llm live';
  el.innerHTML = `<div class="head"><span class="t"></span><i class="live-dot" aria-hidden="true"></i><span class="who"></span><span class="phase-pill"></span><span class="elapsed"></span><span class="where"></span></div>
    <div class="what"></div>
    <div class="flow-box think-box is-waiting"><div class="flow think"><p><span class="wait-msg">Thinking…</span><span class="txt"></span><i class="cursor" aria-hidden="true"></i></p></div></div>
    <div class="flow-box reply-box" hidden><div class="flow reply"><p><span class="label">writes</span> <span class="txt"></span><i class="cursor" aria-hidden="true"></i></p></div></div>`;
  const startedAt = Date.parse(call.started_at || '') || Date.now();
  el.querySelector('.t').textContent = clockTime(call.started_at || new Date(startedAt).toISOString());
  $('tvLogLines').append(el);
  entry = {
    el,
    startedAt,
    transitionUntil: 0,
    think: liveStream(el.querySelector('.flow.think'), el.querySelector('.flow.think .txt'), el.querySelector('.think-box')),
    reply: liveStream(el.querySelector('.flow.reply'), el.querySelector('.flow.reply .txt'), el.querySelector('.reply-box')),
  };
  live.set(call.id, entry);
  syncLiveClasses();
  return entry;
}

function liveHead(entry, call) {
  const phaseLabel = call.phase === 'writing' ? 'WRITING' : call.thinking_len ? 'THINKING' : 'WAITING';
  const head = entry.el.querySelector('.head');
  head.querySelector('.who').textContent = modelName(call.model, call.host, call.kind);
  head.querySelector('.phase-pill').textContent = phaseLabel;
  head.querySelector('.elapsed').textContent = `${Math.max(0, Math.floor((Date.now() - entry.startedAt) / 1000))}s`;
  head.querySelector('.where').textContent = call.workspace_slug || '';
  entry.el.querySelector('.what').innerHTML = taskHtml(call.task);
  const wasWriting = entry.el.classList.contains('writing');
  const isWriting = call.phase === 'writing';
  entry.el.classList.toggle('writing', isWriting);
  if (wasWriting !== isWriting) entry.transitionUntil = performance.now() + 300;
}

/** Queue only the part of `text` this viewer has not seen yet and adapt pacing to arrival speed. */
function liveFeed(stream, text, length) {
  if (!(length > stream.length)) return;
  const fresh = length - stream.length;
  const gap = fresh > text.length; // joined late or missed updates: start from what we have
  const hasExisting = stream.settled.length || stream.tokens.length || stream.pending;
  const added = gap ? `${hasExisting ? ' … ' : '…'}${text}` : text.slice(text.length - fresh);
  if (added) {
    const now = performance.now();
    if (stream.lastFeedAt) {
      const dt = Math.max(0.08, (now - stream.lastFeedAt) / 1000);
      const instantRate = Math.max(28, Math.min(240, added.length / dt));
      stream.rate = stream.rate * 0.65 + instantRate * 0.35;
    }
    stream.lastFeedAt = now;
    stream.pending += added;
    stream.box.classList.remove('is-waiting');
  }
  stream.length = length;
}

function takeNextToken(pending, budget) {
  if (!pending || budget < 1) return '';
  const m = /^\S*\s+/.exec(pending);
  if (m && m[0].length <= 14) {
    return budget >= m[0].length ? m[0] : '';
  }
  if (pending.length <= 12) {
    return budget >= pending.length ? pending : '';
  }
  const n = Math.min(pending.length, Math.max(4, Math.floor(budget)), 10);
  return budget >= n ? pending.slice(0, n) : '';
}

function coalesceTokens(stream) {
  if (stream.settled.length > 3500) {
    const beforeH = stream.flow.scrollHeight;
    const cut = stream.settled.data.indexOf(' ', stream.settled.length - 2200);
    stream.settled.deleteData(0, cut > 0 ? cut + 1 : stream.settled.length - 2200);
    const diff = beforeH - stream.flow.scrollHeight;
    if (diff > 0) {
      stream.scrollY = Math.max(0, stream.scrollY - diff);
      stream.lastScrollTop = Math.round(stream.scrollY);
      stream.flow.scrollTop = stream.lastScrollTop;
    }
  }
}

function appendToken(stream, chunk) {
  stream.settled.appendData(chunk);
  coalesceTokens(stream);
}

/**
 * Keep the newest text in view. Boxes with hidden overflow are scrolled to their
 * end: block layout + scrollTop avoids Chromium flex-end overflow clipping, and
 * re-appending persistent nodes in renderLog() resets scrollTop unless restored.
 */
function pinLogBottom({ snapFlows = false } = {}) {
  const lines = $('tvLogLines');
  if (lines) {
    const maxOuter = Math.max(0, lines.scrollHeight - lines.clientHeight);
    lines.classList.toggle('has-overflow', maxOuter > 2);
    lines.scrollTop = maxOuter;
  }
  if (snapFlows) {
    for (const entry of live.values()) {
      for (const stream of [entry.think, entry.reply]) {
        if (stream.box.hidden) continue;
        const maxInner = Math.max(0, stream.flow.scrollHeight - stream.flow.clientHeight);
        stream.flow.classList.toggle('has-overflow', maxInner > 2);
        stream.scrollY = maxInner;
        stream.lastScrollTop = maxInner;
        stream.flow.scrollTop = maxInner;
      }
    }
  }
}

function liveTypeFrame(now) {
  typing = 0;
  const dt = lastFrameAt ? Math.min(0.2, Math.max(0.004, (now - lastFrameAt) / 1000)) : 0.016;
  lastFrameAt = now;
  let more = false;
  let changed = false;
  for (const entry of live.values()) {
    const transitioning = now < entry.transitionUntil;
    if (transitioning) more = true;
    for (const stream of [entry.think, entry.reply]) {
      if (stream.box.hidden) continue;
      let textChanged = false;
      if (stream.pending) {
        if (reducedMotion) {
          stream.settled.appendData(stream.pending);
          stream.pending = '';
          coalesceTokens(stream);
          textChanged = true;
          changed = true;
        } else {
          const targetRate = Math.max(stream.rate, stream.pending.length / 0.28);
          stream.budget += targetRate * dt;
          while (stream.pending) {
            const chunk = takeNextToken(stream.pending, stream.budget);
            if (!chunk) break;
            stream.budget -= chunk.length;
            stream.pending = stream.pending.slice(chunk.length);
            appendToken(stream, chunk);
            textChanged = true;
            changed = true;
          }
          stream.flow.classList.toggle('is-typing', Boolean(stream.pending));
          if (stream.pending) more = true;
        }
      } else {
        stream.budget = 0;
        stream.flow.classList.remove('is-typing');
      }
      if (!textChanged && !transitioning && Math.abs((stream.maxInner || 0) - stream.scrollY) < 1) {
        continue;
      }
      const maxInner = Math.max(0, stream.flow.scrollHeight - stream.flow.clientHeight);
      stream.maxInner = maxInner;
      stream.flow.classList.toggle('has-overflow', maxInner > 2);
      if (reducedMotion || Math.abs(maxInner - stream.scrollY) < 1) {
        stream.scrollY = maxInner;
      } else {
        const eased = stream.scrollY + (maxInner - stream.scrollY) * (1 - Math.exp(-16 * dt));
        // Keep the newest line + cursor inside the bottom padding cushion even on the wrap frame.
        stream.scrollY = Math.max(eased, maxInner - 8);
        more = true;
      }
      const rounded = Math.round(stream.scrollY);
      if (rounded !== stream.lastScrollTop) {
        stream.lastScrollTop = rounded;
        stream.flow.scrollTop = rounded;
        changed = true;
      }
    }
  }
  if (changed) pinLogBottom();
  if (more) typing = requestAnimationFrame(liveTypeFrame);
  else lastFrameAt = 0;
}

function liveUpdate(call) {
  if (call.kind === 'embed') return;
  const entry = liveEntry(call);
  liveHead(entry, call);
  if (call.thinking_hidden) {
    if (!entry.think.settled.length && !entry.think.tokens.length) {
      entry.think.settled.data = '[hidden: looks like a secret]';
      entry.think.box.classList.remove('is-waiting');
    }
  } else {
    liveFeed(entry.think, call.thinking_tail || '', Number(call.thinking_len || 0));
  }
  const showReply = Boolean(state.verbose && call.response_len);
  const wasReplyHidden = entry.reply.box.hidden;
  entry.reply.box.hidden = !showReply;
  if (state.verbose) liveFeed(entry.reply, call.response_tail || '', Number(call.response_len || 0));
  syncLiveClasses();
  pinLogBottom({ snapFlows: wasReplyHidden && showReply });
  if (!typing) typing = requestAnimationFrame(liveTypeFrame);
}

function liveDone(id) {
  const entry = live.get(id);
  if (!entry) return;
  live.delete(id);
  entry.el.classList.add('done');
  syncLiveClasses();
  pinLogBottom({ snapFlows: true });
  setTimeout(() => {
    entry.el.remove();
    pinLogBottom({ snapFlows: true });
  }, 700);
}

function liveReset(calls) {
  for (const entry of live.values()) entry.el.remove();
  live.clear();
  syncLiveClasses();
  for (const call of calls) liveUpdate(call);
  pinLogBottom({ snapFlows: true });
}

/** One model run: what ran, for which task, how long, what it was thinking, and (verbose) what went in and out. */
function llmLine(call, opacity) {
  const secs = `${(Number(call.ms || 0) / 1000).toFixed(1)} s`;
  const outcome = call.ok
    ? `${call.output_tokens ? `${call.output_tokens} tok · ` : ''}${secs}${call.tokens_per_s ? ` · ${call.tokens_per_s} tok/s` : ''}${call.fallback ? ' · fallback' : ''}`
    : `failed after ${secs}: ${call.error || 'error'}`;
  const effort = call.effort ? ` · ${call.effort}` : '';
  // What the model reasoned before answering: always shown, it is the most telling part.
  const thinking = call.thinking_excerpt ? `<div class="ex think"><span>thinks</span> ${esc(call.thinking_excerpt)}</div>` : '';
  const extra = state.verbose
    ? `${call.prompt_excerpt ? `<div class="ex"><span>prompt</span> ${esc(call.prompt_excerpt)}</div>` : ''}${
        call.response_excerpt ? `<div class="ex reply"><span>model</span> ${esc(call.response_excerpt)}</div>` : ''
      }`
    : '';
  return `<li class="tv-log-line llm ${call.ok ? 'ok' : 'err'}" style="opacity:${opacity.toFixed(2)}">
        <div class="head"><span class="t">${esc(clockTime(new Date(call.endedAt).toISOString()))}</span><span class="who">${esc(modelName(call.model, call.host, call.kind))}${esc(effort)}</span><span class="where">${esc(call.workspace_slug || '')}</span></div>
        <div class="what">${taskHtml(call.task)} → ${esc(outcome)}</div>${thinking}${extra}
      </li>`;
}

function renderLog() {
  $('tvLog').classList.toggle('verbose', state.verbose);
  const max = 5 + (state.verbose ? 2 : 0);
  const lines = logItems().slice(0, max).reverse(); // newest at the bottom
  const total = lines.length;
  const fade = 0.14;
  $('tvLogLines').innerHTML =
    lines
      .map((item, i) => {
        const age = total - 1 - i; // 0 = newest
        const opacity = Math.max(0.36, 1 - age * fade);
        if (item.call) return llmLine(item.call, opacity);
        const d = describeEvent(item.ev);
        return `<li class="tv-log-line ${d.kind}" style="opacity:${opacity.toFixed(2)}">
        <div class="head"><span class="t">${esc(d.time)}</span><span class="who">${esc(d.actor)}</span><span class="where">${esc(d.project)}</span></div>
        <div class="what">${d.intent ? `${intentHtml(d.intent)} · ` : ''}${esc(d.action)}${d.title ? ` <q>${esc(d.title)}</q>` : ''}${d.file ? ` <code>${esc(d.file)}</code>` : ''}</div>
      </li>`;
      })
      .join('');
  // Running calls stay the newest lines, below the rest; moving the nodes keeps their text.
  const running = [...live.values()].slice(-2);
  for (const entry of running) $('tvLogLines').append(entry.el);
  for (const entry of live.values()) if (!running.includes(entry)) entry.el.remove();
  syncLiveClasses();
  pinLogBottom({ snapFlows: true });
}

/** Top bar: is the model busy right now, and how fast was the last answer. */
function renderLlmPill() {
  const el = $('tvLlm');
  const running = [...state.llm.values()];
  if (!running.length && !state.llmTps) {
    el.hidden = true;
    return;
  }
  el.classList.toggle('working', running.length > 0);
  el.textContent = running.length
    ? `AI · ${running.length} in flight · ${modelName(running[0].model, running[0].host, running[0].kind)}`
    : `AI · idle · last ${state.llmTps} tok/s`;
  el.hidden = false;
  syncTopInset();
}

/** Cells start right under the top bar, whose height changes when it wraps on narrow screens. */
function syncTopInset() {
  const bar = document.querySelector('.tv-topbar');
  if (!bar) return;
  const bottom = Math.round(bar.getBoundingClientRect().bottom + 6);
  if (state.graphView?.setTopInset) state.graphView.setTopInset(bottom, 0, 0);
}

function placeLog() {
  pinLogBottom({ snapFlows: true });
}

let calloutTimer = null;
let calloutTarget = null;

/** Called by the graph after each drawn frame, so the callout costs nothing when nothing moves. */
function followCallout() {
  const el = $('tvCallout');
  if (!calloutTarget || el.hidden) return;
  const pos = state.graphView.getNodeScreenPos(calloutTarget);
  if (pos) el.style.transform = `translate(${Math.round(pos.x + pos.radius + 14)}px, ${Math.round(pos.y - 14)}px)`;
}
function showCallout(ev) {
  const el = $('tvCallout');
  const ids = Array.isArray(ev.node_ids) ? ev.node_ids : [];
  const target = ids.find((id) => id.startsWith('mem:')) || ids.find((id) => id.startsWith('repo:')) || ids.find((id) => id.startsWith('ws:'));
  if (!target || !state.graphView) return;
  const d = describeEvent(ev);
  el.className = `tv-callout ${d.kind}`;
  el.innerHTML = `<b>${esc(d.actor)}</b> · ${esc(d.action)}${d.file ? ` · <code>${esc(d.file)}</code>` : ''}`;
  el.hidden = false;
  calloutTarget = target;
  followCallout();
  if (calloutTimer) clearTimeout(calloutTimer);
  calloutTimer = setTimeout(() => {
    el.hidden = true;
    calloutTarget = null;
  }, 8000);
}


// ── GitHub folder map (always on, one per repo) ─────────────
const ACTIVE_MS = 20_000; // a repo counts as "being worked on" this long after its last event
const FOLDERS_REFRESH_MS = 60_000;
const MAP_W = 230;
const MAP_H = 136;
let focusing = false;

/** Events that belong to a GitHub repo: they also feed that repo's log rows. */
function isGithubEvent(ev) {
  const tool = String(ev?.tool || '');
  return Boolean(ev?.meta?.repo) && (tool.startsWith('ai_github_') || tool === 'ai_tool');
}

const ICONS = {
  github: '<path fill="currentColor" d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z"/>',
  pr: '<circle cx="4" cy="3.5" r="1.7" fill="none" stroke="currentColor" stroke-width="1.3"/><circle cx="4" cy="12.5" r="1.7" fill="none" stroke="currentColor" stroke-width="1.3"/><circle cx="12" cy="12.5" r="1.7" fill="none" stroke="currentColor" stroke-width="1.3"/><path d="M4 5.2v5.6M12 10.8V6a2 2 0 0 0-2-2H8" fill="none" stroke="currentColor" stroke-width="1.3"/>',
  issue: '<circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" stroke-width="1.3"/><circle cx="8" cy="8" r="1.4" fill="currentColor"/>',
  file: '<path d="M4 1.8h5l3 3V14H4z" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/><path d="M9 1.8v3h3" fill="none" stroke="currentColor" stroke-width="1.3"/>',
  eye: '<path d="M1.5 8S4 3.5 8 3.5 14.5 8 14.5 8 12 12.5 8 12.5 1.5 8 1.5 8z" fill="none" stroke="currentColor" stroke-width="1.3"/><circle cx="8" cy="8" r="1.8" fill="currentColor"/>',
  merge: '<circle cx="4" cy="3.5" r="1.7" fill="none" stroke="currentColor" stroke-width="1.3"/><circle cx="4" cy="12.5" r="1.7" fill="none" stroke="currentColor" stroke-width="1.3"/><circle cx="12" cy="8" r="1.7" fill="none" stroke="currentColor" stroke-width="1.3"/><path d="M4 5.2v5.6M5.6 4.5C9 4.5 10.5 6 10.5 8" fill="none" stroke="currentColor" stroke-width="1.3"/>',
  check: '<circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" stroke-width="1.3"/><path d="M5.2 8.2l2 2 3.6-4" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>',
  comment: '<path d="M2 3h12v8H8l-3 2.5V11H2z" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/>',
  ext: '<path d="M5 11l6-6M6.5 5H11v4.5" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>',
};
const icon = (name, cls = '') => `<svg class="rs-ico ico-${name} ${cls}" viewBox="0 0 16 16" width="13" height="13" aria-hidden="true">${ICONS[name] || ''}</svg>`;

/** A link that opens the folder/file/PR on GitHub. */
function ghLink(href, inner, cls = '') {
  return href ? `<a class="gh-link ${cls}" href="${esc(href)}" target="_blank" rel="noopener noreferrer">${inner}${icon('ext', 'ext')}</a>` : inner;
}

function ago(ms) {
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.round(s / 60);
  return m < 60 ? `${m}m` : `${Math.round(m / 60)}h`;
}

function ensureRepo(full, info = {}) {
  let rep = state.repos.get(full);
  if (!rep) {
    rep = { full, short: String(full).split('/').pop(), workspaceId: '', slug: '', web: '', branch: '', items: [], lastAt: 0, path: '', folders: null, foldersAt: 0, loading: false };
    state.repos.set(full, rep);
  }
  for (const [k, v] of Object.entries(info)) if (v && !rep[k]) rep[k] = v;
  return rep;
}

/** One row for the repo's GitHub log; links are resolved when drawn (the host and branch may load later). */
function repoItem(ev) {
  const m = ev.meta || {};
  const at = Date.parse(ev.created_at || '') || Date.now();
  const url = typeof m.url === 'string' && /^https?:\/\//.test(m.url) ? m.url : '';
  switch (ev.tool) {
    case 'ai_github_review':
      return { at, icon: 'pr', text: `Reviewed #${m.number}${m.title ? ` ${m.title}` : ''}`, sub: `${m.comments || 0} comment${m.comments === 1 ? '' : 's'} · ${m.findings || 0} finding${m.findings === 1 ? '' : 's'}`, kind: 'pull', number: m.number, url };
    case 'ai_github_scan':
      return { at, icon: 'file', text: `Audited ${stripLine(m.path)}`, kind: 'file', path: m.path };
    case 'ai_github_finding': {
      const n = (m.files || []).length;
      return { at, icon: 'check', text: `Swept ${n || ''} file${n === 1 ? '' : 's'}`.replace('  ', ' '), sub: `${m.found || 0} finding${m.found === 1 ? '' : 's'} · ${m.opened || 0} issue${m.opened === 1 ? '' : 's'}` };
    }
    case 'ai_github_readme':
      return { at, icon: 'file', text: `README: ${m.note || 'checked'}`, sub: m.after ? `score ${m.score} → ${m.after}` : m.score !== undefined ? `score ${m.score}` : '', kind: 'file', path: m.path, url };
    case 'ai_github_recheck':
      return { at, icon: 'check', text: `Checked ${m.checked || 0} finding${m.checked === 1 ? '' : 's'}`, sub: `${m.real || 0} real · ${m.rejected || 0} set aside` };
    case 'ai_github_issue':
      return { at, icon: 'issue', text: String(ev.summary || 'Opened an issue').replace(/^Opened issue on [^:]+:\s*/, 'Opened issue: '), url };
    case 'ai_github_fix':
      return { at, icon: 'merge', text: `Opened fix PR on #${m.number}`, url };
    case 'ai_github_handoff':
      return { at, icon: 'comment', text: `Handed off issue #${m.number}`, url };
    case 'ai_github_research':
      return { at, icon: 'eye', text: `Researched ${m.path || 'the repo'}`, sub: `${m.found || 0} idea${m.found === 1 ? '' : 's'} · ${m.opened || 0} issue${m.opened === 1 ? '' : 's'}`, kind: String(m.path || '').endsWith('/') ? 'dir' : 'file', path: m.path };
    case 'ai_tool':
      return {
        at,
        icon: 'eye',
        text:
          m.tool === 'read_repo_file'
            ? `Read ${stripLine(m.path)}`
            : m.tool === 'list_repo_files'
              ? `Listed ${m.path || '/'}`
              : m.tool === 'search_memories'
                ? 'Searched memories'
                : m.tool === 'search_web'
                  ? 'Searched the web'
                  : m.tool === 'read_web_page'
                    ? 'Read a web page'
                    : `Used ${m.tool || 'a tool'}`,
        kind: m.tool === 'read_repo_file' ? 'file' : m.tool === 'list_repo_files' ? 'dir' : '',
        path: m.path,
        quiet: true,
      };
    default:
      return { at, icon: 'file', text: String(ev.summary || ev.tool) };
  }
}

const stripLine = (p) => String(p || '').replace(/:\d+$/, '');

/** Remember a repo event (history on connect and live events both come through here). */
function noteRepoEvent(ev) {
  if (!isGithubEvent(ev)) return;
  const rep = ensureRepo(ev.meta.repo, { slug: ev.workspace_slug, workspaceId: ev.workspace_id });
  const item = repoItem(ev);
  if (rep.items.some((x) => x.at === item.at && x.text === item.text)) return; // history replay
  rep.items = [item, ...rep.items].sort((a, b) => b.at - a.at).slice(0, 6);
  const newest = item.at >= rep.lastAt;
  rep.lastAt = Math.max(rep.lastAt, item.at);
  const path = ev.tool === 'ai_tool' && ev.meta.tool === 'list_repo_files' ? `${ev.meta.path || ''}/x` : ev.meta.path || (Array.isArray(ev.meta.files) ? ev.meta.files[0] : '');
  if (path && newest) rep.path = path;
}

const runningFor = (full) => [...state.llm.values()].find((c) => c.repo === full) || null;
const repoActive = (rep) => Boolean(runningFor(rep.full)) || Date.now() - rep.lastAt < ACTIVE_MS;

/** Every enabled repo of the projects in view gets its map, before anything has happened in it. */
async function loadRepos() {
  const sel = state.selectedWorkspace || 'all';
  const list = sel === 'all' ? state.workspaces : state.workspaces.filter((w) => w.slug === sel);
  await Promise.all(
    list.map(async (w) => {
      try {
        const gh = await api(`/api/v1/workspaces/${encodeURIComponent(w.slug)}/github`);
        for (const r of gh.repos || []) if (r.enabled) ensureRepo(r.full_name, { slug: w.slug, workspaceId: w.id, branch: r.default_branch });
      } catch {
        /* GitHub is optional */
      }
    }),
  );
  renderRepoMaps();
}

async function refreshFolders(rep) {
  if (rep.loading || !rep.slug || Date.now() - rep.foldersAt < FOLDERS_REFRESH_MS) return;
  rep.loading = true;
  rep.foldersAt = Date.now(); // also throttles retries after a failure
  try {
    const data = await api(`/api/v1/workspaces/${encodeURIComponent(rep.slug)}/github/folders?repo=${encodeURIComponent(rep.full)}`);
    rep.folders = data;
    rep.web = data.web_url || rep.web;
    rep.branch = data.branch || rep.branch;
    renderRepoMaps();
  } catch {
    /* the log rows still work without the map */
  } finally {
    rep.loading = false;
  }
}

const repoEls = new Map(); // owner/name -> strip element

/** The strip's markup: header, treemap with the working folder lit, and the GitHub log rows. */
function repoMapHtml(rep, active) {
  const urls = githubUrls(rep.web, rep.full, rep.branch);
  const run = runningFor(rep.full);
  const here = active && rep.path ? topFolder(rep.path) : '';
  const file = active && rep.path ? baseName(rep.path) : '';
  const f = rep.folders;
  const blocks = f ? layoutTreemap(f.folders || [], { w: MAP_W, h: MAP_H }) : [];
  const map = blocks
    .map((b) => {
      const isHere = here && b.path === here;
      const label = b.path === '(root)' ? b.path : `${b.path}/`;
      const style = `left:${((b.x / MAP_W) * 100).toFixed(2)}%;top:${((b.y / MAP_H) * 100).toFixed(2)}%;width:${((b.w / MAP_W) * 100).toFixed(2)}%;height:${((b.h / MAP_H) * 100).toFixed(2)}%`;
      const inner = `<span class="fill" style="height:${b.pct}%"></span>${isHere && file ? `<span class="chip">${esc(file)}</span>` : ''}<span class="t"><span>${esc(label)}</span><span>${b.pct}%</span></span>`;
      return b.merged
        ? `<span class="rs-blk" style="${style}" title="${b.pct}% swept">${inner}</span>`
        : `<a class="rs-blk gh-link${isHere ? ' here' : ''}" data-folder="${esc(b.path)}" href="${esc(urls.tree(b.path))}" target="_blank" rel="noopener noreferrer" style="${style}" title="${esc(label)} · ${b.pct}% swept">${inner}</a>`;
    })
    .join('');
  const rows = [];
  if (run) {
    const target = run.path ? ghLink(urls.blob(run.path), `<code>${esc(run.path)}</code>`) : '';
    rows.push(`<li class="live">${icon('eye')}<i class="rs-mark"></i><span class="rs-tx">${esc(run.task)} ${target}<small>${esc(modelName(run.model, run.host, run.kind))}${run.effort ? ` · ${esc(run.effort)}` : ''} · <span class="rs-secs" data-start="${Date.parse(run.started_at) || Date.now()}">0</span> s</small></span><time>now</time></li>`);
  }
  for (const [i, it] of rep.items.slice(0, run ? 2 : 3).entries()) {
    const href = it.url || (it.kind === 'file' && it.path ? urls.blob(it.path) : it.kind === 'dir' ? urls.tree(it.path) : it.kind === 'pull' && it.number ? urls.pull(it.number) : '');
    const live = !run && i === 0 && active;
    rows.push(`<li class="${live ? 'live' : it.quiet ? 'quiet' : ''}">${icon(it.icon)}${live ? '<i class="rs-mark"></i>' : ''}<span class="rs-tx">${ghLink(href, esc(it.text))}${it.sub ? `<small>${esc(it.sub)}</small>` : ''}</span><time data-at="${it.at}">${ago(it.at)}</time></li>`);
  }
  const sweep = f ? `sweep ${f.files ? Math.round((f.audited / f.files) * 100) : 0}% · ${f.audited}/${f.files}` : '';
  return `<div class="rs-head">${icon('github')}${ghLink(urls.repo, esc(rep.short))}<span class="rs-sweep">${sweep}</span></div>
    ${f ? `<div class="rs-map">${map}</div>` : ''}
    <ul class="rs-log">${rows.join('')}</ul>`;
}

/** Create/update the maps. Active repos sort first; re-draws a strip only when what it shows changed. */
function renderRepoMaps() {
  const host = $('tvRepoCards');
  if (!host) return;
  const live = new Set();
  const ordered = [...state.repos.values()].sort((a, b) => {
    const ar = Number(Boolean(runningFor(a.full))) * 2 + Number(repoActive(a));
    const br = Number(Boolean(runningFor(b.full))) * 2 + Number(repoActive(b));
    return br - ar || (b.lastAt || 0) - (a.lastAt || 0) || a.short.localeCompare(b.short);
  });
  for (const rep of ordered) {
    if (!rep.folders && !rep.items.length) {
      refreshFolders(rep);
      continue; // nothing to show yet
    }
    live.add(rep.full);
    const active = repoActive(rep);
    const run = runningFor(rep.full);
    const sig = JSON.stringify([active, run?.id, run?.path, rep.path, rep.web, rep.branch, rep.items.slice(0, 3).map((i) => [i.at, i.text]), rep.folders?.folders?.map((d) => [d.path, d.audited]), rep.folders?.audited]);
    let el = repoEls.get(rep.full);
    if (!el) {
      el = document.createElement('div');
      el.className = 'rs-strip';
      host.appendChild(el);
      repoEls.set(rep.full, el);
    } else {
      host.appendChild(el);
    }
    if (el.dataset.sig !== sig) {
      el.dataset.sig = sig;
      el.innerHTML = repoMapHtml(rep, active);
    }
    el.classList.toggle('active', active);
    for (const t of el.querySelectorAll('time[data-at]')) t.textContent = ago(Number(t.dataset.at));
    for (const s of el.querySelectorAll('.rs-secs')) s.textContent = Math.max(0, Math.floor((Date.now() - Number(s.dataset.start)) / 1000));
    refreshFolders(rep);
  }
  for (const [full, el] of repoEls) {
    if (live.has(full)) continue;
    el.remove();
    repoEls.delete(full);
  }
  placeRepoMaps();
}

const linkEls = new Map(); // owner/name -> { flow, glow, flow2, glow2, dot }
const SVGNS = 'http://www.w3.org/2000/svg';
function linkSet(full) {
  let set = linkEls.get(full);
  if (set) return set;
  const svg = $('tvRepoLinks');
  const g = document.createElementNS(SVGNS, 'g');
  const mk = (tag, attrs) => {
    const e = document.createElementNS(SVGNS, tag);
    for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
    g.appendChild(e);
    return e;
  };
  const line = { fill: 'none', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' };
  set = {
    g,
    glow: mk('path', { ...line, stroke: 'rgba(56,189,248,.25)', 'stroke-width': 3 }),
    flow: mk('path', { ...line, stroke: '#38bdf8', 'stroke-width': 1.4, class: 'rs-flow' }),
    glow2: mk('path', { ...line, stroke: 'rgba(56,189,248,.25)', 'stroke-width': 3 }),
    flow2: mk('path', { ...line, stroke: '#38bdf8', 'stroke-width': 1.4, class: 'rs-flow' }),
    dot: mk('circle', { r: 3.2, fill: '#38bdf8' }),
  };
  svg.appendChild(g);
  linkEls.set(full, set);
  return set;
}

/** Beside the memory ring, outside its disc, inside the project's cell and clear of the log; then the two dotted connector lines. */
function placeRepoMaps() {
  const g = state.graphView;
  if (!g) return;
  const logEl = $('tvLog');
  const logBox = logEl ? logEl.getBoundingClientRect() : null;
  const topInset = $('tvMapScreen').querySelector('.tv-topbar')?.getBoundingClientRect().bottom || 0;
  for (const [full, el] of repoEls) {
    const rep = state.repos.get(full);
    if (!rep) continue;
    const hub = g.getNodeScreenPos(`ws:${rep.workspaceId}`);
    const node = g.getNodeScreenPos(`repo:${rep.workspaceId}:${rep.short.toLowerCase()}`) || hub;
    if (!hub) {
      el.style.visibility = 'hidden';
      continue;
    }
    el.style.visibility = '';
    const cell = g.getCellScreenRect(rep.workspaceId) || { x: 0, y: topInset, w: window.innerWidth, h: window.innerHeight - topInset };
    const w = el.offsetWidth || MAP_W;
    const h = el.offsetHeight || 240;
    const margin = 12;
    const reach = Math.max(g.getClusterScreenRadius(rep.workspaceId), 120) + 16;
    const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
    const y = clamp(hub.y - 160, cell.y + 70, cell.y + cell.h - h - margin);
    const spots = [clamp(hub.x + reach, cell.x + margin, cell.x + cell.w - w - margin), clamp(hub.x - reach - w, cell.x + margin, cell.x + cell.w - w - margin)];
    const hits = (x) => logBox && x < logBox.right && x + w > logBox.left && y < logBox.bottom && y + h > logBox.top;
    const x = hits(spots[0]) && !hits(spots[1]) ? spots[1] : spots[0];
    const tx = `translate(${Math.round(x)}px, ${Math.round(y)}px)`;
    if (el.dataset.tx !== tx) {
      el.dataset.tx = tx;
      el.style.transform = tx;
    }

    const set = linkSet(full);
    const marker = el.classList.contains('active') ? el.querySelector('.rs-mark') : null;
    if (!marker || !node) {
      if (set.vis1 !== false) {
        set.vis1 = false;
        set.g.style.display = 'none';
      }
      continue;
    }
    if (set.vis1 !== true) {
      set.vis1 = true;
      set.g.style.display = '';
    }
    const m = marker.getBoundingClientRect();
    const mx = m.left + m.width / 2;
    const my = m.top + m.height / 2;
    const d1 = `M ${node.x + node.radius + 2} ${node.y - 5} L ${mx} ${my}`;
    if (set.d1 !== d1) {
      set.d1 = d1;
      set.glow.setAttribute('d', d1);
      set.flow.setAttribute('d', d1);
    }
    const blk = el.querySelector('.rs-blk.here');
    const map = el.querySelector('.rs-map');
    if (blk && map) {
      const mr = map.getBoundingClientRect();
      const b = blk.getBoundingClientRect();
      const left = b.left + b.width / 2 < mr.left + mr.width / 2;
      const gx = left ? mr.left - 8 : mr.right + 8;
      const chan = mr.bottom + 10;
      const ty = b.top + b.height / 2;
      const ex = left ? b.left : b.right;
      const d2 = `M ${mx} ${my} L ${mx} ${chan} L ${gx} ${chan} L ${gx} ${ty} L ${ex} ${ty}`;
      if (set.d2 !== d2) {
        set.d2 = d2;
        set.glow2.setAttribute('d', d2);
        set.flow2.setAttribute('d', d2);
      }
      if (set.cx !== ex) {
        set.cx = ex;
        set.dot.setAttribute('cx', ex);
      }
      if (set.cy !== ty) {
        set.cy = ty;
        set.dot.setAttribute('cy', ty);
      }
      if (set.vis2 !== true) {
        set.vis2 = true;
        set.glow2.style.display = set.flow2.style.display = set.dot.style.display = '';
      }
    } else if (set.vis2 !== false) {
      set.vis2 = false;
      set.glow2.style.display = set.flow2.style.display = set.dot.style.display = 'none';
    }
  }
  for (const [full, set] of linkEls) {
    if (repoEls.has(full)) continue;
    set.g.remove();
    linkEls.delete(full);
  }
}

setInterval(() => {
  if (state.repos.size) {
    let activeChanged = false;
    const nowMs = Date.now();
    for (const [full, el] of repoEls) {
      const rep = state.repos.get(full);
      if (rep && el.classList.contains('active') !== repoActive(rep)) activeChanged = true;
      for (const t of el.querySelectorAll('time[data-at]')) t.textContent = ago(Number(t.dataset.at));
      for (const s of el.querySelectorAll('.rs-secs')) s.textContent = Math.max(0, Math.floor((nowMs - Number(s.dataset.start)) / 1000));
    }
    if (activeChanged) renderRepoMaps();
  }
  if (live.size) {
    const now = Date.now();
    for (const entry of live.values()) {
      const el = entry.el.querySelector('.elapsed');
      if (el) el.textContent = `${Math.max(0, Math.floor((now - entry.startedAt) / 1000))}s`;
    }
  }
}, 1000);

function renderFeed() {
  placeLog();
  renderLog();
}

window.addEventListener('resize', () =>
  requestAnimationFrame(() => {
    syncTopInset();
    placeLog();
  }),
);

/** History makes the cells sort by real recent activity right away. */
function seedActivity(events) {
  const g = state.graphView;
  if (!g?.activity) return;
  for (const ev of events) {
    const t = Date.parse(ev.created_at || '');
    if (ev.workspace_id && Number.isFinite(t) && t > (g.activity.get(ev.workspace_id) || 0)) g.activity.set(ev.workspace_id, t);
  }
  g.refreshCells?.();
  if (g.cellMode) g.computeCells();
}

/**
 * After a dropped connection the browser reconnects by itself, but any answer other than 200 (a proxy's
 * 502 during a deploy, a 401 once the session has expired) closes the stream for good. Then this takes over.
 */
function reconnectLater() {
  clearTimeout(state.reconnectTimer);
  state.reconnectTimer = setTimeout(async () => {
    try {
      const status = await api('/api/v1/auth/status');
      if (status.authenticated) return connectStream();
      state.liveSource?.close();
      state.liveSource = null;
      if (EMBED) return tellHub({ type: 'trail-signed-out' });
      await startPairingFlow(status.oidc);
    } catch {
      state.reconnectAttempt++;
      reconnectLater();
    }
  }, retryDelay(state.reconnectAttempt));
}

function connectStream() {
  clearTimeout(state.reconnectTimer);
  if (state.liveSource) {
    state.liveSource.close();
    state.liveSource = null;
  }
  const ws = state.selectedWorkspace || 'all';
  setLiveStatus(false, 'CONNECTING');

  // A new stream starts from what the server says is running.
  state.llm = new Map();
  state.llmLog = [];
  state.repos = new Map();
  for (const el of repoEls.values()) el.remove();
  repoEls.clear();
  for (const set of linkEls.values()) set.g.remove();
  linkEls.clear();
  loadRepos();
  const es = new EventSource(`/api/v1/live/stream?workspace=${encodeURIComponent(ws)}${state.verbose ? '&verbose=1' : ''}`);
  state.liveSource = es;

  es.addEventListener('open', () => {
    const wasReconnect = state.reconnectAttempt > 0;
    state.reconnectAttempt = 0;
    setLiveStatus(true, 'LIVE');
    if (wasReconnect) {
      loadGraph().catch(() => {});
    }
  });

  es.addEventListener('error', () => {
    state.reconnectAttempt++;
    setLiveStatus(false, 'RECONNECTING');
    if (es === state.liveSource && es.readyState === EventSource.CLOSED) reconnectLater();
  });

  es.addEventListener('hello', (msg) => {
    setLiveStatus(true, 'LIVE');
    try {
      const data = JSON.parse(msg.data);
      state.events = data.history || [];
      for (const ev of [...state.events].reverse()) noteRepoEvent(ev);
      state.llm = new Map((data.llm_active || []).map((c) => [c.id, c]));
      state.graphView?.llmReset(data.llm_active || []);
      liveReset(data.llm_active || []);
      renderLlmPill();
      renderFeed();
      seedActivity(state.events);
    } catch {
      /* ignore */
    }
  });

  es.addEventListener('llm_start', (msg) => {
    try {
      const call = JSON.parse(msg.data);
      state.llm.set(call.id, call);
      state.graphView?.llmStart(call);
      renderLlmPill();
      liveUpdate(call);
      if (call.repo) renderRepoMaps();
    } catch {
      /* ignore */
    }
  });

  es.addEventListener('llm_delta', (msg) => {
    try {
      const delta = JSON.parse(msg.data);
      const call = state.llm.get(delta.id);
      if (!call) return;
      Object.assign(call, delta);
      liveUpdate(call);
    } catch {
      /* ignore */
    }
  });

  es.addEventListener('llm_end', (msg) => {
    try {
      const call = JSON.parse(msg.data);
      const started = state.llm.get(call.id);
      state.llm.delete(call.id);
      liveDone(call.id);
      state.graphView?.llmEnd(call);
      if (call.kind === 'chat') {
        // The end event carries the answer; the question came with the start.
        state.llmLog.unshift({ ...call, prompt_excerpt: started?.prompt_excerpt || '', endedAt: Date.now() });
        state.llmLog.length = Math.min(state.llmLog.length, 30);
        if (call.ok && call.tokens_per_s) state.llmTps = call.tokens_per_s;
        renderFeed();
      }
      renderLlmPill();
      if (call.repo) renderRepoMaps();
    } catch {
      /* ignore */
    }
  });

  es.addEventListener('memory_event', async (msg) => {
    setLiveStatus(true, 'LIVE');
    try {
      const ev = JSON.parse(msg.data);
      state.events = [ev, ...state.events.filter((x) => x.id !== ev.id)].slice(0, 40);
      noteRepoEvent(ev);
      renderFeed();
      renderRepoMaps();
      if (String(ev.tool || '').startsWith('ai_')) queueAiRefresh();
      if (ev.meta?.graphChanged) scheduleGraphReload();
      state.graphView.triggerLiveEvent(ev);
      if (ev.tool !== 'ai_working' && !isGithubEvent(ev)) showCallout(ev);
    } catch {
      /* ignore */
    }
  });
}

async function startLiveMap() {
  $('tvAuthScreen').hidden = true;
  $('tvMapScreen').hidden = false;

  const { workspaces } = await api('/api/v1/workspaces');
  state.workspaces = workspaces || [];

  const hashParams = new URLSearchParams(window.location.hash.replace(/^#/, ''));
  const queryParams = new URLSearchParams(window.location.search);
  const requested = hashParams.get('w') || queryParams.get('w');
  let saved = '';
  try {
    saved = localStorage.getItem(STORAGE_KEY_WS) || '';
  } catch {
    /* ignore */
  }
  state.selectedWorkspace = requested || saved || state.workspaces[0]?.slug || 'all';
  populateProjectDropdown();

  if (!state.graphView) {
    state.graphView = new MemoryGraphView($('tvGraphCanvas'), {
      onSelect: (node) => {
        // focusNode() reports back through onSelect: do not focus again from inside it (stack overflow).
        if (focusing) return;
        if (EMBED) tellHub({ type: 'trail-select', id: node?.id || null });
        if (!node) return;
        focusing = true;
        try {
          state.graphView.focusNode(node.id);
        } finally {
          focusing = false;
        }
      },
    });
    state.graphView.setTvDisplayMode(true);
    state.graphView.onFrame = (geometryChanged = true) => {
      followCallout();
      if (geometryChanged) placeRepoMaps();
    };
    state.graphView.setLayout('constellation');
    state.graphView.setAutoFollow(true);
    $('tvAutoFollowBtn').classList.add('active');
    $('tvAutoFollowBtn').textContent = 'Auto-Follow: ON';
    $('tvLayoutBtn').textContent = 'Layout: Constellation';
  }

  await loadGraph();
  syncTopInset();
  connectStream();
  refreshAiPanel();
  setTimeout(() => state.graphView.fitToScreen(), 240);

  // Keep clock & relative timestamps fresh on long-running TV displays
  updateClock();
  if (!startLiveMap._timersStarted) {
    startLiveMap._timersStarted = true;
    setInterval(updateClock, 10000);
    setInterval(() => {
      if (state.events.length) renderFeed();
    }, 15000);
    setInterval(refreshAiPanel, 15000);
    setInterval(() => {
      state.graphView?.refreshCells?.();
      placeLog();
    }, 15000);
  }
}

function updateClock() {
  const now = new Date();
  const hh = String(now.getHours()).padStart(2, '0');
  const mm = String(now.getMinutes()).padStart(2, '0');
  $('tvClock').textContent = `${hh}:${mm}`;
}

$('tvProjectSelect').addEventListener('change', async (e) => {
  state.selectedWorkspace = e.target.value || 'all';
  try {
    localStorage.setItem(STORAGE_KEY_WS, state.selectedWorkspace);
  } catch {
    /* ignore */
  }
  await loadGraph();
  connectStream();
  setTimeout(() => state.graphView.fitToScreen(), 220);
});

$('tvAutoFollowBtn').addEventListener('click', () => {
  state.autoFollow = !state.autoFollow;
  state.graphView?.setAutoFollow(state.autoFollow);
  $('tvAutoFollowBtn').classList.toggle('active', state.autoFollow);
  $('tvAutoFollowBtn').textContent = `Auto-Follow: ${state.autoFollow ? 'ON' : 'OFF'}`;
});

$('tvLayoutBtn').addEventListener('click', () => {
  if (!state.graphView) return;
  const next = state.graphView.layout === 'constellation' ? 'orbit' : 'constellation';
  state.graphView.setLayout(next);
  $('tvLayoutBtn').textContent = `Layout: ${next === 'orbit' ? 'Orbit' : 'Constellation'}`;
});

function syncVerboseButton() {
  $('tvVerboseBtn').classList.toggle('active', state.verbose);
  $('tvVerboseBtn').textContent = `Verbose: ${state.verbose ? 'ON' : 'OFF'}`;
}

$('tvVerboseBtn').addEventListener('click', () => {
  state.verbose = !state.verbose;
  try {
    localStorage.setItem(STORAGE_KEY_VERBOSE, state.verbose ? '1' : '0');
  } catch {
    /* ignore */
  }
  syncVerboseButton();
  connectStream(); // excerpts only flow on a verbose stream
  renderFeed();
});
syncVerboseButton();

const controlsBtn = $('tvControlsBtn');
const controlsPopover = $('tvControlsPopover');
function setControlsOpen(open) {
  if (!controlsBtn || !controlsPopover) return;
  controlsPopover.hidden = !open;
  controlsBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
}
controlsBtn?.addEventListener('click', (e) => {
  e.stopPropagation();
  setControlsOpen(controlsPopover.hidden);
});
document.addEventListener('click', (e) => {
  if (controlsPopover && !controlsPopover.hidden && !controlsPopover.contains(e.target) && e.target !== controlsBtn) {
    setControlsOpen(false);
  }
});
window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && controlsPopover && !controlsPopover.hidden) {
    setControlsOpen(false);
    controlsBtn?.focus();
  }
});

$('tvFitBtn').addEventListener('click', () => state.graphView?.fitToScreen());

$('tvPulseBtn').addEventListener('click', async () => {
  const ws =
    state.selectedWorkspace === 'all'
      ? state.workspaces[0]?.slug
      : state.selectedWorkspace;
  if (!ws) return;
  try {
    await api('/api/v1/live/events', {
      method: 'POST',
      body: {
        workspace: ws,
        tool: 'test_pulse',
      },
    });
  } catch {
    /* ignore */
  }
});

// D-pad convenience: Menu / F5 refits, 'p' focuses project dropdown
window.addEventListener('keydown', (e) => {
  if (e.key === 'p' && document.activeElement?.tagName !== 'INPUT') {
    $('tvProjectSelect')?.focus();
  }
});

if (EMBED) {
  window.addEventListener('message', (e) => {
    if (e.source !== window.parent || e.origin !== window.location.origin) return;
    if (e.data?.type === 'trail-reload' && state.graphView) loadGraph().catch(() => {});
  });
  window.addEventListener('keydown', (e) => {
    if (!(e.ctrlKey || e.metaKey) || e.key.toLowerCase() !== 'k') return;
    e.preventDefault();
    tellHub({ type: 'trail-find' });
  });
}

async function boot() {
  await exchangeHashTokenIfPresent();
  const status = await api('/api/v1/auth/status');
  if (!status.authenticated) {
    if (EMBED) return tellHub({ type: 'trail-signed-out' });
    await startPairingFlow(status.oidc);
    return;
  }
  await startLiveMap();
}

function start() {
  return boot().catch((err) => {
    console.error(err);
    if (EMBED) return tellHub({ type: 'trail-failed' });
    waitForHub(err);
  });
}

start();

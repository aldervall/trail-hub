import { MemoryGraphView } from './graph.js?v=20261130b';

const STORAGE_KEY_WS = 'trail_tv_project';
const STORAGE_KEY_VERBOSE = 'trail_tv_verbose';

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
  verbose: false,
  llm: new Map(), // model calls running right now (llm id -> llm_start)
  llmLog: [], // finished chat calls, newest first, for the log
  llmTps: 0,
};

try {
  state.verbose = localStorage.getItem(STORAGE_KEY_VERBOSE) === '1';
} catch {
  /* ignore */
}

const $ = (id) => document.getElementById(id);

function esc(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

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

// ── Local AI panel ───────────────────────────────────────────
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

/** Top bar: what the local AI has actually done, all time. */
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
  el.innerHTML = `<span class="tv-ai-label${working ? ' working' : ''}"><i aria-hidden="true"></i>Local AI</span>${parts.join('<span class="sep">·</span>')}`;
  el.hidden = false;
}

function renderAiPanel(data) {
  renderAiStats(data);
  syncTopInset();
  const el = $('tvLogStatus');
  if (!data || (!data.enabled?.embeddings && !data.enabled?.curation)) {
    el.textContent = '';
    return;
  }
  const w = data.worker || {};
  const working = Boolean(w.running || w.current);
  const failing = !working && Number(w.consecutiveFailures || 0) > 0;
  const model = w.lastProvider?.model || data.models?.chat || 'local model';
  const phase = { embedding: 'embedding', linking: 'linking', curating: 'curating', reviewing: 'reviewing GitHub for', sweeping: 'sweeping files in' }[w.current?.phase] || 'working on';
  const now = working
    ? `${phase} ${w.current?.workspace || 'projects'}`
    : failing
      ? `retrying ${formatUntil(w.nextRunAt)}`
      : `idle · next pass ${formatUntil(w.nextRunAt) || 'soon'}`;
  const pending = data.suggestions?.pending ? ` · ${data.suggestions.pending} to review` : '';
  el.classList.toggle('working', working);
  el.classList.toggle('failing', failing);
  el.textContent = `LOCAL AI · ${model} · ${now}${pending}`;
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
  if (w) {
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
    $('tvPairCode').textContent = 'OFFLINE';
    $('tvPairStatus').textContent = err.message || 'Could not reach server';
  }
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

const AI_ACTOR = /^local ai$/i;

function clockTime(iso) {
  const d = new Date(iso || Date.now());
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
}

/** One log line: who did what to which file, in which project. */
function describeEvent(ev) {
  const meta = ev.meta || {};
  const isAi = AI_ACTOR.test(ev.actor_name || '') || String(ev.tool || '').startsWith('ai_');
  let action = String(ev.summary || ev.query || toolLabel(ev).toLowerCase()).replace(/^Local AI\s+/i, '');
  if (ev.workspace_slug) action = action.replace(new RegExp(`\\s+(—|in|for)\\s+${ev.workspace_name || ev.workspace_slug}$`, 'i'), '');
  const files = [meta.path, ...(Array.isArray(meta.files) ? meta.files : []), meta.file].filter(Boolean);
  const file = files.find((f) => !action.includes(String(f))) || '';
  return {
    time: clockTime(ev.created_at),
    actor: isAi ? 'Local AI' : ev.actor_name || 'Agent',
    kind: isAi ? 'ai' : ev.tool === 'check_diff' && Number(meta.conflicts || 0) > 0 ? 'conflict' : 'agent',
    action,
    file: file ? String(file) : '',
    title: meta.title && !action.includes(meta.title) ? meta.title : '',
    project: ev.workspace_slug || ev.workspace_name || '',
  };
}

/** Events and finished model calls in one stream, newest first. */
function logItems() {
  const items = state.events.map((ev) => ({ at: Date.parse(ev.created_at || '') || 0, ev }));
  for (const call of state.llmLog) items.push({ at: call.endedAt, call });
  return items.sort((a, b) => b.at - a.at);
}

/** One model run: what ran, for which task, how long, and (verbose) what went in and out. */
function llmLine(call, opacity) {
  const secs = `${(Number(call.ms || 0) / 1000).toFixed(1)} s`;
  const outcome = call.ok
    ? `${call.output_tokens ? `${call.output_tokens} tok · ` : ''}${secs}${call.tokens_per_s ? ` · ${call.tokens_per_s} tok/s` : ''}${call.fallback ? ' · fallback' : ''}`
    : `failed after ${secs}: ${call.error || 'error'}`;
  const effort = call.effort ? ` · ${call.effort}` : '';
  const extra = state.verbose
    ? `${call.prompt_excerpt ? `<div class="ex"><span>prompt</span> ${esc(call.prompt_excerpt)}</div>` : ''}${
        call.response_excerpt ? `<div class="ex reply"><span>model</span> ${esc(call.response_excerpt)}</div>` : ''
      }`
    : '';
  return `<li class="tv-log-line llm ${call.ok ? 'ok' : 'err'}" style="opacity:${opacity.toFixed(2)}">
        <div class="head"><span class="t">${esc(clockTime(new Date(call.endedAt).toISOString()))}</span><span class="who">${esc(call.model)}${esc(effort)}</span><span class="where">${esc(call.workspace_slug || '')}</span></div>
        <div class="what">${esc(call.task)} → ${esc(outcome)}</div>${extra}
      </li>`;
}

function renderLog() {
  const column = $('tvLog').classList.contains('column');
  $('tvLog').classList.toggle('verbose', state.verbose);
  const max = (column ? 8 : 6) + (state.verbose ? 2 : 0);
  const lines = logItems().slice(0, max).reverse(); // newest at the bottom
  const total = lines.length;
  const fade = column ? 0.11 : 0.14;
  $('tvLogLines').innerHTML = lines
    .map((item, i) => {
      const age = total - 1 - i; // 0 = newest
      const opacity = Math.max(0.1, 1 - age * fade);
      if (item.call) return llmLine(item.call, opacity);
      const d = describeEvent(item.ev);
      return `<li class="tv-log-line ${d.kind}" style="opacity:${opacity.toFixed(2)}">
        <div class="head"><span class="t">${esc(d.time)}</span><span class="who">${esc(d.actor)}</span><span class="where">${esc(d.project)}</span></div>
        <div class="what">${esc(d.action)}${d.title ? ` <q>${esc(d.title)}</q>` : ''}${d.file ? ` <code>${esc(d.file)}</code>` : ''}</div>
      </li>`;
    })
    .join('');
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
    ? `OLLAMA · ${running.length} in flight · ${running[0].model}`
    : `OLLAMA · idle · last ${state.llmTps} tok/s`;
  el.hidden = false;
  syncTopInset();
}

/** Cells start right under the top bar, whose height changes when it wraps on narrow screens. */
function syncTopInset() {
  const bar = document.querySelector('.tv-topbar');
  if (bar && state.graphView?.setTopInset) state.graphView.setTopInset(bar.getBoundingClientRect().bottom + 4);
}

/** With the project grid, the log text flows freely over the projects along the right edge. */
function placeLog() {
  const el = $('tvLog');
  const slot = state.graphView?.getLogSlotRect?.();
  const column = Boolean(slot);
  const changed = el.classList.contains('column') !== column;
  el.classList.toggle('column', column);
  el.style.width = column ? `${slot.w}px` : '';
  if (changed) renderLog();
}

/** Faint background ticker with the raw detail behind every event. */
function renderBgLog() {
  const rows = state.events.slice(0, 48).map((ev) => {
    const m = ev.meta || {};
    const detail = [
      m.repo && `repo=${m.repo}`,
      m.path && `path=${m.path}`,
      Array.isArray(m.files) && m.files.length && `files=${m.files.slice(0, 3).join(',')}`,
      m.tool && `tool=${m.tool}`,
      m.ms && `${m.ms}ms`,
      m.indexed && `indexed=${m.indexed}`,
      m.model && `model=${m.model}`,
      m.findings !== undefined && `findings=${m.findings}`,
      ev.query && `q="${String(ev.query).slice(0, 60)}"`,
      Array.isArray(ev.node_ids) && ev.node_ids.length && `nodes=${ev.node_ids.length}`,
    ]
      .filter(Boolean)
      .join('  ');
    return `${clockTime(ev.created_at)}  ${ev.workspace_slug || ''}  ${ev.tool}  ${ev.actor_name || ''}  ${detail}`;
  });
  $('tvBgLog').textContent = rows.join('\n');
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

function renderFeed() {
  placeLog();
  renderLog();
  renderBgLog();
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

function connectStream() {
  if (state.liveSource) {
    state.liveSource.close();
    state.liveSource = null;
  }
  const ws = state.selectedWorkspace || 'all';
  setLiveStatus(false, 'CONNECTING');

  // A new stream starts from what the server says is running.
  state.llm = new Map();
  state.llmLog = [];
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
  });

  es.addEventListener('hello', (msg) => {
    setLiveStatus(true, 'LIVE');
    try {
      const data = JSON.parse(msg.data);
      state.events = data.history || [];
      state.llm = new Map((data.llm_active || []).map((c) => [c.id, c]));
      state.graphView?.llmReset(data.llm_active || []);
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
    } catch {
      /* ignore */
    }
  });

  es.addEventListener('llm_end', (msg) => {
    try {
      const call = JSON.parse(msg.data);
      const started = state.llm.get(call.id);
      state.llm.delete(call.id);
      state.graphView?.llmEnd(call);
      if (call.kind === 'chat') {
        // The end event carries the answer; the question came with the start.
        state.llmLog.unshift({ ...call, prompt_excerpt: started?.prompt_excerpt || '', endedAt: Date.now() });
        state.llmLog.length = Math.min(state.llmLog.length, 30);
        if (call.ok && call.tokens_per_s) state.llmTps = call.tokens_per_s;
        renderFeed();
      }
      renderLlmPill();
    } catch {
      /* ignore */
    }
  });

  es.addEventListener('memory_event', async (msg) => {
    setLiveStatus(true, 'LIVE');
    try {
      const ev = JSON.parse(msg.data);
      state.events = [ev, ...state.events.filter((x) => x.id !== ev.id)].slice(0, 40);
      renderFeed();
      if (String(ev.tool || '').startsWith('ai_')) queueAiRefresh();
      if (ev.meta?.graphChanged) scheduleGraphReload();
      state.graphView.triggerLiveEvent(ev);
      if (ev.tool !== 'ai_working') showCallout(ev);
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
        if (node) state.graphView.focusNode(node.id);
      },
    });
    state.graphView.setTvDisplayMode(true);
    state.graphView.onFrame = followCallout;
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

async function boot() {
  await exchangeHashTokenIfPresent();
  const status = await api('/api/v1/auth/status');
  if (!status.authenticated) {
    await startPairingFlow(status.oidc);
    return;
  }
  await startLiveMap();
}

boot().catch((err) => {
  console.error(err);
  startPairingFlow();
});

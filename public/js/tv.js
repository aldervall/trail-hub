import { MemoryGraphView } from './graph.js?v=20261130h';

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
  repos: new Map(), // owner/name -> what the AI is doing in that GitHub repo (cards)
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


// ── GitHub repo cards ────────────────────────────────────────
const CARD_LINGER_MS = 20_000;
const FOLDERS_REFRESH_MS = 60_000;

/** Events that belong to a GitHub repo: they also feed that repo's card. */
function isGithubEvent(ev) {
  const tool = String(ev?.tool || '');
  return Boolean(ev?.meta?.repo) && (tool.startsWith('ai_github_') || tool === 'ai_tool');
}

const stripLine = (p) => String(p || '').replace(/:\d+$/, '');
function folderOf(path) {
  const clean = stripLine(path).replace(/^\/+/, '');
  if (!clean) return '';
  const i = clean.lastIndexOf('/');
  return i < 0 ? '/' : clean.slice(0, i);
}

/** One row for the card's GitHub-style feed. */
function repoItem(ev) {
  const m = ev.meta || {};
  const at = Date.parse(ev.created_at || '') || Date.now();
  switch (ev.tool) {
    case 'ai_github_review':
      return { at, icon: 'pr', text: `Reviewed #${m.number}${m.title ? ` ${m.title}` : ''}`, sub: `${m.comments || 0} comment${m.comments === 1 ? '' : 's'} · ${m.findings || 0} finding${m.findings === 1 ? '' : 's'}` };
    case 'ai_github_scan':
      return { at, icon: 'file', text: `Audited ${stripLine(m.path)}` };
    case 'ai_github_finding':
      return { at, icon: 'check', text: `Swept ${(m.files || []).length || ''} file${(m.files || []).length === 1 ? '' : 's'}`.replace('  ', ' '), sub: `${m.found || 0} finding${m.found === 1 ? '' : 's'} · ${m.opened || 0} issue${m.opened === 1 ? '' : 's'}` };
    case 'ai_github_issue':
      return { at, icon: 'issue', text: String(ev.summary || 'Opened an issue').replace(/^Opened issue on [^:]+:\s*/, 'Opened issue: ') };
    case 'ai_github_fix':
      return { at, icon: 'merge', text: `Opened fix PR on #${m.number}` };
    case 'ai_github_handoff':
      return { at, icon: 'comment', text: `Handed off issue #${m.number}` };
    case 'ai_tool':
      return {
        at,
        icon: 'eye',
        text: m.tool === 'read_repo_file' ? `Read ${stripLine(m.path)}` : m.tool === 'list_repo_files' ? `Listed ${m.path || '/'}` : m.tool === 'search_memories' ? 'Searched memories' : `Used ${m.tool || 'a tool'}`,
        quiet: true,
      };
    default:
      return { at, icon: 'file', text: String(ev.summary || ev.tool) };
  }
}

/** Remember a repo event for its card (history on connect and live events both come through here). */
function noteRepoEvent(ev) {
  if (!isGithubEvent(ev)) return;
  const full = ev.meta.repo;
  let rep = state.repos.get(full);
  if (!rep) {
    rep = { full, short: String(full).split('/').pop(), workspaceId: ev.workspace_id, slug: ev.workspace_slug, items: [], lastAt: 0, folder: '', folders: null, foldersAt: 0, loading: false };
    state.repos.set(full, rep);
  }
  const item = repoItem(ev);
  if (rep.items.some((x) => x.at === item.at && x.text === item.text)) return; // history replay
  rep.items = [item, ...rep.items].sort((a, b) => b.at - a.at).slice(0, 6);
  rep.lastAt = Math.max(rep.lastAt, item.at);
  const path = ev.tool === 'ai_tool' && ev.meta.tool === 'list_repo_files' ? `${ev.meta.path || ''}/x` : ev.meta.path || (Array.isArray(ev.meta.files) ? ev.meta.files[0] : '');
  if (path && item.at >= rep.lastAt) rep.folder = folderOf(path);
}

const runningFor = (full) => [...state.llm.values()].find((c) => c.repo === full) || null;
const repoActive = (rep) => Boolean(runningFor(rep.full)) || Date.now() - rep.lastAt < CARD_LINGER_MS;

const ICONS = {
  github: '<path fill="currentColor" d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z"/>',
  repo: '<path d="M3 2.5A1.5 1.5 0 0 1 4.5 1H13v11H4.5a.5.5 0 0 0 0 1H13v2H4.5A2.5 2.5 0 0 1 2 12.5v-10z" fill="none" stroke="currentColor" stroke-width="1.3"/>',
  pr: '<circle cx="4" cy="3.5" r="1.7" fill="none" stroke="currentColor" stroke-width="1.3"/><circle cx="4" cy="12.5" r="1.7" fill="none" stroke="currentColor" stroke-width="1.3"/><circle cx="12" cy="12.5" r="1.7" fill="none" stroke="currentColor" stroke-width="1.3"/><path d="M4 5.2v5.6M12 10.8V6a2 2 0 0 0-2-2H8" fill="none" stroke="currentColor" stroke-width="1.3"/>',
  issue: '<circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" stroke-width="1.3"/><circle cx="8" cy="8" r="1.4" fill="currentColor"/>',
  file: '<path d="M4 1.8h5l3 3V14H4z" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/><path d="M9 1.8v3h3" fill="none" stroke="currentColor" stroke-width="1.3"/>',
  eye: '<path d="M1.5 8S4 3.5 8 3.5 14.5 8 14.5 8 12 12.5 8 12.5 1.5 8 1.5 8z" fill="none" stroke="currentColor" stroke-width="1.3"/><circle cx="8" cy="8" r="1.8" fill="currentColor"/>',
  merge: '<circle cx="4" cy="3.5" r="1.7" fill="none" stroke="currentColor" stroke-width="1.3"/><circle cx="4" cy="12.5" r="1.7" fill="none" stroke="currentColor" stroke-width="1.3"/><circle cx="12" cy="8" r="1.7" fill="none" stroke="currentColor" stroke-width="1.3"/><path d="M4 5.2v5.6M5.6 4.5C9 4.5 10.5 6 10.5 8" fill="none" stroke="currentColor" stroke-width="1.3"/>',
  check: '<circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" stroke-width="1.3"/><path d="M5.2 8.2l2 2 3.6-4" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>',
  comment: '<path d="M2 3h12v8H8l-3 2.5V11H2z" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/>',
  folder: '<path d="M1.8 4h4.2l1.4 1.6h6.8V13H1.8z" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/>',
};
const icon = (name, cls = '') => `<svg class="rc-ico ico-${name} ${cls}" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">${ICONS[name] || ''}</svg>`;

function ago(ms) {
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.round(s / 60);
  return m < 60 ? `${m}m` : `${Math.round(m / 60)}h`;
}

const pctOf = (a, b) => (b ? Math.round((a / b) * 100) : 0);

function renderRepoCard(rep) {
  const [owner, name] = String(rep.full).includes('/') ? String(rep.full).split('/') : ['', rep.full];
  const run = runningFor(rep.full);
  const rows = [];
  if (run) {
    const secs = Math.max(0, Math.floor((Date.now() - (Date.parse(run.started_at) || Date.now())) / 1000));
    rows.push(`<li class="run">${icon('eye', 'spin')}<span class="rc-text"><span class="rc-main">${esc(run.task)}${run.path ? ` <code>${esc(run.path)}</code>` : ''}</span><small>${esc(run.model)}${run.effort ? ` · ${esc(run.effort)}` : ''} · ${secs} s</small></span></li>`);
  }
  for (const it of rep.items.slice(0, run ? 4 : 5)) {
    rows.push(`<li class="${it.quiet ? 'quiet' : ''}">${icon(it.icon)}<span class="rc-text"><span class="rc-main">${esc(it.text)}</span>${it.sub ? `<small>${esc(it.sub)}</small>` : ''}</span><time>${ago(it.at)}</time></li>`);
  }
  const f = rep.folders;
  const here = rep.folder;
  const crumb = here ? here.split('/').filter(Boolean) : [];
  const folderHtml = `<div class="rc-folders">
    <div class="rc-crumb">${icon('folder')}<span>${esc(name)}</span>${crumb.length ? crumb.map((c) => `<i>›</i><span class="cur">${esc(c)}</span>`).join('') : here === '/' ? '<i>›</i><span class="cur">(root)</span>' : ''}</div>
    ${
      f && f.folders?.length
        ? `<div class="rc-bars">${f.folders
            .map((d) => {
              const p = pctOf(d.audited, d.files);
              const isHere = here && (here === d.path || here.startsWith(`${d.path}/`) || (d.path === '(root)' && here === '/'));
              return `<div class="rc-bar${isHere ? ' here' : ''}"><span class="n">${esc(d.path)}${d.path === '(root)' ? '' : '/'}</span><span class="b"><i style="width:${p}%"></i></span><span class="p">${p}%</span></div>`;
            })
            .join('')}</div>
         <div class="rc-foot">sweep ${pctOf(f.audited, f.files)}% · ${f.audited} of ${f.files} files</div>`
        : ''
    }
  </div>`;
  return `<div class="rc-head">${icon('github')}<span class="rc-name">${owner ? `<span>${esc(owner)}</span>/` : ''}<b>${esc(name)}</b></span>${rep.folders?.branch ? `<span class="rc-branch">${esc(rep.folders.branch)}</span>` : ''}<i class="rc-dot${run ? ' on' : ''}"></i></div>
  <ul class="rc-feed">${rows.join('')}</ul>${folderHtml}`;
}

async function refreshFolders(rep) {
  if (rep.loading || Date.now() - rep.foldersAt < FOLDERS_REFRESH_MS) return;
  rep.loading = true;
  rep.foldersAt = Date.now(); // also throttles retries after a failure
  try {
    rep.folders = await api(`/api/v1/workspaces/${encodeURIComponent(rep.slug)}/github/folders?repo=${encodeURIComponent(rep.full)}`);
    renderRepoCards();
  } catch {
    /* the card still works without coverage */
  } finally {
    rep.loading = false;
  }
}

const repoEls = new Map(); // owner/name -> card element
let focusing = false;

/** Create, update and retire the cards. Cheap enough to run once a second. */
function renderRepoCards() {
  const host = $('tvRepoCards');
  if (!host) return;
  const live = new Set();
  for (const rep of state.repos.values()) {
    if (!repoActive(rep)) continue;
    live.add(rep.full);
    let el = repoEls.get(rep.full);
    if (!el) {
      el = document.createElement('div');
      el.className = 'tv-repo-card';
      host.appendChild(el);
      repoEls.set(rep.full, el);
    }
    el.classList.remove('leaving');
    if (!el.classList.contains('show')) requestAnimationFrame(() => el.classList.add('show')); // also when a fading card wakes up again
    el.innerHTML = renderRepoCard(rep);
    refreshFolders(rep);
  }
  for (const [full, el] of repoEls) {
    if (live.has(full) || el.classList.contains('leaving')) continue;
    el.classList.add('leaving');
    el.classList.remove('show');
    setTimeout(() => {
      if (el.classList.contains('leaving')) {
        el.remove();
        repoEls.delete(full);
      }
    }, 700);
  }
  placeRepoCards();
}

/** Next to the repo, in the free space beside the memory ring, inside its project's cell and clear of the log. */
function placeRepoCards() {
  const g = state.graphView;
  if (!g || !repoEls.size) return;
  const logEl = $('tvLog');
  const logBox = logEl.classList.contains('column') ? logEl.getBoundingClientRect() : null;
  const topInset = $('tvMapScreen').querySelector('.tv-topbar')?.getBoundingClientRect().bottom || 0;
  for (const [full, el] of repoEls) {
    const rep = state.repos.get(full);
    if (!rep) continue;
    const node = g.getNodeScreenPos(`repo:${rep.workspaceId}:${rep.short}`) || g.getNodeScreenPos(`ws:${rep.workspaceId}`);
    if (!node) {
      el.style.visibility = 'hidden';
      continue;
    }
    el.style.visibility = '';
    const hub = g.getNodeScreenPos(`ws:${rep.workspaceId}`) || node;
    const cell = g.getCellScreenRect(rep.workspaceId) || { x: 0, y: topInset, w: window.innerWidth, h: window.innerHeight - topInset };
    const w = el.offsetWidth || 260;
    const h = el.offsetHeight || 200;
    const margin = 12;
    // Outside the project's disc, so the card never sits on the memory nodes.
    const reach = Math.max(g.getClusterScreenRadius(rep.workspaceId), node.radius + 40) + 16;
    const spot = (side) => {
      const x = side === 'right' ? Math.min(cell.x + cell.w - w - margin, hub.x + reach) : Math.max(cell.x + margin, hub.x - reach - w);
      const y = Math.min(cell.y + cell.h - h - margin, Math.max(cell.y + 74, node.y - h / 2));
      return { x, y };
    };
    const hits = (p) => logBox && p.x < logBox.right && p.x + w > logBox.left && p.y < logBox.bottom && p.y + h > logBox.top;
    const first = node.x >= hub.x ? 'right' : 'left';
    let pos = spot(first);
    if (hits(pos)) {
      const other = spot(first === 'right' ? 'left' : 'right');
      if (!hits(other)) pos = other;
    }
    el.style.transform = `translate(${Math.round(pos.x)}px, ${Math.round(pos.y)}px)`;
  }
}

setInterval(() => {
  if (state.repos.size) renderRepoCards();
}, 1000);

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
  state.repos = new Map();
  for (const el of repoEls.values()) el.remove();
  repoEls.clear();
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
      for (const ev of [...state.events].reverse()) noteRepoEvent(ev);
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
      if (call.repo) renderRepoCards();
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
      if (call.repo) renderRepoCards();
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
      renderRepoCards();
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
        if (!node || focusing) return;
        focusing = true;
        try {
          state.graphView.focusNode(node.id);
        } finally {
          focusing = false;
        }
      },
    });
    state.graphView.setTvDisplayMode(true);
    state.graphView.onFrame = () => {
      followCallout();
      placeRepoCards();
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

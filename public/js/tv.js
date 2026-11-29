import { MemoryGraphView } from './graph.js?v=20261129k';

const STORAGE_KEY_WS = 'trail_tv_project';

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
};

const $ = (id) => document.getElementById(id);

function esc(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatTimeAgo(iso) {
  const diffSec = Math.max(0, Math.floor((Date.now() - Date.parse(iso || '')) / 1000));
  if (diffSec < 5) return 'just now';
  if (diffSec < 60) return `${diffSec}s ago`;
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  return `${hrs}h ago`;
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
    ai_tool: 'AI TOOL',
  };
  return labels[ev.tool] || String(ev.tool || 'event').replace(/_/g, ' ').toUpperCase();
}

// ── Local AI panel ───────────────────────────────────────────
const AI_KIND_LABEL = { link: 'link', sharpen: 'sharpen', merge: 'merge', stale: 'archive', review: 'PR review', issue: 'issue' };

function formatUntil(iso) {
  const ms = Date.parse(iso || '') - Date.now();
  if (!Number.isFinite(ms)) return '';
  if (ms <= 0) return 'any moment';
  const mins = Math.round(ms / 60000);
  if (mins < 1) return 'in <1 min';
  if (mins < 60) return `in ${mins} min`;
  return `in ${Math.floor(mins / 60)}h ${mins % 60}m`;
}

function renderAiPanel(data) {
  const panel = $('tvAiPanel');
  if (!data || (!data.enabled?.embeddings && !data.enabled?.curation)) {
    panel.hidden = true;
    return;
  }
  panel.hidden = false;
  const w = data.worker || {};
  const working = Boolean(w.running || w.current);
  const failing = !working && Number(w.consecutiveFailures || 0) > 0;
  panel.classList.toggle('working', working);
  panel.classList.toggle('error', failing);
  panel.classList.toggle('idle', !working && !failing);
  $('tvAiState').textContent = working ? 'WORKING' : failing ? 'RETRYING' : 'IDLE';

  const answered = w.lastProvider?.model;
  $('tvAiModels').textContent = [
    answered ? `${answered} answering` : data.models?.chat,
    data.models?.embeddings ? `embed ${data.models.embeddings.replace(/:latest$/, '')}` : '',
  ]
    .filter(Boolean)
    .join(' · ');

  const phase = { embedding: 'Embedding', linking: 'Linking', curating: 'Curating', reviewing: 'Reviewing GitHub for' }[w.current?.phase] || 'Working on';
  $('tvAiNow').innerHTML = working
    ? `${esc(phase)} <strong>${esc(w.current?.workspace || 'projects')}</strong>`
    : failing
      ? `Endpoint trouble · next try ${esc(formatUntil(w.nextRunAt))}`
      : `Next pass ${esc(formatUntil(w.nextRunAt) || 'scheduled')} · ${esc(String(data.embedded || 0))} notes embedded`;

  const t = w.today || {};
  const stat = (n, label) => `<div class="tv-ai-stat"><b>${esc(String(n || 0))}</b><span>${esc(label)}</span></div>`;
  $('tvAiCounters').innerHTML = [
    stat(t.embedded, 'embedded'),
    stat(t.links, 'linked'),
    stat(t.autoApplied, 'improved'),
    stat(t.reviewed, 'PRs'),
    stat(data.suggestions?.pending, 'to review'),
  ].join('');

  const recent = (w.recent || []).slice(0, 3);
  $('tvAiRecent').innerHTML = recent
    .map(
      (r) => `<div class="tv-ai-change"><em>${esc(AI_KIND_LABEL[r.kind] || r.kind)}</em><span>${esc(r.title)} · ${esc(formatTimeAgo(r.at))}</span></div>`,
    )
    .join('');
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

function toolClass(ev) {
  if (ev.tool === 'check_diff' && Number(ev.meta?.conflicts || 0) > 0) return 'check_diff_conflict';
  return ev.tool || 'get_context';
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

function renderSpotlight(ev) {
  const el = $('tvSpotlight');
  if (!ev) {
    el.innerHTML = `<div class="tv-spotlight-head">
      <span class="tv-badge idle">LISTENING LIVE</span>
      <span class="tv-spotlight-meta">Start coding on your computer to watch memories illuminate</span>
    </div>`;
    return;
  }
  const hits = Array.isArray(ev.meta?.hits) ? ev.meta.hits : [];
  const files = Array.isArray(ev.meta?.files) ? ev.meta.files : [];
  el.innerHTML = `
    <div class="tv-spotlight-head">
      <span class="tv-badge ${esc(toolClass(ev))}">${esc(toolLabel(ev))}</span>
      <span class="tv-spotlight-meta">${esc(ev.actor_name)} · ${esc(ev.repo || ev.workspace_name || ev.workspace_slug)} · ${esc(formatTimeAgo(ev.created_at))}</span>
    </div>
    ${ev.query ? `<div class="tv-spotlight-query">${esc(ev.query)}</div>` : ''}
    ${ev.summary ? `<div class="tv-spotlight-summary">${esc(ev.summary)}</div>` : ''}
    ${files.length ? `<div class="tv-spotlight-files">Files: ${esc(files.slice(0, 4).join(', '))}</div>` : ''}
    ${
      hits.length
        ? `<div class="tv-hit-row">${hits
            .slice(0, 4)
            .map((h) => `<span class="tv-hit-chip ${esc(h.type || 'learning')}">${esc(h.title)}</span>`)
            .join('')}</div>`
        : ''
    }
  `;
}

function renderFeed() {
  const list = state.events || [];
  $('tvEventCounter').textContent = `${list.length} event${list.length === 1 ? '' : 's'}`;
  const container = $('tvFeedList');
  if (!list.length) {
    container.innerHTML =
      '<div class="tv-event-sub">No live events yet. Call get_context or press Test Pulse.</div>';
    renderSpotlight(null);
    return;
  }

  container.innerHTML = list
    .slice(0, 4)
    .map(
      (ev) => `<button type="button" class="tv-event-btn" data-id="${esc(ev.id)}">
        <div class="tv-event-top">
          <span class="tv-badge ${esc(toolClass(ev))}">${esc(toolLabel(ev))}</span>
          <span>${esc(formatTimeAgo(ev.created_at))}</span>
        </div>
        <div class="tv-event-summary">${esc(ev.summary || ev.query || ev.tool)}</div>
        <div class="tv-event-sub">${esc(ev.actor_name)} · ${esc(ev.repo || ev.workspace_name || ev.workspace_slug)}</div>
      </button>`,
    )
    .join('');

  container.querySelectorAll('.tv-event-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const ev = state.events.find((x) => x.id === btn.dataset.id);
      if (!ev) return;
      renderSpotlight(ev);
      state.graphView.triggerLiveEvent(ev);
    });
  });

  renderSpotlight(list[0]);
}

function connectStream() {
  if (state.liveSource) {
    state.liveSource.close();
    state.liveSource = null;
  }
  const ws = state.selectedWorkspace || 'all';
  setLiveStatus(false, 'CONNECTING');

  const es = new EventSource(`/api/v1/live/stream?workspace=${encodeURIComponent(ws)}`);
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
      renderFeed();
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
      if (ev.meta?.graphChanged) {
        await loadGraph();
      }
      state.graphView.triggerLiveEvent(ev);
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
    state.graphView.setLayout('constellation');
    state.graphView.setAutoFollow(true);
    $('tvAutoFollowBtn').classList.add('active');
    $('tvAutoFollowBtn').textContent = 'Auto-Follow: ON';
    $('tvLayoutBtn').textContent = 'Layout: Constellation';
  }

  await loadGraph();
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

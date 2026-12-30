import { esc } from './esc.js';
import { MemoryGraphView } from './graph.js?v=20261228i';
import { retryDelay } from './retry.js?v=20261227a';
import { renderSlideCanvas } from './slides-ui.js';
import { closeMenu, icon, initPalette, runSafely, toggleMenu, togglePopover } from './menu.js';
import { ACCOUNT_MENU, PAGES, PROJECT_MENU, pageById } from './nav.js';

const state = {
  user: null,
  publicUrl: '',
  workspaces: [],
  activeWorkspace: null,
  activeTab: 'graph',
  graphData: { nodes: [], edges: [] },
  learnings: [],
  brand: null, // what the form shows; brandSaved is the copy on the server
  brandSaved: null,
  brandSlug: '', // the project the brand form was loaded from
  briefShown: null, // { base, values } the AI brief form was filled with
  switchSeq: 0,
  memoriesSeq: 0,
  chatPending: null, // the slide chat request that is running: { slug, deckId, … }
  preparedDeck: null,
  brandPrepIndex: 0,
  logoCandidates: [],
  decks: [],
  workspaceMedia: [],
  activeDeck: null,
  activeSlideIndex: 0,
  deckChatMessages: [],
  deckUndoSlides: null,
  slideRightTab: 'chat',
  chatNotes: [],
  aiQuota: null,
  aiProviders: [],
  aiPresets: {},
  aiCanManage: false,
  claudeGateway: null,
  tokens: [],
  teams: [],
  users: [],
  graphView: null,
  liveEvents: [],
  liveSource: null,
  liveConnected: false,
  tvMode: false,
  liveAutoFollow: true,
};

const $ = (id) => document.getElementById(id);

function toast(msg) {
  const el = $('toast');
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => {
    el.hidden = true;
  }, 2600);
}

async function copyText(text, message = 'Copied to clipboard') {
  await navigator.clipboard.writeText(text);
  toast(message);
}

async function api(path, opts = {}) {
  const res = await fetch(path, {
    method: opts.method || 'GET',
    headers: {
      ...(opts.body ? { 'Content-Type': 'application/json' } : {}),
      ...(opts.headers || {}),
    },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `HTTP ${res.status}`);
  }
  return data;
}

// ---------------- AUTH & BOOTSTRAP ----------------

async function exchangeHashTokenIfPresent() {
  const hash = window.location.hash.replace(/^#/, '');
  if (!hash) return;
  const params = new URLSearchParams(hash);
  const token = params.get('token');
  if (!token) return;
  params.delete('token');
  const nextHash = params.toString() ? `#${params.toString()}` : '';
  window.history.replaceState({}, '', `${window.location.pathname}${window.location.search}${nextHash}`);
  try {
    await fetch('/api/v1/auth/token-cookie', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    });
  } catch {
    /* ignore; boot() will check auth status */
  }
}

async function boot() {
  await exchangeHashTokenIfPresent();
  const status = await api('/api/v1/auth/status');
  state.publicUrl = status.publicUrl || window.location.origin;

  if (!status.authenticated) {
    showAuthGate(!status.initialized, status.oidc);
    return;
  }

  state.user = status.user;
  state.oidc = status.oidc;
  $('authGate').hidden = true;
  $('appShell').hidden = false;
  $('accountBtn').innerHTML = `<i class="avatar">${esc(state.user.display_name.slice(0, 1).toUpperCase())}</i><span class="grow"><b>${esc(state.user.display_name)}</b><small>${esc(state.user.role)}</small></span>${icon('down')}`;

  await loadWorkspaces();
  initGraphView();
  applyHashNavigation();
  await refreshActiveTab();
  connectLiveStream();
  showConnectResult();
}

/** Says how connecting the SSO account went, after the provider sent the browser back. */
function showConnectResult() {
  const params = new URLSearchParams(window.location.search);
  const error = params.get('auth_error');
  if (!error && !params.has('oidc_connected')) return;
  toast(error || `${state.oidc?.providerName || 'SSO'} connected. You can sign in with it from now on.`);
  window.history.replaceState({}, '', window.location.pathname + window.location.hash);
}

function showAuthGate(isSetup, oidc = null) {
  $('appShell').hidden = true;
  $('authGate').hidden = false;
  $('authTitle').textContent = isSetup ? 'Set up Trail Hub' : 'Sign in to Trail Hub';
  $('authSub').textContent = isSetup
    ? 'Create your admin account, team, and first project workspace.'
    : 'Sign in to manage team memories, knowledge graph, brands, and slide decks.';
  $('authSubmit').textContent = isSetup ? 'Create Admin & Start' : 'Sign In';
  $('authDisplayWrap').hidden = !isSetup;
  $('authTeamWrap').hidden = !isSetup;
  $('authWsWrap').hidden = !isSetup;
  $('authForm').dataset.mode = isSetup ? 'setup' : 'login';

  const oidcEnabled = Boolean(oidc?.enabled);
  $('oidcBox').hidden = !oidcEnabled;
  if (oidcEnabled) {
    $('oidcLoginBtn').textContent = `Continue with ${oidc.providerName || 'SSO'}`;
    $('oidcLoginBtn').href = oidc.loginUrl || '/api/v1/auth/oidc/login';
    const hideLocal = Boolean(oidc.disableLocalLogin && !isSetup);
    $('authForm').hidden = hideLocal;
    $('authDivider').hidden = hideLocal;
    if (!hideLocal) {
      $('authSubmit').classList.remove('primary');
    }
  } else {
    $('authForm').hidden = false;
    $('authSubmit').classList.add('primary');
  }

  const params = new URLSearchParams(window.location.search);
  const authError = params.get('auth_error');
  if (authError) {
    $('authError').textContent = authError;
    $('authError').hidden = false;
    window.history.replaceState({}, '', window.location.pathname + window.location.hash);
  }
}

$('authForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const mode = e.currentTarget.dataset.mode;
  const errEl = $('authError');
  errEl.hidden = true;
  try {
    if (mode === 'setup') {
      await api('/api/v1/auth/setup', {
        method: 'POST',
        body: {
          username: $('authUser').value,
          display_name: $('authDisplay').value,
          password: $('authPass').value,
          team_name: $('authTeam').value || 'My Team',
          workspace_name: $('authWs').value || 'Main Project',
        },
      });
    } else {
      await api('/api/v1/auth/login', {
        method: 'POST',
        body: { username: $('authUser').value, password: $('authPass').value },
      });
    }
    await boot();
  } catch (err) {
    errEl.textContent = err.message;
    errEl.hidden = false;
  }
});

async function connectSso() {
  const { url } = await api('/api/v1/auth/oidc/link', { method: 'POST' });
  window.location.assign(url);
}

async function signOut() {
  await api('/api/v1/auth/logout', { method: 'POST' });
  window.location.reload();
}

// ---------------- WORKSPACES & TABS ----------------

async function loadWorkspaces(selectSlug = null) {
  const { workspaces } = await api('/api/v1/workspaces');
  state.workspaces = workspaces;

  const target =
    workspaces.find((w) => w.slug === selectSlug) ||
    workspaces.find((w) => w.slug === state.activeWorkspace?.slug) ||
    workspaces[0] ||
    null;

  state.activeWorkspace = target;
  syncTvWorkspaceSelect();
  renderShell();
}

function syncTvWorkspaceSelect() {
  const tvSel = $('tvWorkspaceSelect');
  if (!tvSel) return;
  tvSel.innerHTML = [
    `<option value="all">All Projects (Live)</option>`,
    ...state.workspaces.map(
      (w) => `<option value="${esc(w.slug)}">${esc(w.name)} (${w.learning_count}m)</option>`,
    ),
  ].join('');
  tvSel.value = $('graphAllWs')?.checked ? 'all' : state.activeWorkspace?.slug || 'all';
}

const isActiveProject = (slug) => state.activeWorkspace?.slug === slug;
const projectBase = () => `/api/v1/workspaces/${encodeURIComponent(state.activeWorkspace?.slug || '')}`;

// ---------------- UNSAVED EDITS ----------------

const sameData = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const brandUnsaved = () => Boolean(state.brand && state.brandSaved) && !sameData(state.brand, state.brandSaved);
/** state.decks holds the saved copies; activeDeck is the one being edited. */
const deckUnsaved = () => {
  const saved = state.activeDeck && state.decks.find((d) => d.id === state.activeDeck.id);
  return Boolean(saved) && !sameData(state.activeDeck, saved);
};
const BRIEF_FIELDS = { aiBriefUrl: 'prod_url', aiBriefHost: 'prod_host', aiBriefDir: 'prod_dir', aiBriefInstructions: 'instructions' };
const briefValues = () => Object.fromEntries(Object.entries(BRIEF_FIELDS).map(([id, key]) => [key, $(id).value]));
const briefUnsaved = () => Boolean(state.briefShown) && !sameData(briefValues(), state.briefShown.values);

const unsavedNames = () => [brandUnsaved() && 'the brand kit', deckUnsaved() && `the deck "${state.activeDeck.title}"`, briefUnsaved() && 'the AI brief'].filter(Boolean);

/** True when it is fine to replace the open deck: nothing unsaved, or the person said to discard it. */
const mayReplaceDeck = () => !deckUnsaved() || confirm(`"${state.activeDeck.title}" has unsaved changes. Discard them?`);

window.addEventListener('beforeunload', (e) => {
  if (unsavedNames().length) e.preventDefault();
});

/** Empties every page, so one project's content is never shown, or saved, under another's name. */
function clearProjectContent() {
  Object.assign(state, {
    learnings: [], decks: [], activeDeck: null, activeSlideIndex: 0, deckUndoSlides: null, deckChatMessages: [], chatNotes: [],
    preparedDeck: null, brandPrepIndex: 0, logoCandidates: [], brandSaved: null, brandSlug: '', briefShown: null,
  });
  $('memoriesList').innerHTML = '<div class="card muted">Loading…</div>';
  state.brand = {};
  renderBrandForm();
  state.brand = null;
  renderSlideStudio();
  renderDeckChat();
  for (const id of ['ghActions', 'ghRepos', 'ghFindings', 'mcpServers']) $(id).innerHTML = '';
  for (const id of Object.keys(BRIEF_FIELDS)) $(id).value = '';
  $('aiBriefForm').onsubmit = (e) => e.preventDefault();
}

async function switchProject(slug) {
  const other = !isActiveProject(slug);
  const unsaved = other ? unsavedNames() : [];
  if (unsaved.length && !confirm(`You have unsaved changes in ${unsaved.join(' and ')}. Switch project and discard them?`)) return;
  const seq = ++state.switchSeq;
  state.activeWorkspace = state.workspaces.find((w) => w.slug === slug) || null;
  $('graphAllWs').checked = false;
  if (other) {
    clearProjectContent();
    // Nothing on the page can be used until it shows the new project.
    $(`tab-${state.activeTab}`).inert = true;
  }
  renderShell();
  renderGraphMode();
  syncTvWorkspaceSelect();
  rememberPlace();
  connectLiveStream();
  try {
    await refreshActiveTab();
  } finally {
    if (seq === state.switchSeq) document.querySelectorAll('.tab-panel').forEach((p) => (p.inert = false));
  }
}

$('ghFindingFilter')?.addEventListener('change', () => loadFindings(projectBase()));

function showPanel(tab) {
  state.activeTab = tab;
  document.querySelectorAll('.tab-panel').forEach((p) => p.classList.toggle('active', p.id === `tab-${tab}`));
}

function switchTab(tab) {
  closeSidebar();
  showPanel(tab);
  renderGraphMode();
  rememberPlace();
  if (tab === 'graph' && state.graphView) {
    requestAnimationFrame(() => state.graphView.resize());
  }
  return refreshActiveTab();
}

/** Keeps the project and page in the address, so a reload or a shared link opens the same place. */
function rememberPlace() {
  if (state.tvMode) return;
  const params = new URLSearchParams();
  if (state.activeWorkspace) params.set('w', state.activeWorkspace.slug);
  params.set('tab', state.activeTab);
  window.history.replaceState({}, '', `/#${params}`);
}

function applyHashNavigation() {
  const hash = window.location.hash.replace(/^#/, '');
  const params = new URLSearchParams(hash);
  const w = params.get('w');
  const tab = params.get('tab');
  const pairCode = params.get('pair');
  const isLivePath = window.location.pathname === '/live';
  const wantTv = isLivePath || params.get('tv') === '1';
  const wantAll = params.get('all') === '1';

  if (pairCode) {
    setTimeout(() => openPairTvModal(pairCode), 120);
  }

  if (w && state.workspaces.some((x) => x.slug === w)) {
    state.activeWorkspace = state.workspaces.find((x) => x.slug === w);
  }
  if (wantAll) {
    $('graphAllWs').checked = true;
  }
  if (wantTv) {
    showPanel('graph');
    setTvMode(true);
    return;
  }
  const ghError = params.get('github-error');
  if (ghError) setTimeout(() => toast(ghError), 300);
  if (pageById(tab)) showPanel(tab);
}

// ---------------- ACTIVE PROJECT CONTEXT ----------------

const projectHue = (slug) => {
  let h = 0;
  for (const ch of String(slug || '')) h = (h * 31 + ch.charCodeAt(0)) % 360;
  return h;
};

const exportDeck = (deck) => {
  if (!deck || !state.activeWorkspace) return;
  window.open(
    `/api/v1/workspaces/${encodeURIComponent(state.activeWorkspace.slug)}/decks/${encodeURIComponent(deck.slug)}/export.html`,
    '_blank',
    'noopener',
  );
};
const hasProject = () => Boolean(state.activeWorkspace);
const canManageProject = () => Boolean(state.activeWorkspace?.can_delete);
const hasDeck = () => Boolean(state.activeDeck);
const hasPrepared = () => Boolean(state.preparedDeck);

// Every menu action, defined once. Sidebar, header, page buttons and "Find anything" all run these.
// `page` is the page an action needs; `when` hides it where it cannot work.
const ACTIONS = {
  'project.new': { label: 'New project', icon: 'plus', run: openNewProjectModal },
  'project.repos': { label: 'Project repo', icon: 'repo', when: canManageProject, run: () => switchTab('integrations') },
  'project.delete': { label: 'Delete project', icon: 'trash', danger: true, when: canManageProject, run: () => openDeleteWorkspaceModal(state.activeWorkspace) },
  'account.connect': { label: () => `Connect ${state.oidc?.providerName || 'SSO'}`, icon: 'link', when: () => Boolean(state.oidc?.canConnect), run: connectSso },
  'account.logout': { label: 'Sign out', icon: 'exit', run: signOut },
  'memory.new': { label: 'New memory', icon: 'plus', when: hasProject, run: () => openMemoryModal() },
  'memory.suggest': {
    label: 'AI suggestions',
    icon: 'ai',
    page: 'memories',
    when: hasProject,
    run: () => {
      showAiPanel(true);
      $('aiPanel').focus();
    },
  },
  'graph.freeze': {
    label: () => (state.graphView?.frozen ? 'Resume movement' : 'Freeze movement'),
    icon: 'pause',
    page: 'graph',
    when: () => !showsTv(),
    run: () => state.graphView.setFrozen(!state.graphView.frozen),
  },
  'graph.fit': { label: 'Fit graph to screen', icon: 'search', page: 'graph', when: () => !showsTv(), run: () => state.graphView.fitToScreen() },
  'tv.map': { label: 'Open TV view full size', icon: 'tv', run: () => window.open(tvUrl(), '_blank', 'noopener') },
  'tv.link': { label: 'Copy TV link', icon: 'link', run: () => openCopyTvLinkModal() },
  'tv.pair': { label: 'Pair a TV', icon: 'tv', run: () => openPairTvModal() },
  'brand.save': { label: 'Save brand kit', icon: 'save', page: 'brand', when: hasProject, run: saveBrand },
  'brand.present': { label: 'Present brand deck', icon: 'play', page: 'brand', when: hasPrepared, run: presentBrandDeck },
  'brand.edit': { label: 'Edit brand deck', icon: 'edit', page: 'brand', when: hasPrepared, run: editBrandDeck },
  'brand.export': { label: 'Export brand deck', icon: 'export', page: 'brand', when: hasPrepared, run: () => exportDeck(state.preparedDeck) },
  'brand.sync': { label: 'Refresh brand deck', icon: 'sync', page: 'brand', when: hasProject, run: syncBrandPresentation },
  'deck.save': { label: 'Save deck', icon: 'save', page: 'slides', when: hasDeck, run: saveDeck },
  'deck.new': { label: 'New deck', icon: 'plus', page: 'slides', when: hasProject, run: openNewDeckModal },
  'deck.present': { label: 'Present deck', icon: 'play', page: 'slides', when: hasDeck, run: openPresent },
  'deck.export': { label: 'Export deck', icon: 'export', page: 'slides', when: hasDeck, run: () => exportDeck(state.activeDeck) },
  'deck.sync': { label: 'Refresh prepared deck', icon: 'sync', page: 'slides', when: hasProject, run: syncPreparedDeck },
  'deck.delete': { label: 'Delete deck', icon: 'trash', danger: true, page: 'slides', when: hasDeck, run: deleteDeck },
  'slide.add': { label: 'Add slide', icon: 'plus', page: 'slides', when: hasDeck, run: addSlide },
  'slide.up': { label: 'Move slide up', icon: 'up', page: 'slides', when: hasDeck, run: moveSlideUp },
  'slide.down': { label: 'Move slide down', icon: 'lower', page: 'slides', when: hasDeck, run: moveSlideDown },
  'slide.copy': { label: 'Duplicate slide', icon: 'copy', page: 'slides', when: hasDeck, run: duplicateSlide },
  'slide.delete': { label: 'Remove slide', icon: 'trash', danger: true, page: 'slides', when: hasDeck, run: removeSlide },
  'device.connect': { label: 'Connect a machine', icon: 'plus', page: 'connect', when: hasProject, run: createCliCode },
  'ai.add': { label: 'Add AI provider', icon: 'plus', page: 'ai', when: hasProject, run: openAiProviderModal },
};

const actionLabel = (a) => (typeof a.label === 'function' ? a.label() : a.label);
const canRun = (id) => !ACTIONS[id].when || ACTIONS[id].when();

function runAction(id) {
  const action = ACTIONS[id];
  return runSafely(
    async () => {
      if (action.page && state.activeTab !== action.page) await switchTab(action.page);
      if (!canRun(id)) return toast('Not available here yet');
      await action.run();
    },
    (err) => toast(err.message),
  );
}

/** Turns action ids into menu items, dropping unavailable ones and stray dividers. */
function menuItems(ids) {
  const items = ids
    .filter((id) => id === 'divider' || canRun(id))
    .map((id) => (id === 'divider' ? id : { ...ACTIONS[id], label: actionLabel(ACTIONS[id]), run: () => runAction(id) }));
  return items.filter((x, i) => x !== 'divider' || (i > 0 && i < items.length - 1 && items[i - 1] !== 'divider'));
}

const projectHint = (w) => `${w.learning_count ?? 0} ${w.learning_count === 1 ? 'memory' : 'memories'}`;

function projectMenuItems() {
  return [
    { heading: 'Projects' },
    ...state.workspaces.map((w) => ({
      label: w.name,
      hint: projectHint(w),
      dot: { hue: projectHue(w.slug) },
      current: w.slug === state.activeWorkspace?.slug,
      run: () => runSafely(() => switchProject(w.slug), (err) => toast(err.message)),
    })),
    'divider',
    ...menuItems(PROJECT_MENU),
  ];
}

function paletteItems() {
  return [
    ...PAGES.map((p) => ({ label: p.label, icon: p.icon, hint: 'Page', run: () => runSafely(() => switchTab(p.id), (err) => toast(err.message)) })),
    ...Object.keys(ACTIONS)
      // An action on another page is offered when its page can be opened; it is checked again once there.
      .filter((id) => canRun(id) || (ACTIONS[id].page && ACTIONS[id].page !== state.activeTab && hasProject()))
      .map((id) => ({ ...ACTIONS[id], label: actionLabel(ACTIONS[id]), hint: pageById(ACTIONS[id].page)?.label || 'Action', run: () => runAction(id) })),
    ...state.workspaces.map((w) => ({ label: w.name, icon: 'memory', hint: 'Switch project', run: () => runSafely(() => switchProject(w.slug), (err) => toast(err.message)) })),
  ];
}

const openSidebar = () => document.body.classList.add('sidebar-open');
const closeSidebar = () => document.body.classList.remove('sidebar-open');

/** Draws the sidebar and page header for the active project and page. */
function renderShell() {
  const ws = state.activeWorkspace;
  const page = pageById(state.activeTab);
  const allProjects = state.activeTab === 'graph' && $('graphAllWs').checked;
  document.querySelectorAll('[data-project-name]').forEach((n) => {
    n.textContent = ws ? `· ${ws.name}` : '';
  });
  $('projectBtn').innerHTML = `<i class="project-dot" style="--project-hue:${projectHue(ws?.slug)}"></i>
    <span class="grow"><b>${esc(ws?.name || 'No project yet')}</b><small>${esc(ws ? [ws.team_name, projectHint(ws)].filter(Boolean).join(' · ') : 'Create one to start')}</small></span>${icon('down')}`;
  const groups = [...new Set(PAGES.map((p) => p.group))];
  $('navPages').innerHTML = groups
    .map(
      (g) => `<div class="nav-group"><div class="menu-heading">${esc(g)}</div>${PAGES.filter((p) => p.group === g)
        .map((p) => `<button class="nav-item" type="button" data-page="${p.id}"${p.id === page.id ? ' aria-current="page"' : ''}>${icon(p.icon)}<span>${esc(p.label)}</span></button>`)
        .join('')}</div>`,
    )
    .join('');
  $('pageTitle').textContent = page.label;
  $('pageHint').textContent = allProjects ? 'Showing all projects. New memories still go to the project in the menu.' : page.hint;
  document.title = `${page.label} · Trail Hub`;
  const primary = $('pagePrimary');
  primary.hidden = !page.primary || !canRun(page.primary);
  if (!primary.hidden) {
    primary.dataset.action = page.primary;
    primary.innerHTML = `${icon(ACTIONS[page.primary].icon)}${esc(actionLabel(ACTIONS[page.primary]))}`;
  }
  $('pageMore').hidden = !menuItems(page.more).length;
  refreshAiSwitch();
}

/**
 * The AI master switch in the sidebar, above the project button. Everyone
 * sees whether AI runs; admins can turn it on or off from here.
 */
const aiSwitch = { slug: '', at: 0, busy: false };
function aiEngineLabel(chat) {
  const targets = chat?.targets || [];
  const claude = targets.find((t) => t.id === 'claude-code' && t.enabled);
  const hasGateway = targets.some((t) => t.id !== 'claude-code' && t.enabled);
  if (claude && hasGateway) return `Claude ${claude.model} · AI Gateway`;
  if (claude) return `Claude ${claude.model}`;
  if (hasGateway) return 'AI Gateway';
  const pausedClaude = targets.find((t) => t.id === 'claude-code');
  if (pausedClaude) return `Claude ${pausedClaude.model}`;
  return targets.length ? 'AI Gateway' : '';
}
async function refreshAiSwitch(force = false) {
  const bar = $('aiSwitchBar');
  const slug = state.activeWorkspace?.slug;
  if (!slug) {
    bar.hidden = true;
    return;
  }
  if (!force && (aiSwitch.busy || (slug === aiSwitch.slug && Date.now() - aiSwitch.at < 30_000))) return;
  aiSwitch.slug = slug;
  aiSwitch.at = Date.now();
  const base = `/api/v1/workspaces/${encodeURIComponent(slug)}/curation`;
  let status;
  try {
    status = await api(`${base}/status`);
  } catch {
    bar.hidden = true;
    return;
  }
  const targets = status.chat?.targets || [];
  if (!targets.length) {
    bar.hidden = true;
    return;
  }
  const on = targets.filter((t) => t.enabled);
  const working = Boolean(status.worker?.running || status.worker?.current);
  const engine = aiEngineLabel(status.chat);
  const isAdmin = state.user?.role === 'admin';
  bar.hidden = false;
  bar.classList.toggle('on', on.length > 0);
  bar.innerHTML = `<i class="ai-dot" aria-hidden="true"></i>
    <span class="grow"><b>AI-vall ${on.length ? (working ? 'working' : 'on') : 'off'}</b><small title="${esc(engine)}">${esc(engine)}</small></span>
    ${isAdmin ? `<button class="switch" type="button" role="switch" aria-checked="${on.length > 0}" aria-label="AI-vall for every project"></button>` : ''}`;
  bar.querySelector('.switch')?.addEventListener('click', async (e) => {
    const enable = on.length === 0;
    e.currentTarget.disabled = true;
    aiSwitch.busy = true;
    try {
      await api(`${base}/switch`, { method: 'POST', body: { target: 'all', enabled: enable } });
      toast(enable ? 'AI-vall turned on' : 'AI-vall turned off');
    } catch (err) {
      toast(err.message);
    }
    aiSwitch.busy = false;
    await refreshAiSwitch(true);
    bar.querySelector('.switch')?.focus();
    if (document.querySelector('.ai-panel')) mountAiPanel();
  });
}
setInterval(() => {
  if (!document.hidden) refreshAiSwitch(true);
}, 60_000);

const openPalette = initPalette({ box: $('palette'), input: $('paletteInput'), list: $('paletteList'), getItems: paletteItems });

$('projectBtn').addEventListener('click', (e) => toggleMenu(e.currentTarget, projectMenuItems()));
$('accountBtn').addEventListener('click', (e) => toggleMenu(e.currentTarget, menuItems(ACCOUNT_MENU)));
$('pageMore').addEventListener('click', (e) => toggleMenu(e.currentTarget, menuItems(pageById(state.activeTab).more)));
$('graphFilterBtn').addEventListener('click', (e) => togglePopover(e.currentTarget, $('graphFilterPanel')));
$('findBtn').addEventListener('click', openPalette);
$('sidebarBtn').addEventListener('click', openSidebar);
$('sidebarShade').addEventListener('click', closeSidebar);
document.addEventListener('click', (e) => {
  const page = e.target.closest('[data-page]');
  if (page) runSafely(() => switchTab(page.dataset.page), (err) => toast(err.message));
  const action = e.target.closest('[data-action]');
  if (action) runAction(action.dataset.action);
});
window.addEventListener('keydown', (e) => {
  if (!(e.ctrlKey || e.metaKey) || e.key.toLowerCase() !== 'k') return;
  if ($('appShell').hidden || state.tvMode || !$('modalBackdrop').hidden || !$('presentOverlay').hidden) return;
  e.preventDefault();
  if ($('palette').hidden) openPalette();
});

async function refreshActiveTab() {
  renderShell();
  const tab = state.activeTab;
  if (!state.activeWorkspace && !['connect', 'ai', 'team'].includes(tab)) return;
  if (tab === 'graph') await loadGraph();
  if (tab === 'memories') {
    mountAiPanel();
    await loadMemories();
  }
  if (tab === 'brand') await loadBrand();
  if (tab === 'slides') await loadSlidesTab();
  if (tab === 'integrations') await loadIntegrationsTab();
  if (['connect', 'ai', 'team'].includes(tab)) await loadConnectTab();
  // Loading can make more actions available, such as once a deck is open.
  renderShell();
}

// ---------------- GITHUB & TOOLS ----------------

const projectName = () => state.activeWorkspace?.name || 'this project';

async function loadIntegrationsTab() {
  const slug = state.activeWorkspace?.slug;
  if (!slug) return;
  const base = `/api/v1/workspaces/${encodeURIComponent(slug)}`;
  const [gh, mcp] = await Promise.all([
    api(`${base}/github`).catch((err) => ({ error: err.message })),
    api(`${base}/mcp-servers`).catch((err) => ({ error: err.message, servers: [] })),
  ]);
  if (!isActiveProject(slug)) return;
  renderGitHub(base, gh);
  renderAiBrief(base);
  renderMcp(base, mcp);
  await loadFindings(base);
}

/** The project's standing brief for AI (stored on the workspace). */
function renderAiBrief(base) {
  const b = state.activeWorkspace?.ai_brief || {};
  // The page is drawn again after every change on it: keep what is being typed.
  if (state.briefShown?.base !== base || !briefUnsaved()) {
    for (const [id, key] of Object.entries(BRIEF_FIELDS)) $(id).value = b[key] || '';
    state.briefShown = { base, values: briefValues() };
  }
  $('aiBriefForm').onsubmit = async (e) => {
    e.preventDefault();
    const values = briefValues();
    const ai_brief = Object.fromEntries(Object.entries(values).map(([key, value]) => [key, value.trim()]));
    try {
      const { workspace } = await api(base, { method: 'PATCH', body: { ai_brief } });
      if (state.briefShown?.base === base) state.briefShown.values = values;
      if (state.activeWorkspace?.id === workspace.id) Object.assign(state.activeWorkspace, workspace);
      const listed = state.workspaces.find((w) => w.id === workspace.id);
      if (listed && listed !== state.activeWorkspace) Object.assign(listed, workspace);
      toast('AI brief saved');
    } catch (err) {
      toast(err.message);
    }
  };
}

function renderGitHub(base, gh) {
  const actions = $('ghActions');
  const reposEl = $('ghRepos');
  if (gh.error) {
    actions.innerHTML = '';
    reposEl.innerHTML = `<div class="card muted">${esc(gh.error)}</div>`;
    return;
  }
  const connected = gh.installations?.length > 0;
  actions.innerHTML = !gh.configured
    ? '<span class="pill">GitHub App not configured on the hub</span>'
    : gh.can_manage
      ? `<button id="ghConnectBtn" class="btn ${connected ? 'ghost' : 'primary'} sm">${connected ? 'Repo access on GitHub' : `Connect GitHub to ${esc(projectName())}`}</button>${
          connected ? `<button id="ghDisconnectBtn" class="btn ghost sm">Disconnect ${esc(projectName())}</button>` : ''
        }`
      : '';
  if (!gh.configured) {
    reposEl.innerHTML =
      '<div class="muted sm">An admin needs to create the Trail GitHub App and set GITHUB_APP_ID, GITHUB_APP_SLUG, GITHUB_APP_PRIVATE_KEY and GITHUB_WEBHOOK_SECRET (see README).</div>';
  } else if (!connected) {
    reposEl.innerHTML = `<div class="muted sm">Not connected. Connect GitHub, then pick the one repo this project works on.${
      gh.project_repo ? ` Its memories sync to <b>${esc(gh.project_repo)}</b>.` : ''
    }</div>`;
  } else {
    const account = gh.installations.map((i) => i.account_login).filter(Boolean).join(', ');
    reposEl.innerHTML =
      `<div class="int-row">
        <div class="int-row-head"><b>Project repo</b><span class="muted xs">One repo per project: AI works on it, and all memories sync to it.</span></div>
        <div class="row gap-xs wrap">
          <select id="ghProjectRepo" class="input sm" ${gh.can_manage ? '' : 'disabled'}><option>${esc(gh.project_repo || 'Loading…')}</option></select>
          ${account ? `<span class="muted xs">from the GitHub install on ${esc(account)}</span>` : ''}
        </div>
      </div>` +
      (gh.repos.length ? '' : `<div class="muted sm">${gh.project_repo ? `${esc(gh.project_repo)} is not granted to the GitHub install: add it under the app's repository access on GitHub.` : 'Pick the repo above.'}</div>`) +
      gh.repos
        .map(
          (r) => `<div class="int-row">
            <div class="int-row-head"><b>${esc(r.full_name)}</b><span class="muted xs">${esc(r.default_branch)}${r.last_sweep_at ? ` · swept ${esc(new Date(r.last_sweep_at).toLocaleString())}` : ''}</span></div>
            <div class="int-flags">
              ${['enabled', 'review_prs', 'sweep', 'auto_fix', 'auto_merge', 'bump_version', 'make_releases', 'improve_readme']
                .map(
                  (key) => `<label class="toggle-chip"><input type="checkbox" data-repo="${esc(r.full_name)}" data-flag="${key}" ${r[key] ? 'checked' : ''} ${gh.can_manage ? '' : 'disabled'} />${
                    {
                      enabled: 'Active',
                      review_prs: 'Review PRs',
                      sweep: 'Sweep files (may open issues)',
                      auto_fix: 'Solve issues (opens PR)',
                      auto_merge: 'Merge its own PRs when CI passes',
                      bump_version: 'Raise the version in its PRs',
                      make_releases: 'Publish releases of merged fixes',
                      improve_readme: 'Improve README (opens PR, you merge)',
                    }[key]
                  }</label>`,
                )
                .join('')}
            </div>
            <div class="row gap-xs wrap">
              <button class="btn ghost xs" data-readme="${esc(r.full_name)}" ${gh.can_manage && r.enabled && !r.readme?.requested ? '' : 'disabled'}>Improve README now</button>
              <span class="muted xs">${readmeText(r.readme)}</span>
            </div>
          </div>`,
        )
        .join('');
  }
  reposEl.querySelectorAll('[data-readme]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      try {
        const { started } = await api(`${base}/github/readme`, { method: 'POST', body: { full_name: btn.dataset.readme } });
        toast(started ? 'AI starts on the README when its current task is done' : 'Saved. It starts when AI work on GitHub is switched on');
        await loadIntegrationsTab();
      } catch (err) {
        btn.disabled = false;
        toast(err.message);
      }
    });
  });
  const picker = $('ghProjectRepo');
  if (picker) {
    api(`${base}/github/available`)
      .then(({ project_repo: current, repos }) => {
        const names = repos.map((r) => r.full_name);
        picker.innerHTML = [
          current ? '' : '<option value="">Pick this project\'s repo…</option>',
          ...(current && !names.includes(current) ? [`<option value="${esc(current)}">${esc(current)} (not granted)</option>`] : []),
          ...names.map((n) => `<option value="${esc(n)}">${esc(n)}</option>`),
        ].join('');
        picker.value = current || '';
      })
      .catch(() => {
        picker.innerHTML = `<option>${esc(gh.project_repo || 'Could not list the granted repos')}</option>`;
      });
    picker.addEventListener('change', async () => {
      const full_name = picker.value;
      if (!full_name || full_name === gh.project_repo) return;
      if (gh.project_repo && !confirm(`Switch ${projectName()} from ${gh.project_repo} to ${full_name}? GitHub work moves to the new repo (its sweeps start switched off). Memories stay.`)) {
        picker.value = gh.project_repo;
        return;
      }
      try {
        await api(`${base}/github/repo`, { method: 'PUT', body: { full_name } });
        await loadWorkspaces();
        toast(`${projectName()} now works on ${full_name}`);
        await loadIntegrationsTab();
      } catch (err) {
        picker.value = gh.project_repo || '';
        toast(err.message);
      }
    });
  }
  reposEl.querySelectorAll('[data-flag]').forEach((box) => {
    box.addEventListener('change', async () => {
      try {
        await api(`${base}/github/repos`, { method: 'PATCH', body: { full_name: box.dataset.repo, [box.dataset.flag]: box.checked } });
        toast('Saved');
      } catch (err) {
        box.checked = !box.checked;
        toast(err.message);
      }
    });
  });
  $('ghConnectBtn')?.addEventListener('click', async () => {
    try {
      const { url } = await api(`${base}/github/connect`, { method: 'POST' });
      window.location.href = url;
    } catch (err) {
      toast(err.message);
    }
  });
  $('ghDisconnectBtn')?.addEventListener('click', async () => {
    await api(`${base}/github`, { method: 'DELETE' });
    toast(`GitHub disconnected from ${projectName()}`);
    await loadIntegrationsTab();
  });
}

/** "README 62/100 · pull request opened", with a link to the PR. */
function readmeText(state = {}) {
  if (state.requested) return 'README is next in line';
  if (!state.checkedAt) return '';
  const score = Number.isFinite(state.score) ? `README ${state.score}/100` : 'README';
  const link = /^https:\/\//.test(state.url || '') ? ` · <a href="${esc(state.url)}" target="_blank" rel="noopener">pull request</a>` : '';
  return `${esc(score)} · ${esc(state.note || 'checked')} · ${esc(new Date(state.checkedAt).toLocaleDateString())}${link}`;
}

async function loadFindings(base) {
  const el = $('ghFindings');
  const status = $('ghFindingFilter').value || 'person';
  const { findings = [], total = 0 } = await api(`${base}/github/findings?status=${encodeURIComponent(status)}`).catch(() => ({}));
  if (base !== projectBase() || status !== ($('ghFindingFilter').value || 'person')) return;
  if (!findings.length) {
    el.innerHTML = `<div class="muted sm">${status === 'person' ? 'Nothing needs you. The AI handles the rest by itself.' : 'Nothing here yet.'}</div>`;
    return;
  }
  const more = total > findings.length ? `<div class="muted xs">Showing ${findings.length} of ${total}</div>` : '';
  el.innerHTML = more + findings
    .map(
      (f) => `<div class="int-row">
        <div class="int-row-head">
          <b class="sev-${esc(f.severity)}">${esc(f.severity.toUpperCase())} · ${esc(f.title)}</b>
          <span class="muted xs">${f.confidence !== null ? `${Math.round(f.confidence * 100)}%` : ''}</span>
        </div>
        <div class="muted xs">${esc(f.repo)} · ${esc(f.path)}${f.line ? `:${f.line}` : ''} · ${esc(f.kind === 'sweep' ? 'file sweep' : f.ref)}</div>
        <div class="sm">${esc(f.body)}</div>
        ${f.reason ? `<div class="muted sm">AI check: ${esc(f.reason)}</div>` : ''}
        <div class="row gap-xs">
          ${f.github_url ? `<a class="btn ghost xs" href="${esc(f.github_url)}" target="_blank" rel="noopener">Open on GitHub</a>` : ''}
          ${['pending', 'rejected'].includes(f.status) ? `<button class="btn ${status === 'person' ? 'primary' : 'ghost'} xs" data-post="${esc(f.id)}">Open issue</button>` : ''}
          ${f.status === 'pending' ? `<button class="btn ghost xs" data-dismiss="${esc(f.id)}">Dismiss</button>` : ''}
        </div>
      </div>`,
    )
    .join('');
  el.querySelectorAll('[data-post],[data-dismiss]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      const id = btn.dataset.post || btn.dataset.dismiss;
      try {
        await api(`${base}/github/findings/${encodeURIComponent(id)}/${btn.dataset.post ? 'post' : 'dismiss'}`, { method: 'POST' });
        toast(btn.dataset.post ? 'Issue opened' : 'Dismissed');
        await loadFindings(base);
      } catch (err) {
        btn.disabled = false;
        toast(err.message);
      }
    });
  });
}

const MCP_CLIENTS = [
  { id: 'claude', label: 'Claude Code' },
  { id: 'cursor', label: 'Cursor' },
  { id: 'vscode', label: 'VS Code' },
  { id: 'opencode', label: 'OpenCode' },
  { id: 'codex', label: 'Codex (TOML)' },
];

function renderMcp(base, data) {
  const el = $('mcpServers');
  $('mcpAddBtn').hidden = !data.can_manage;
  $('mcpAddBtn').textContent = `Install MCP server on ${projectName()}`;
  $('mcpAddBtn').onclick = () => openMcpModal(base, data.can_install_stdio);
  if (!data.servers?.length) {
    el.innerHTML = `<div class="muted sm">${esc(data.error || 'No MCP servers on this project yet.')}</div>`;
    return;
  }
  el.innerHTML = data.servers
    .map((s) => {
      const allowed = new Set(s.allowed_tools || []);
      return `<div class="int-row">
        <div class="int-row-head">
          <b>${esc(s.name)}</b>
          <span class="xs ${s.status === 'ok' ? 'status-ok' : s.status === 'error' ? 'status-error' : 'muted'}">${esc(s.transport === 'stdio' ? (s.command?.length ? s.command.join(' ') : `npx ${s.package}`) : s.url)} · ${esc(s.status)}</span>
        </div>
        ${s.last_error ? `<div class="xs status-error">${esc(s.last_error)}</div>` : ''}
        <div class="int-tools">
          ${(s.tools || [])
            .map(
              (t) => `<label class="toggle-chip" title="${esc(t.description)}"><input type="checkbox" data-server="${esc(s.id)}" data-tool="${esc(t.name)}" ${allowed.has(t.name) ? 'checked' : ''} ${data.can_manage ? '' : 'disabled'} />${esc(t.name)}${t.readOnly ? '' : ' ✎'}</label>`,
            )
            .join('') || '<span class="muted xs">No tools listed yet. Press Test.</span>'}
        </div>
        <div class="row gap-xs">
          <select data-config-client="${esc(s.id)}" aria-label="Config format for ${esc(s.name)}">
            ${MCP_CLIENTS.map((c) => `<option value="${c.id}">${c.label}</option>`).join('')}
          </select>
          <button class="btn ghost xs" data-config="${esc(s.id)}">Copy config</button>
        </div>${
          data.can_manage
            ? `<div class="row gap-xs">
                <button class="btn ghost xs" data-test="${esc(s.id)}">Test</button>
                <button class="btn ghost xs" data-toggle="${esc(s.id)}">${s.enabled ? 'Disable' : 'Enable'}</button>
                <button class="btn ghost xs" data-remove="${esc(s.id)}">Remove</button>
              </div>`
            : ''
        }
      </div>`;
    })
    .join('');

  const byId = new Map(data.servers.map((s) => [s.id, s]));
  el.querySelectorAll('[data-tool]').forEach((box) => {
    box.addEventListener('change', async () => {
      const s = byId.get(box.dataset.server);
      const next = new Set(s.allowed_tools || []);
      if (box.checked) next.add(box.dataset.tool);
      else next.delete(box.dataset.tool);
      try {
        await api(`${base}/mcp-servers/${encodeURIComponent(s.id)}`, { method: 'PATCH', body: { allowed_tools: [...next] } });
        s.allowed_tools = [...next];
        toast(box.checked ? `AI-vall may use ${box.dataset.tool}` : `${box.dataset.tool} blocked`);
      } catch (err) {
        box.checked = !box.checked;
        toast(err.message);
      }
    });
  });
  el.querySelectorAll('[data-config],[data-test],[data-toggle],[data-remove]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.dataset.config || btn.dataset.test || btn.dataset.toggle || btn.dataset.remove;
      btn.disabled = true;
      try {
        if (btn.dataset.config) {
          const client = el.querySelector(`[data-config-client="${id}"]`)?.value || 'claude';
          const { text, filename } = await api(`${base}/mcp-servers/${encodeURIComponent(id)}/config?client=${encodeURIComponent(client)}`);
          await copyText(text, `Copied ${filename} config to clipboard`);
        } else if (btn.dataset.test) {
          const { server } = await api(`${base}/mcp-servers/${encodeURIComponent(id)}/test`, { method: 'POST' });
          toast(server.status === 'ok' ? `${server.tools.length} tool(s) found` : server.last_error || 'Test failed');
        } else if (btn.dataset.toggle) {
          await api(`${base}/mcp-servers/${encodeURIComponent(id)}`, { method: 'PATCH', body: { enabled: !byId.get(id).enabled } });
        } else {
          await api(`${base}/mcp-servers/${encodeURIComponent(id)}`, { method: 'DELETE' });
          toast('MCP server removed');
        }
      } catch (err) {
        toast(err.message);
      }
      if (!btn.dataset.config) await loadIntegrationsTab();
      else btn.disabled = false;
    });
  });
}

function openMcpModal(base, canStdio) {
  openModal(
    `Install MCP server on ${projectName()}`,
    `<div class="stack sm">
      <div class="row gap-xs">
        <button type="button" class="btn primary xs" data-mode="paste">Paste config</button>
        <button type="button" class="btn ghost xs" data-mode="manual">Manual</button>
      </div>
      <div data-panel="paste" class="stack xs">
        <p class="muted xs">Paste a <code>.mcp.json</code> block, <code>opencode.json</code>, Codex <code>config.toml</code>, a URL, or a launch command. Secrets are encrypted on the hub.</p>
        <textarea id="mcpConfigText" rows="7" class="code-box" placeholder='{
  "mcpServers": {
    "fetch": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-fetch@1.2.3"] }
  }
}'></textarea>
        <div class="row gap-sm"><button type="button" id="mcpPreviewBtn" class="btn sm">Preview</button></div>
        <div id="mcpPreview" class="stack xs"></div>
        <div class="row gap-sm"><button type="button" id="mcpPasteInstallBtn" class="btn primary sm" disabled>Install and test</button></div>
      </div>
      <div data-panel="manual" class="stack sm" hidden>
        <form id="mcpForm" class="stack sm">
          <label><span>Name</span><input name="name" required placeholder="e.g. fetch" /></label>
          <label><span>Type</span>
            <select name="transport">
              <option value="http">Remote server (Streamable HTTP URL)</option>
              ${canStdio ? '<option value="stdio">Local command (runs inside the hub)</option>' : ''}
            </select>
          </label>
          <label data-for="http"><span>URL</span><input name="url" placeholder="https://mcp.example.com/mcp" /></label>
          <label data-for="http"><span>Headers (JSON, stored encrypted)</span><input name="headers" placeholder='{"Authorization":"Bearer …"}' /></label>
          <label data-for="stdio" hidden><span>Command (one argument per line)</span><textarea name="command" rows="3" placeholder="npx&#10;-y&#10;@modelcontextprotocol/server-fetch@1.2.3"></textarea></label>
          <label data-for="stdio" hidden><span>Environment (JSON, stored encrypted)</span><input name="env" placeholder='{"API_KEY":"…"}' /></label>
          <p class="muted xs" data-for="stdio" hidden>Local commands run third-party code in the hub container with only PATH, an isolated HOME and the environment you set here. Paste the server's launch command, not a client installer command; npm packages need an exact version.</p>
          <div class="row gap-sm"><button class="btn primary sm" type="submit">Install and test</button></div>
        </form>
      </div>
    </div>`,
    (root) => {
      const form = root.querySelector('#mcpForm');
      const preview = root.querySelector('#mcpPreview');
      const installBtn = root.querySelector('#mcpPasteInstallBtn');
      let entries = [];

      root.querySelectorAll('[data-mode]').forEach((tab) => {
        tab.onclick = () => {
          root.querySelectorAll('[data-panel]').forEach((panel) => {
            panel.hidden = panel.dataset.panel !== tab.dataset.mode;
          });
          root.querySelectorAll('[data-mode]').forEach((btn) => {
            btn.className = `btn ${btn === tab ? 'primary' : 'ghost'} xs`;
          });
        };
      });

      const sync = () => {
        const t = form.transport.value;
        form.querySelectorAll('[data-for]').forEach((el) => {
          el.hidden = el.dataset.for !== t;
        });
      };
      form.transport.addEventListener('change', sync);
      sync();

      const json = (value) => {
        const v = String(value || '').trim();
        if (!v) return undefined;
        return JSON.parse(v);
      };
      const installed = async (server) => {
        closeModal();
        toast(
          server.status === 'ok'
            ? `Installed ${server.name} on ${projectName()}: ${server.tools.length} tool(s)`
            : `Installed on ${projectName()}, but the test failed: ${server.last_error}`,
        );
        await loadIntegrationsTab();
      };

      root.querySelector('#mcpPreviewBtn').onclick = async () => {
        const text = root.querySelector('#mcpConfigText').value.trim();
        if (!text) return toast('Paste a config, URL or command first');
        try {
          const data = await api(`${base}/mcp-servers/parse`, { method: 'POST', body: { config: text } });
          entries = data.entries;
          preview.innerHTML =
            data.warnings.map((w) => `<div class="xs status-error">${esc(w)}</div>`).join('') +
            entries
              .map(
                (entry, i) => `<label class="int-row">
                  <input type="radio" name="mcpEntry" value="${i}" ${i === 0 ? 'checked' : ''} />
                  <b>${esc(entry.name)}</b>
                  <span class="xs muted">${esc(entry.transport === 'http' ? entry.url : entry.command.join(' '))}</span>
                  <input data-entry-name="${i}" value="${esc(entry.name)}" aria-label="Name for server ${i + 1}" />
                  ${entry.requires_admin ? '<span class="xs status-error">Only admins can install local commands</span>' : ''}
                </label>`,
              )
              .join('') || '<span class="muted xs">No servers found.</span>';
          const selected = () => entries[Number(preview.querySelector('input[name=mcpEntry]:checked')?.value || 0)];
          const updateInstall = () => {
            installBtn.disabled = !selected() || Boolean(selected()?.requires_admin);
          };
          preview.querySelectorAll('input[name=mcpEntry]').forEach((box) => {
            box.addEventListener('change', updateInstall);
          });
          updateInstall();
          installBtn.onclick = async () => {
            const entry = selected();
            if (!entry) return;
            const name = preview.querySelector(`[data-entry-name="${entries.indexOf(entry)}"]`)?.value || entry.name;
            try {
              const { server } = await api(`${base}/mcp-servers`, {
                method: 'POST',
                body: { config: text, index: entries.indexOf(entry), name },
              });
              await installed(server);
            } catch (err) {
              toast(err.message);
            }
          };
          if (entries.length) toast(`${entries.length} server(s) found — review and install`);
        } catch (err) {
          toast(err.message);
        }
      };

      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        try {
          const t = form.transport.value;
          const body = { name: form.name.value, transport: t };
          if (t === 'http') {
            body.url = form.url.value.trim();
            body.headers = json(form.headers.value);
          } else {
            body.command = form.command.value.split('\n').map((a) => a.trim()).filter(Boolean);
            body.env = json(form.env.value);
          }
          const { server } = await api(`${base}/mcp-servers`, { method: 'POST', body });
          await installed(server);
        } catch (err) {
          toast(err instanceof SyntaxError ? 'Headers and environment must be valid JSON' : err.message);
        }
      });
    },
  );
}

// ---------------- MODAL HELPER ----------------

let modalReturnFocus = null;

function openModal(title, html, onMount) {
  closeMenu();
  if ($('modalBackdrop').hidden) modalReturnFocus = document.activeElement;
  $('modalTitle').textContent = title;
  $('modalBody').innerHTML = html;
  $('modalBackdrop').hidden = false;
  $('modalCloseBtn').focus();
  onMount?.($('modalBody'));
}
function closeModal() {
  $('modalBackdrop').hidden = true;
  if (modalReturnFocus?.isConnected) modalReturnFocus.focus();
}
// Captured first, so Escape closes the dialog without also leaving the TV map behind it.
document.addEventListener(
  'keydown',
  (e) => {
    if (e.key !== 'Escape' || $('modalBackdrop').hidden) return;
    e.stopImmediatePropagation();
    closeModal();
  },
  true,
);
$('modalCloseBtn').addEventListener('click', closeModal);
$('modalBackdrop').addEventListener('click', (e) => {
  if (e.target === $('modalBackdrop')) closeModal();
});

async function openNewProjectModal() {
  const { teams } = await api('/api/v1/teams');
  openModal(
    'New Project Workspace',
    `<form id="wsForm" class="stack sm">
      <label><span>Project Name</span><input name="name" required placeholder="e.g. Small Hours Games" /></label>
      <label><span>Description</span><input name="description" placeholder="Shared memory, brand & marketing slides" /></label>
      <label><span>Team</span><select name="team_id">${teams.map((t) => `<option value="${esc(t.id)}">${esc(t.name)}</option>`).join('')}</select></label>
      <label><span>Website (optional)</span><input name="website" placeholder="https://smallhours.se" /></label>
      <label><span>Repos (comma-separated)</span><input name="repos" placeholder="small-hours, android-tv" /></label>
      <button type="submit" class="btn primary">Create Workspace</button>
    </form>`,
    (body) => {
      body.querySelector('#wsForm').addEventListener('submit', async (e) => {
        e.preventDefault();
        const fd = new FormData(e.currentTarget);
        const repos = String(fd.get('repos') || '')
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
        const { workspace } = await api('/api/v1/workspaces', {
          method: 'POST',
          body: {
            name: fd.get('name'),
            description: fd.get('description'),
            team_id: fd.get('team_id'),
            website: fd.get('website'),
            repos,
          },
        });
        closeModal();
        await loadWorkspaces(workspace.slug);
        await refreshActiveTab();
        toast(`Created workspace "${workspace.name}"`);
      });
    },
  );
}

function openDeleteWorkspaceModal(ws) {
  openModal(
    'Delete project',
    `<form id="deleteWsForm" class="stack sm">
      <p class="muted sm">Permanently delete <b>${esc(ws.name)}</b> and everything in it: memories, skills, brand kit, decks, media and activity. This cannot be undone.</p>
      <label>
        <span>Type the project name to confirm</span>
        <input id="deleteWsConfirm" autocomplete="off" placeholder="${esc(ws.name)}" required />
      </label>
      <div class="row">
        <button id="deleteWsCancel" type="button" class="btn ghost">Cancel</button>
        <button id="deleteWsBtn" type="submit" class="btn danger" disabled>Delete project</button>
      </div>
    </form>`,
    (body) => {
      const confirmInput = body.querySelector('#deleteWsConfirm');
      const deleteBtn = body.querySelector('#deleteWsBtn');
      body.querySelector('#deleteWsCancel').addEventListener('click', closeModal);
      confirmInput.addEventListener('input', () => {
        deleteBtn.disabled = confirmInput.value.trim() !== ws.name;
      });
      body.querySelector('#deleteWsForm').addEventListener('submit', async (e) => {
        e.preventDefault();
        if (confirmInput.value.trim() !== ws.name) return;
        deleteBtn.disabled = true;
        try {
          await api(`/api/v1/workspaces/${encodeURIComponent(ws.slug)}`, { method: 'DELETE' });
          closeModal();
          clearProjectContent();
          await loadWorkspaces();
          connectLiveStream();
          await refreshActiveTab();
          toast(`Deleted project "${ws.name}"`);
        } catch (err) {
          deleteBtn.disabled = false;
          toast(`Could not delete project: ${err.message}`);
        }
      });
      confirmInput.focus();
    },
  );
}

// ---------------- TAB 1: MEMORY GRAPH ----------------

function initGraphView() {
  if (state.graphView) return;
  const tooltip = $('graphTooltip');

  state.graphView = new MemoryGraphView($('graphCanvas'), {
    onSelect: (node, neighbors) => {
      renderInspector(node, neighbors);
      syncDetails(node);
    },
    onHover: (node, pos) => {
      if (!node) {
        tooltip.hidden = true;
        return;
      }
      const meta = node.meta || {};
      let excerpt = meta.body || meta.description || meta.tagline || node.subtitle || '';
      if (node.type === 'brand' && meta.colors?.length) {
        excerpt = meta.colors.map((c) => `${c.name} (${c.hex})`).join(' · ');
      }
      if (excerpt.length > 150) excerpt = `${excerpt.slice(0, 148)}…`;
      tooltip.innerHTML = `
        <div class="row between">
          <span class="pill ${esc(node.type)}">${esc(node.type)}</span>
          <span class="muted xs">${node.degree || 0} links</span>
        </div>
        <div class="tt-title">${esc(node.label)}</div>
        ${excerpt ? `<div class="tt-excerpt">${esc(excerpt)}</div>` : ''}
      `;
      tooltip.hidden = false;
      const x = Math.min((pos.width || 600) - 304, Math.max(12, pos.x + 16));
      const y = Math.min((pos.height || 400) - 130, Math.max(12, pos.y + 16));
      tooltip.style.left = `${x}px`;
      tooltip.style.top = `${y}px`;
    },
  });

  $('graphSearch').addEventListener('input', (e) => state.graphView.setSearch(e.target.value));
  $('graphAllWs').addEventListener('change', () => {
    renderShell();
    connectLiveStream();
    loadGraph();
  });
  $('graphShowTags').addEventListener('change', loadGraph);
  $('graphZoomIn').addEventListener('click', () => state.graphView.zoomBy(1.25));
  $('graphZoomOut').addEventListener('click', () => state.graphView.zoomBy(0.8));
  $('tvWorkspaceSelect')?.addEventListener('change', async (e) => {
    const val = e.target.value;
    if (val === 'all') {
      $('graphAllWs').checked = true;
    } else {
      $('graphAllWs').checked = false;
      const found = state.workspaces.find((w) => w.slug === val);
      if (found) {
        state.activeWorkspace = found;
        renderShell();
      }
    }
    connectLiveStream();
    await loadGraph();
  });

  $('tvExitBtn').addEventListener('click', () => setTvMode(false));
  $('tvFitBtn').addEventListener('click', () => state.graphView.fitToScreen());
  $('tvAllWsBtn').addEventListener('click', () => {
    $('graphAllWs').checked = !$('graphAllWs').checked;
    connectLiveStream();
    loadGraph();
  });
  $('tvAutoFollowBtn').addEventListener('click', () => {
    state.liveAutoFollow = !state.liveAutoFollow;
    state.graphView.setAutoFollow(state.tvMode && state.liveAutoFollow);
    $('tvAutoFollowBtn').classList.toggle('active', state.liveAutoFollow);
    $('tvAutoFollowBtn').textContent = `Auto-Follow: ${state.liveAutoFollow ? 'ON' : 'OFF'}`;
  });
  $('tvLayoutBtn').addEventListener('click', () => {
    if (!state.graphView) return;
    const next = state.graphView.layout === 'constellation' ? 'orbit' : 'constellation';
    state.graphView.setLayout(next);
    $('layoutConstellationBtn').classList.toggle('active', next === 'constellation');
    $('layoutOrbitBtn').classList.toggle('active', next === 'orbit');
    $('tvLayoutBtn').textContent = `Layout: ${next === 'orbit' ? 'Orbit' : 'Constellation'}`;
  });
  $('tvFullscreenBtn').addEventListener('click', () => {
    if (!document.fullscreenElement) {
      document.documentElement.requestFullscreen?.().catch(() => {});
    } else {
      document.exitFullscreen?.().catch(() => {});
    }
  });
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && state.tvMode && $('modalBackdrop').hidden) {
      setTvMode(false);
    }
  });

  [$('layoutConstellationBtn'), $('layoutOrbitBtn')].forEach((btn) => {
    btn.addEventListener('click', () => {
      const mode = btn.dataset.layout;
      state.graphView.setLayout(mode);
      $('layoutConstellationBtn').classList.toggle('active', mode === 'constellation');
      $('layoutOrbitBtn').classList.toggle('active', mode === 'orbit');
    });
  });

  $('graphTypeFilters').querySelectorAll('.chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      const active = chip.classList.toggle('active');
      state.graphView.setTypeVisible(chip.dataset.type, active);
    });
  });
}

// ---------------- TV VIEW ON THE GRAPH PAGE ----------------
// Shows the real /tv page, so the web and the TV always look the same.

let graphMode = '';
let tvFrameUrl = '';
try {
  graphMode = localStorage.getItem('trail_graph_view') || '';
} catch {
  /* ignore */
}
// The TV view needs width; phones start in Explore.
if (!['tv', 'explore'].includes(graphMode)) graphMode = window.innerWidth > 900 ? 'tv' : 'explore';

function showsTv() {
  return graphMode === 'tv';
}

const tvUrl = (embed = false) =>
  `/tv${embed ? '?embed=1' : ''}#w=${encodeURIComponent($('graphAllWs').checked ? 'all' : state.activeWorkspace?.slug || 'all')}`;

/** Runs the TV page only while it is on screen. */
function renderGraphMode() {
  const on = showsTv() && state.activeTab === 'graph' && !state.tvMode;
  const url = on ? tvUrl(true) : '';
  $('tab-graph').classList.toggle('tv-view', showsTv());
  document.querySelectorAll('[data-graph-view]').forEach((b) => {
    const current = b.dataset.graphView === graphMode;
    b.classList.toggle('active', current);
    b.setAttribute('aria-pressed', String(current));
  });
  if (url !== tvFrameUrl) {
    tvFrameUrl = url;
    syncDetails(null);
    // A new frame each time: changing only the part after # would not reload the page.
    const frame = $('tvFrame').cloneNode(false);
    frame.removeAttribute('src');
    frame.hidden = !url;
    if (url) frame.src = url;
    $('tvFrame').replaceWith(frame);
  }
  if (state.graphView) state.graphView.paused = on || state.activeTab !== 'graph';
}

function setGraphMode(mode) {
  graphMode = mode;
  try {
    localStorage.setItem('trail_graph_view', mode);
  } catch {
    /* ignore */
  }
  renderGraphMode();
  renderShell();
  if (mode === 'explore') requestAnimationFrame(() => state.graphView?.resize());
}

/** In the TV view the details panel only takes space while something is selected. */
function syncDetails(node) {
  $('tab-graph').classList.toggle('has-details', Boolean(node));
  document.querySelectorAll('.details-close').forEach((b) => b.remove());
  if (!node || !showsTv()) return;
  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'btn sm details-close';
  close.textContent = 'Close details';
  close.addEventListener('click', () => syncDetails(null));
  $('graphInspector').prepend(close);
}

document.querySelectorAll('[data-graph-view]').forEach((b) => b.addEventListener('click', () => setGraphMode(b.dataset.graphView)));

window.addEventListener('message', (e) => {
  if (e.origin !== window.location.origin || e.source !== $('tvFrame').contentWindow) return;
  const { type, id } = e.data || {};
  if (type === 'trail-find') openPalette();
  if (type === 'trail-signed-out') window.location.reload();
  if (type === 'trail-failed') toast('The TV view could not load. Use Explore for now.');
  if (type !== 'trail-select') return;
  if (id && state.graphView.nodeMap.has(id)) state.graphView.focusNode(id);
  else syncDetails(null);
});

async function loadGraph() {
  const allWs = $('graphAllWs').checked;
  const tags = $('graphShowTags').checked ? '1' : '0';
  const ws = allWs ? 'all' : state.activeWorkspace?.slug || 'all';
  const data = await api(`/api/v1/graph?workspace=${encodeURIComponent(ws)}&tags=${tags}`);
  state.graphData = data;
  const statsText = `${data.stats.nodeCount} nodes · ${data.stats.edgeCount} links`;
  $('graphStats').textContent = statsText;
  if ($('tvStats')) $('tvStats').textContent = statsText;
  syncTvWorkspaceSelect();
  if ($('tvAllWsBtn')) {
    $('tvAllWsBtn').classList.toggle('active', allWs);
    $('tvAllWsBtn').textContent = allWs ? 'All Projects: ON' : 'All Projects';
  }
  state.graphView.setTvDisplayMode(state.tvMode);
  state.graphView.setData(data);
  if (tvFrameUrl && !$('tvFrame').hidden) $('tvFrame').contentWindow.postMessage({ type: 'trail-reload' }, window.location.origin);
  renderGraphMode();
  if (state.tvMode) {
    state.graphView.setLayout('constellation');
    $('layoutConstellationBtn')?.classList.add('active');
    $('layoutOrbitBtn')?.classList.remove('active');
    if ($('tvLayoutBtn')) $('tvLayoutBtn').textContent = 'Layout: Constellation';
  }
  state.graphView.resize();
}

// ---------------- LIVE MEMORY STREAM & TV MAP ----------------

function formatTimeAgo(iso) {
  const diffSec = Math.max(0, Math.floor((Date.now() - Date.parse(iso || '')) / 1000));
  if (diffSec < 5) return 'just now';
  if (diffSec < 60) return `${diffSec}s ago`;
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  return `${hrs}h ago`;
}

function toolLabel(event) {
  if (event.tool === 'check_diff' && Number(event.meta?.conflicts || 0) > 0) return 'CONFLICT';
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
  return labels[event.tool] || String(event.tool || 'event').replace(/_/g, ' ').toUpperCase();
}

function toolBadgeClass(event) {
  if (event.tool === 'check_diff' && Number(event.meta?.conflicts || 0) > 0) return 'check_diff_conflict';
  return event.tool || 'get_context';
}

function setLiveStatus(connected) {
  state.liveConnected = connected;
  [
    [$('liveStatusPill'), $('liveStatusText'), connected ? 'Live' : 'Reconnecting'],
    [$('tvLivePill'), $('tvLiveText'), connected ? 'LIVE' : 'RECONNECTING'],
  ].forEach(([pill, label, text]) => {
    if (!pill || !label) return;
    pill.classList.toggle('offline', !connected);
    label.textContent = text;
  });
}

function renderTvSpotlight(event) {
  const el = $('tvSpotlight');
  if (!el) return;
  if (!event) {
    el.innerHTML = `<div class="tv-spotlight-head">
      <span class="tv-tool-badge idle">WAITING FOR AGENT</span>
      <span class="muted sm">Code in any connected repo to watch memories light up live</span>
    </div>`;
    return;
  }
  const hits = Array.isArray(event.meta?.hits) ? event.meta.hits : [];
  const files = Array.isArray(event.meta?.files) ? event.meta.files : [];
  el.innerHTML = `
    <div class="tv-spotlight-head">
      <span class="tv-tool-badge ${esc(toolBadgeClass(event))}">${esc(toolLabel(event))}</span>
      <span class="tv-spotlight-actor">${esc(event.actor_name)} · ${esc(event.repo || event.workspace_name || event.workspace_slug)} · ${esc(formatTimeAgo(event.created_at))}</span>
    </div>
    ${event.query ? `<div class="tv-spotlight-query">${esc(event.query)}</div>` : ''}
    ${event.summary ? `<div class="tv-spotlight-summary">${esc(event.summary)}</div>` : ''}
    ${files.length ? `<div class="live-event-meta">Files: ${esc(files.slice(0, 4).join(', '))}</div>` : ''}
    ${
      hits.length
        ? `<div class="tv-spotlight-hits">${hits
            .slice(0, 7)
            .map((h) => `<span class="tv-hit-chip ${esc(h.type || 'learning')}">${esc(h.title)}</span>`)
            .join('')}</div>`
        : ''
    }
  `;
}

function renderLiveFeeds() {
  const events = state.liveEvents || [];
  if ($('liveEventCount')) {
    $('liveEventCount').textContent = `${events.length} event${events.length === 1 ? '' : 's'}`;
  }
  const buildItems = (list, limit) => {
    if (!list.length) {
      return '<div class="muted xs">No live agent calls yet. Ask an agent to code or run <code>get_context</code>.</div>';
    }
    return list
      .slice(0, limit)
      .map(
        (ev) => `<button type="button" class="live-event-item" data-event-id="${esc(ev.id)}">
          <div class="live-event-top">
            <span class="tv-tool-badge ${esc(toolBadgeClass(ev))}">${esc(toolLabel(ev))}</span>
            <span class="muted xs">${esc(formatTimeAgo(ev.created_at))}</span>
          </div>
          <div class="live-event-summary">${esc(ev.summary || ev.query || ev.tool)}</div>
          <div class="live-event-meta">${esc(ev.actor_name)} · ${esc(ev.repo || ev.workspace_slug || '')}</div>
        </button>`,
      )
      .join('');
  };

  const bindClicks = (container) => {
    if (!container) return;
    container.querySelectorAll('.live-event-item').forEach((btn) => {
      btn.addEventListener('click', () => {
        const ev = state.liveEvents.find((x) => x.id === btn.dataset.eventId);
        if (!ev || !state.graphView) return;
        state.graphView.triggerLiveEvent(ev);
        const focusIds = (ev.node_ids || []).filter((id) => !id.startsWith('ws:'));
        if (focusIds.length) state.graphView.focusNodeSet(focusIds);
        renderTvSpotlight(ev);
      });
    });
  };

  if ($('liveInspectorFeed')) {
    $('liveInspectorFeed').innerHTML = buildItems(events, 12);
    bindClicks($('liveInspectorFeed'));
  }
  if ($('tvFeedList')) {
    $('tvFeedList').innerHTML = buildItems(events, 10);
    bindClicks($('tvFeedList'));
  }
  renderTvSpotlight(events[0] || null);
}

let liveRetryTimer = null;
let liveRetries = 0;

function connectLiveStream() {
  clearTimeout(liveRetryTimer);
  if (state.liveSource) {
    state.liveSource.close();
    state.liveSource = null;
  }
  const allWs = $('graphAllWs')?.checked;
  const ws = allWs ? 'all' : state.activeWorkspace?.slug || 'all';
  setLiveStatus(false);

  const es = new EventSource(`/api/v1/live/stream?workspace=${encodeURIComponent(ws)}`);
  state.liveSource = es;

  es.addEventListener('open', () => {
    liveRetries = 0;
    setLiveStatus(true);
  });
  es.addEventListener('error', () => {
    setLiveStatus(false);
    // The browser retries a dropped connection, but gives up for good on any answer that is not 200.
    if (es !== state.liveSource || es.readyState !== EventSource.CLOSED || $('appShell').hidden) return;
    clearTimeout(liveRetryTimer);
    liveRetryTimer = setTimeout(connectLiveStream, retryDelay(++liveRetries));
  });

  es.addEventListener('hello', (msg) => {
    setLiveStatus(true);
    try {
      const payload = JSON.parse(msg.data);
      state.liveEvents = payload.history || [];
      renderLiveFeeds();
    } catch {
      /* ignore */
    }
  });

  es.addEventListener('memory_event', async (msg) => {
    setLiveStatus(true);
    try {
      const ev = JSON.parse(msg.data);
      state.liveEvents = [ev, ...(state.liveEvents || []).filter((x) => x.id !== ev.id)].slice(0, 40);
      renderLiveFeeds();
      if (ev.meta?.graphChanged && state.activeTab === 'graph') {
        await loadGraph();
      }
      if (state.graphView) {
        state.graphView.triggerLiveEvent(ev);
      }
    } catch {
      /* ignore */
    }
  });
}

function setTvMode(enabled) {
  state.tvMode = Boolean(enabled);
  renderGraphMode();
  document.body.classList.toggle('tv-mode', state.tvMode);
  $('tvHud').hidden = !state.tvMode;
  if (state.graphView) {
    state.graphView.setTvDisplayMode(state.tvMode);
    state.graphView.setAutoFollow(state.tvMode && state.liveAutoFollow);
    if (state.tvMode) {
      state.graphView.setLayout('constellation');
      $('layoutConstellationBtn')?.classList.add('active');
      $('layoutOrbitBtn')?.classList.remove('active');
      if ($('tvLayoutBtn')) $('tvLayoutBtn').textContent = 'Layout: Constellation';
    }
    requestAnimationFrame(() => {
      state.graphView.resize();
      setTimeout(() => state.graphView.fitToScreen(), 90);
    });
  }
  const slug = state.activeWorkspace?.slug;
  const allFlag = $('graphAllWs')?.checked ? '&all=1' : '';
  if (state.tvMode) {
    const hash = slug ? `#w=${encodeURIComponent(slug)}&tv=1${allFlag}` : `#tv=1${allFlag}`;
    window.history.replaceState({}, '', `/live${hash}`);
  } else if (window.location.pathname === '/live' || window.location.hash.includes('tv=1')) {
    const hash = slug ? `#w=${encodeURIComponent(slug)}&tab=graph` : '#tab=graph';
    window.history.replaceState({}, '', `/${hash}`);
  }
  renderLiveFeeds();
}

function openPairTvModal(prefill = '') {
  openModal(
    'Pair a TV Display',
    `<form id="pairTvForm" class="stack sm">
      <p class="muted sm">Open the <b>Trail Live TV</b> app (or <code>${esc(state.publicUrl || window.location.origin)}/tv</code>) on your TV and enter the 6-character code shown on screen.</p>
      <label>
        <span>TV Pairing Code</span>
        <input id="pairCodeInput" required placeholder="ABC-123" value="${esc(prefill)}" style="text-transform:uppercase;letter-spacing:0.14em;font-family:monospace;font-size:18px" />
      </label>
      <div id="pairTvErr" class="error-banner" hidden></div>
      <div class="row gap-sm">
        <button type="submit" class="btn primary">Authorize TV</button>
        <a href="/download/trail-tv.apk" class="btn ghost" download>Download Android TV APK</a>
      </div>
    </form>`,
    (body) => {
      const form = body.querySelector('#pairTvForm');
      const input = body.querySelector('#pairCodeInput');
      const errEl = body.querySelector('#pairTvErr');
      input.focus();
      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        errEl.hidden = true;
        try {
          const res = await api(`/api/v1/tv/pair/${encodeURIComponent(input.value.trim())}/approve`, {
            method: 'POST',
          });
          closeModal();
          toast(`TV ${res.code} paired!`);
        } catch (err) {
          errEl.textContent = err.message;
          errEl.hidden = false;
        }
      });
    },
  );
}

function openCopyTvLinkModal() {
  const slug = state.activeWorkspace?.slug || 'all';
  const origin = state.publicUrl || window.location.origin;
  const tvUrl = `${origin}/tv${slug && slug !== 'all' ? `#w=${encodeURIComponent(slug)}` : ''}`;
  const apkUrl = `${origin}/download/trail-tv.apk`;
  openModal(
    'TV Live Map & Android TV App',
    `<div class="stack sm">
      <p class="muted sm">Dedicated TV-only view with a simple project dropdown and live memory cascades.</p>
      <label>
        <span>Dedicated TV URL (supports Pair TV code)</span>
        <input id="tvStandardUrl" readonly value="${esc(tvUrl)}" />
      </label>
      <label>
        <span>Android TV APK (for Downloader app / sideload)</span>
        <input id="tvApkUrl" readonly value="${esc(apkUrl)}" />
      </label>
      <div class="row gap-sm" style="flex-wrap:wrap">
        <button id="copyStdTvBtn" type="button" class="btn primary">Copy TV URL</button>
        <a href="/download/trail-tv.apk" class="btn ghost" download>Download APK</a>
        <button id="openPairFromModalBtn" type="button" class="btn ghost">Pair TV Code</button>
        <button id="genAutoTvBtn" type="button" class="btn ghost">Generate Auto-Login Link</button>
      </div>
      <div id="autoTvBox" class="token-reveal" hidden></div>
    </div>`,
    (body) => {
      body.querySelector('#copyStdTvBtn').addEventListener('click', async () => {
        await navigator.clipboard.writeText(tvUrl);
        toast('TV Live Map URL copied');
      });
      body.querySelector('#openPairFromModalBtn').addEventListener('click', () => {
        closeModal();
        openPairTvModal();
      });
      body.querySelector('#genAutoTvBtn').addEventListener('click', async () => {
        const created = await api('/api/v1/tokens', {
          method: 'POST',
          body: { name: `TV Live Map (${slug})`, workspace: slug === 'all' ? undefined : slug },
        });
        const sep = tvUrl.includes('#') ? '&' : '#';
        const autoUrl = `${tvUrl}${sep}token=${encodeURIComponent(created.token)}`;
        const box = body.querySelector('#autoTvBox');
        box.hidden = false;
        box.innerHTML = `<b>Auto-login TV URL (token shown once):</b><br/><code>${esc(autoUrl)}</code><div style="margin-top:8px"><button id="copyAutoTvBtn" type="button" class="btn primary sm">Copy Auto-Login Link</button></div>`;
        box.querySelector('#copyAutoTvBtn').addEventListener('click', async () => {
          await navigator.clipboard.writeText(autoUrl);
          toast('Auto-login TV link copied');
        });
      });
    },
  );
}

function renderInspector(node, neighbors) {
  const el = $('graphInspector');
  if (!node) {
    el.innerHTML = `<div class="inspector-empty">
      <h3>Memory Knowledge Graph</h3>
      <p class="muted">Select any node to inspect its memory, rules, connected files, or link it to other learnings.</p>
    </div>
    <div class="live-sidebar-section">
      <div class="live-sidebar-head">
        <span>Live Memory Trail</span>
        <span class="muted xs" id="liveEventCount">0 events</span>
      </div>
      <div id="liveInspectorFeed" class="live-feed-list"></div>
    </div>`;
    renderLiveFeeds();
    return;
  }

  const meta = node.meta || {};
  let details = '';
  let actions = '';

  if (node.type === 'learning' || node.type === 'rule' || node.type === 'skill') {
    const tagsHtml = (meta.tags || []).map((t) => `<span class="tag">#${esc(t)}</span>`).join('');
    const filesHtml = (meta.files || []).map((f) => `<span class="tag">${esc(f)}</span>`).join('');
    details = `
      <div class="body-box">${esc(meta.body)}</div>
      ${meta.description ? `<p class="muted sm"><b>When to use:</b> ${esc(meta.description)}</p>` : ''}
      ${tagsHtml ? `<div class="tag-row">${tagsHtml}</div>` : ''}
      ${filesHtml ? `<div class="stack xs"><span class="muted xs">Touched files</span><div class="tag-row">${filesHtml}</div></div>` : ''}
      <p class="muted xs">Author: ${esc(meta.author_name)} · Used ${meta.reuse_count || 0}×</p>
    `;
    actions = `
      <div class="row gap-xs">
        <button id="inspEditBtn" class="btn ghost sm flex-1">Edit</button>
        <button id="inspLinkBtn" class="btn ghost sm flex-1">Link Memory</button>
        <button id="inspDelBtn" class="btn danger sm">Delete</button>
      </div>
    `;
  } else if (node.type === 'brand') {
    const swatches = (meta.colors || [])
      .map((c) => `<span class="pill" style="border-left:10px solid ${esc(c.hex)}">${esc(c.name)} ${esc(c.hex)}</span>`)
      .join('');
    details = `
      ${meta.website ? `<p class="sm"><b>Website:</b> ${esc(meta.website)}</p>` : ''}
      ${meta.tagline ? `<p class="muted sm">${esc(meta.tagline)}</p>` : ''}
      <div class="tag-row">${swatches}</div>
    `;
    actions = `<button id="inspOpenBrand" class="btn primary sm">Open Brand Kit →</button>`;
  } else if (node.type === 'deck') {
    details = `
      <p class="sm">${meta.slideCount || 0} slides · ${meta.feedbackCount || 0} feedback notes</p>
      ${meta.subtitle ? `<p class="muted sm">${esc(meta.subtitle)}</p>` : ''}
    `;
    actions = `<button id="inspOpenDeck" class="btn primary sm">Open in Slide Studio →</button>`;
  } else if (node.type === 'repo') {
    details = `<p class="muted sm">This project's repo: every memory in the project belongs to it${meta.github ? ', and AI works on it on GitHub' : ''}.</p>`;
    actions = `<button id="inspRepoPick" class="btn ghost sm">Change project repo →</button>`;
  } else if (node.type === 'workspace') {
    details = `<p class="muted sm">${esc(meta.description || 'Project workspace')}</p>`;
    actions = `<button id="inspConnectBtn" class="btn ghost sm">Connect Project / MCP →</button>`;
  }

  const neighborHtml = neighbors.length
    ? `<div class="stack xs">
        <span class="muted xs bold">Connected (${neighbors.length})</span>
        ${neighbors
          .slice(0, 14)
          .map(
            (nb) => `<button class="neighbor-btn" data-jump="${esc(nb.node.id)}">
              <span>${esc(nb.node.label)}</span>
              <span class="pill ${esc(nb.node.type)}">${esc(nb.relation)}</span>
            </button>`,
          )
          .join('')}
      </div>`
    : '';

  el.innerHTML = `
    <div class="stack sm">
      <div class="row between">
        <span class="pill ${esc(node.type)}">${esc(node.type)}</span>
        <span class="muted xs">${node.degree || 0} links</span>
      </div>
      <h3>${esc(node.label)}</h3>
      ${node.subtitle ? `<p class="muted sm">${esc(node.subtitle)}</p>` : ''}
    </div>
    ${details}
    ${actions}
    ${neighborHtml}
  `;

  el.querySelectorAll('[data-jump]').forEach((b) => {
    b.addEventListener('click', () => state.graphView.focusNode(b.dataset.jump));
  });

  el.querySelector('#inspOpenBrand')?.addEventListener('click', () => switchTab('brand'));
  el.querySelector('#inspOpenDeck')?.addEventListener('click', () => {
    if (!mayReplaceDeck()) return;
    state.activeDeck = null;
    switchTab('slides');
  });
  el.querySelector('#inspConnectBtn')?.addEventListener('click', () => switchTab('connect'));
  el.querySelector('#inspRepoPick')?.addEventListener('click', () => switchTab('integrations'));

  el.querySelector('#inspEditBtn')?.addEventListener('click', () => {
    openMemoryModal({ id: node.entityId, ...meta, title: node.label, workspaceSlug: node.workspaceSlug });
  });
  el.querySelector('#inspDelBtn')?.addEventListener('click', async () => {
    if (!confirm(`Delete memory "${node.label}"?`)) return;
    await api(`/api/v1/workspaces/${encodeURIComponent(node.workspaceSlug)}/learnings/${encodeURIComponent(node.entityId)}`, {
      method: 'DELETE',
    });
    toast('Memory deleted');
    await loadWorkspaces();
    await loadGraph();
  });
  el.querySelector('#inspLinkBtn')?.addEventListener('click', () => openLinkModal(node));
}

async function openLinkModal(fromNode) {
  const { learnings } = await api(`/api/v1/workspaces/${encodeURIComponent(fromNode.workspaceSlug)}/learnings`);
  const others = learnings.filter((l) => l.id !== fromNode.entityId);
  if (!others.length) {
    toast('Add at least one more memory to link them');
    return;
  }
  openModal(
    `Link "${fromNode.label}"`,
    `<form id="linkForm" class="stack sm">
      <label><span>Relation</span>
        <select name="relation">
          <option value="relates_to">Relates to</option>
          <option value="depends_on">Depends on</option>
          <option value="derived_from">Derived from</option>
          <option value="replaces">Replaces</option>
        </select>
      </label>
      <label><span>Target Memory</span>
        <select name="to_id">${others.map((o) => `<option value="${esc(o.id)}">${esc(o.title)}</option>`).join('')}</select>
      </label>
      <button type="submit" class="btn primary">Create Link</button>
    </form>`,
    (body) => {
      body.querySelector('#linkForm').addEventListener('submit', async (e) => {
        e.preventDefault();
        const fd = new FormData(e.currentTarget);
        await api(`/api/v1/workspaces/${encodeURIComponent(fromNode.workspaceSlug)}/links`, {
          method: 'POST',
          body: {
            from_id: fromNode.entityId,
            to_id: fd.get('to_id'),
            relation: fd.get('relation'),
          },
        });
        closeModal();
        toast('Memory link created');
        await loadGraph();
      });
    },
  );
}

// ---------------- TAB 2: MEMORIES & SKILLS ----------------

async function loadMemories() {
  if (!state.activeWorkspace) return;
  const q = $('memSearch').value.trim();
  const kind = $('memKindFilter').value;
  const params = new URLSearchParams();
  if (q) params.set('q', q);
  if (kind && kind !== 'all') params.set('kind', kind);
  // Only the newest request may fill the list, whatever order the answers arrive in.
  const seq = ++state.memoriesSeq;
  const { slug } = state.activeWorkspace;
  const { learnings } = await api(`/api/v1/workspaces/${encodeURIComponent(slug)}/learnings?${params}`);
  if (seq !== state.memoriesSeq || !isActiveProject(slug)) return;
  state.learnings = learnings;

  const list = $('memoriesList');
  if (!learnings.length) {
    list.innerHTML = `<div class="card muted">No memories in this workspace yet. Add one manually or let your coding agent save learnings via <code>save_learning</code>.</div>`;
    return;
  }

  list.innerHTML = learnings
    .map((l) => {
      const badge = l.kind === 'skill' ? 'skill' : l.always_follow ? 'rule' : 'learning';
      const label = l.kind === 'skill' ? 'Skill' : l.always_follow ? 'Always Follow' : 'Learning';
      return `<article class="card mem-card">
        <div class="row between">
          <div class="row gap-xs">
            <span class="pill ${badge}">${label}</span>
            ${l.scope === 'personal' ? '<span class="pill">Personal</span>' : ''}
          </div>
          <span class="muted xs">${l.repo ? `${esc(l.repo)} · ` : ''}${l.reuse_count}× used</span>
        </div>
        <button class="mem-title" type="button" aria-expanded="false">${esc(l.title)}</button>
        <div class="mem-body">${esc(l.body)}</div>
        <div class="mem-more">
          <div class="tag-row">
            ${l.tags.map((t) => `<span class="tag">#${esc(t)}</span>`).join('')}
            ${l.files.map((f) => `<span class="tag">${esc(f)}</span>`).join('')}
          </div>
          <div class="row between">
            <span class="muted xs">${esc(l.author_name)}</span>
            <div class="row gap-xs">
              <button class="btn ghost xs" data-edit-mem="${esc(l.id)}">Edit</button>
              <button class="btn danger xs" data-del-mem="${esc(l.id)}">Delete</button>
            </div>
          </div>
        </div>
      </article>`;
    })
    .join('');

  list.querySelectorAll('.mem-title').forEach((b) => {
    b.addEventListener('click', () => {
      const open = b.closest('.mem-card').classList.toggle('open');
      b.setAttribute('aria-expanded', String(open));
    });
  });
  list.querySelectorAll('[data-edit-mem]').forEach((b) => {
    b.addEventListener('click', () => {
      const item = state.learnings.find((x) => x.id === b.dataset.editMem);
      if (item) openMemoryModal(item);
    });
  });
  list.querySelectorAll('[data-del-mem]').forEach((b) => {
    b.addEventListener('click', async () => {
      const item = state.learnings.find((x) => x.id === b.dataset.delMem);
      if (!item || !confirm(`Delete "${item.title}"?`)) return;
      await api(
        `/api/v1/workspaces/${encodeURIComponent(state.activeWorkspace.slug)}/learnings/${encodeURIComponent(item.id)}`,
        { method: 'DELETE' },
      );
      toast('Deleted');
      await loadWorkspaces();
      await loadMemories();
    });
  });
}

$('memSearch').addEventListener('input', loadMemories);
$('memKindFilter').addEventListener('change', loadMemories);

const AI_SUGGESTION_LABELS = {
  sharpen: 'Sharpen',
  merge: 'Merge duplicate',
  stale: 'Possibly stale',
  link: 'Link related',
};

const AI_INTERVALS = [15, 30, 60, 180, 360, 720, 1440, 10080];
const intervalLabel = (m) => {
  const [n, unit] = m % 1440 === 0 ? [m / 1440, 'day'] : m % 60 === 0 ? [m / 60, 'hour'] : [m, 'minute'];
  return n === 1 ? `Every ${unit}` : `Every ${n} ${unit}s`;
};

/** The AI column on the Memories page. Built new each time, so a late answer for another project cannot land in it. */
function mountAiPanel() {
  const slug = state.activeWorkspace?.slug;
  if (!slug) return;
  const base = `/api/v1/workspaces/${encodeURIComponent(slug)}/curation`;

  const root = document.createElement('div');
  root.className = 'stack ai-panel';
  root.innerHTML = `<h2>AI suggestions</h2>
       <div class="ai-run">
         <p id="aiStatus" class="muted sm" role="status">Loading…</p>
         <button id="runAiBtn" class="btn primary" type="button" disabled>Check now</button>
       </div>
       <section id="aiQueueSection" class="stack sm" hidden>
         <div><h4>Up next</h4><p class="muted sm">Each check, every project gets its best-ranked task. What ran last on a project ranks lower next time.</p></div>
         <div id="aiQueue" class="ai-models"></div>
       </section>
       <section class="stack sm">
         <h4>To review <span id="aiReviewCount" class="muted"></span></h4>
         <div id="aiSuggestions" class="stack sm"></div>
       </section>
       <section class="stack sm">
         <div><h4>Only ${esc(state.activeWorkspace.name)}</h4><p class="muted sm">Turn AI off for this project only.</p></div>
         <div id="aiProject" class="ai-models"></div>
       </section>
       <section class="stack sm">
         <div><h4>Automatic checks</h4><p class="muted sm">These apply to every project.</p></div>
         <div id="aiSchedules" class="ai-models"></div>
       </section>
       <section class="stack sm">
         <div><h4>What AI does on its own</h4><p class="muted sm">These apply to every project.</p></div>
         <div id="aiOptions" class="ai-models"></div>
       </section>
       <section class="stack sm">
         <div class="row between"><h4>AI engine</h4><div id="aiAllSwitch"></div></div>
         <div id="aiTargets" class="ai-models"></div>
       </section>
       <details>
         <summary>Changes made by AI <span id="aiAppliedCount" class="muted"></span></summary>
         <div id="aiAutoApplied" class="stack sm"></div>
       </details>
       <details>
         <summary>Settings</summary>
         <dl id="aiSettings" class="ai-settings"></dl>
       </details>`;
  $('aiPanel').replaceChildren(root);

  const statusEl = root.querySelector('#aiStatus');
  const listEl = root.querySelector('#aiSuggestions');
  const autoEl = root.querySelector('#aiAutoApplied');
  const runBtn = root.querySelector('#runAiBtn');
  const targetsEl = root.querySelector('#aiTargets');
  const allEl = root.querySelector('#aiAllSwitch');
  const schedulesEl = root.querySelector('#aiSchedules');
  const optionsEl = root.querySelector('#aiOptions');
  const projectEl = root.querySelector('#aiProject');
  let running = false;
  let paused = true;

  // Shows which engine powers each AI function without exposing raw server addresses.
  function renderTargets(targets, chat = {}) {
    const anyOn = targets.some((t) => t.enabled);
    const claude = targets.find((t) => t.id === 'claude-code' && t.enabled);
    const hasGateway = targets.some((t) => t.id !== 'claude-code' && t.enabled);
    const fnMap = chat?.claude?.functions || claude?.functions || {};
    const routeLabel = (fn) => {
      if (claude && fnMap[fn] !== false) return `Claude Code (${claude.model})`;
      if (hasGateway) return 'AI Gateway';
      return 'Not configured';
    };
    const rows = [
      { name: 'Memory improver', engine: routeLabel('memory') },
      { name: 'GitHub issues & reviews', engine: routeLabel('github') },
    ];
    targetsEl.innerHTML =
      rows
        .map(
          (r) => `<div class="ai-model">
            <span class="grow"><b>${esc(r.name)}</b><small>${esc(r.engine)}</small></span>
            <span class="muted sm">${r.engine === 'Not configured' ? 'Off' : 'On'}</span>
          </div>`,
        )
        .join('') +
      `<div class="row" style="margin-top:4px"><button type="button" class="btn ghost xs" id="aiOpenProvidersBtn">Configure in AI providers →</button></div>`;
    allEl.innerHTML = `<span class="muted sm">${anyOn ? 'On' : 'Off'} · switch in the menu</span>`;
    targetsEl.querySelector('#aiOpenProvidersBtn')?.addEventListener('click', () => switchTab('ai'));
  }

  // Two schedules for the whole hub: memories and GitHub. Admins change them; others just see them.
  // Up next: each project's ranked tasks, best project first (src/ai-priority.js).
  function renderQueue(worker) {
    const rows = worker.queue || [];
    root.querySelector('#aiQueueSection').hidden = !rows.length;
    const busy = worker.current?.workspaceSlug || '';
    const where = (q) => (q.repo ? ` in ${q.repo}` : '');
    root.querySelector('#aiQueue').innerHTML = rows
      .map((q) => {
        const later = (q.next || []).map((n) => `${n.intent}${where(n)}: ${n.why}`).join(' · ');
        return `<div class="ai-model${q.rank ? '' : ' muted'}">
          <span class="grow"><b>${q.star ? '★ ' : q.rank ? `${q.rank}. ` : ''}${esc(q.intent)}${esc(where(q))} · ${esc(q.workspace)}</b><small>${esc(q.rank ? q.why : `Nothing due: ${q.why}`)}${later ? ` · later: ${esc(later)}` : ''}</small></span>
          <span class="muted sm">${q.slug === busy ? 'Working now' : ''}</span>
        </div>`;
      })
      .join('');
  }

  function renderSchedules(schedules) {
    const isAdmin = state.user?.role === 'admin';
    const when = (iso) => new Date(iso).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' });
    const note = (s, missing) => {
      if (!s.available) return missing;
      if (!s.enabled) return 'Off. Nothing runs on its own.';
      if (paused) return 'Waiting: AI is off.';
      if (!s.nextRunAt) return 'Running soon';
      return `Next: ${Date.parse(s.nextRunAt) <= Date.now() ? 'now' : when(s.nextRunAt)}${s.lastRunAt ? ` · Last: ${when(s.lastRunAt)}` : ''}`;
    };
    schedulesEl.innerHTML = [
      ['memory', 'Improve memories', 'Turned off on this server.'],
      ['github', 'Check GitHub repos', 'GitHub is not set up on this server.'],
    ]
      .filter(([id]) => schedules?.[id])
      .map(([id, name, missing]) => {
        const s = schedules[id];
        const minutes = Math.round(s.intervalMs / 60000);
        const choices = [...new Set([...AI_INTERVALS, minutes])].sort((a, b) => a - b);
        const canEdit = isAdmin && s.available;
        return `<div class="ai-model ai-schedule">
          <span class="grow"><b>${name}</b><small>${esc(note(s, missing))}</small></span>
          ${
            canEdit
              ? `<select class="input" aria-label="How often: ${name}" data-schedule="${id}"${s.enabled ? '' : ' disabled'}>${choices
                  .map((m) => `<option value="${m}"${m === minutes ? ' selected' : ''}>${intervalLabel(m)}</option>`)
                  .join('')}</select>
                <button class="switch" type="button" role="switch" aria-checked="${s.enabled}" aria-label="${name}" data-schedule-switch="${id}"></button>`
              : s.available && s.enabled
                ? `<span class="muted sm">${intervalLabel(minutes)}</span>`
                : ''
          }
        </div>`;
      })
      .join('');
    const save = async (el, body, focus) => {
      el.disabled = true;
      try {
        await api(`${base}/schedule`, { method: 'POST', body });
        toast('Schedule saved');
      } catch (err) {
        toast(err.message);
      }
      await render().catch((err) => toast(err.message));
      root.querySelector(focus)?.focus();
    };
    schedulesEl.querySelectorAll('[data-schedule]').forEach((el) =>
      el.addEventListener('change', () =>
        save(el, { target: el.dataset.schedule, interval_minutes: Number(el.value) }, `[data-schedule="${el.dataset.schedule}"]`),
      ),
    );
    schedulesEl.querySelectorAll('[data-schedule-switch]').forEach((el) =>
      el.addEventListener('click', () =>
        save(
          el,
          { target: el.dataset.scheduleSwitch, enabled: el.getAttribute('aria-checked') !== 'true' },
          `[data-schedule-switch="${el.dataset.scheduleSwitch}"]`,
        ),
      ),
    );
  }

  /** This project's switches. A note shows when the same thing is off for every project. */
  function renderProject(project, schedules, options) {
    if (!project) return;
    const memoryOff = schedules && !schedules.memory.enabled;
    const issuesOff = options?.issues.value === 'off' || (schedules && !schedules.github.enabled);
    const everywhere = 'Off for every project in the settings below.';
    projectEl.innerHTML = [
      ['memory', 'Improve memories', memoryOff ? everywhere : 'Check now still works when this is off.'],
      ['issues', 'Solve GitHub issues', issuesOff ? everywhere : 'Covers all repos in this project.'],
    ]
      .map(
        ([id, name, hint]) => `<div class="ai-model"><span class="grow"><b>${name}</b><small>${hint}</small></span>
          <span class="muted sm">${project[id] ? 'On' : 'Off'}</span>
          ${project.can_manage ? `<button class="switch" type="button" role="switch" aria-checked="${project[id]}" aria-label="${name} in this project" data-project-option="${id}"></button>` : ''}
        </div>`,
      )
      .join('');
    projectEl.querySelectorAll('[data-project-option]').forEach((el) =>
      el.addEventListener('click', async () => {
        const option = el.dataset.projectOption;
        el.disabled = true;
        try {
          await api(`${base}/project`, { method: 'POST', body: { option, enabled: el.getAttribute('aria-checked') !== 'true' } });
          toast('Choice saved');
        } catch (err) {
          toast(err.message);
        }
        await render().catch((err) => toast(err.message));
        root.querySelector(`[data-project-option="${option}"]`)?.focus();
      }),
    );
  }

  function renderOptions(options) {
    if (!options) return;
    const isAdmin = state.user?.role === 'admin';
    const { accept, issues } = options;
    const scopes = [['off', 'Off'], ['own', 'Issues AI opened'], ['team', 'Also team issues']];
    const row = (name, hint, control) =>
      `<div class="ai-model ai-schedule"><span class="grow"><b>${name}</b><small>${hint}</small></span>${control}</div>`;
    optionsEl.innerHTML =
      row(
        'Accept improvements',
        accept.available ? 'You can undo each change. Rules, skills and unsafe changes wait for you.' : 'Turned off on this server.',
        isAdmin && accept.available
          ? `<button class="switch" type="button" role="switch" aria-checked="${accept.value === 'on'}" aria-label="Accept improvements" data-option="accept"></button>`
          : `<span class="muted sm">${accept.value === 'on' ? 'On' : 'Off'}</span>`,
      ) +
      row(
        'Solve GitHub issues',
        issues.available ? 'AI opens a pull request. If it cannot solve an issue, the repo owner gets it.' : 'Turned off or not set up on this server.',
        isAdmin && issues.available
          ? `<select class="input" aria-label="Solve GitHub issues" data-option="issues">${scopes
              .map(([v, label]) => `<option value="${v}"${v === issues.value ? ' selected' : ''}>${label}</option>`)
              .join('')}</select>`
          : `<span class="muted sm">${scopes.find(([v]) => v === issues.value)?.[1] || 'Off'}</span>`,
      );
    optionsEl.querySelectorAll('[data-option]').forEach((el) =>
      el.addEventListener(el.tagName === 'SELECT' ? 'change' : 'click', async () => {
        const option = el.dataset.option;
        const value = el.tagName === 'SELECT' ? el.value : el.getAttribute('aria-checked') === 'true' ? 'off' : 'on';
        el.disabled = true;
        try {
          await api(`${base}/option`, { method: 'POST', body: { option, value } });
          toast('Choice saved');
        } catch (err) {
          toast(err.message);
        }
        await render().catch((err) => toast(err.message));
        root.querySelector(`[data-option="${option}"]`)?.focus();
      }),
    );
  }

  async function render() {
    const [{ suggestions }, { suggestions: autoApplied }, status] = await Promise.all([
      api(`${base}/suggestions`),
      api(`${base}/suggestions?status=auto_applied&limit=30`),
      api(`${base}/status`),
    ]);
    renderAutoApplied(autoApplied);
    const worker = status.worker || {};
    const targets = status.chat.targets || [];
    paused = Boolean(worker.chatPaused);
    renderTargets(targets, status.chat);
    renderSchedules(worker.schedules);
    renderQueue(worker);
    renderOptions(status.options);
    renderProject(status.project, worker.schedules, status.options);
    runBtn.disabled = running || paused;

    const failed = worker.consecutiveFailures || 0;
    const lastCheck = worker.lastRunAt ? `Last check: ${new Date(worker.lastRunAt).toLocaleString()}.` : 'No checks yet.';
    statusEl.classList.toggle('status-error', !paused && failed > 0);
    statusEl.textContent = paused
      ? 'AI is off. Turn it on in the menu or AI providers to check your memories.'
      : failed
        ? `The last ${failed === 1 ? 'check' : `${failed} checks`} failed. The hub will try again. ${lastCheck}`
        : `${lastCheck} AI looks for memories to improve, merge or link.`;

    const gh = status.github;
    const settings = [
      ['Search model', status.embeddings.enabled ? status.embeddings.model : 'Off'],
    ];
    if (status.curation.enabled) {
      settings.push(
        ['Memories per check', status.curation.batchSize],
        ['Most edits per check', status.curation.maxAutoPerPass],
        ['Most links per check', status.curation.maxLinksPerPass],
      );
    }
    if (gh?.enabled) {
      settings.push(
        ['Files read per GitHub check', gh.sweepFilesPerPass],
        ['Pull requests per check', gh.maxPRsPerPass],
        ['Most GitHub fixes per day', gh.maxFixesPerDay],
      );
    }
    root.querySelector('#aiSettings').innerHTML = settings
      .map(([name, value]) => `<div><dt>${esc(name)}</dt><dd>${esc(value)}</dd></div>`)
      .join('');
    root.querySelector('#aiReviewCount').textContent = suggestions.length;
    root.querySelector('#aiAppliedCount').textContent = autoApplied.length >= 30 ? '30 latest' : autoApplied.length;

    if (!suggestions.length) {
      listEl.innerHTML = '<div class="card muted">Nothing to review.</div>';
      return;
    }
    listEl.innerHTML = suggestions
      .map((s) => {
        const detail =
          s.kind === 'sharpen'
            ? `<p class="sm"><b>Proposed title:</b> ${esc(s.title)}</p><div class="mem-body sm">${esc(s.body)}</div>`
            : s.kind === 'merge'
              ? `<p class="sm">Merge into: ${esc(s.duplicate_title || s.duplicate_of)}</p>`
              : s.kind === 'link'
                ? `<p class="sm">Link to: ${esc(s.duplicate_title || s.duplicate_of)}</p>`
                : '';
        return `<article class="card">
          <div class="row between">
            <span class="pill">${esc(AI_SUGGESTION_LABELS[s.kind] || s.kind)}</span>
            <span class="muted xs">${esc(new Date(s.created_at).toLocaleString())}</span>
          </div>
          <h4>${esc(s.learning_title || s.learning_id)}</h4>
          ${detail}
          <p class="muted sm">${esc(s.rationale)}</p>
          <div class="row gap-xs">
            <button class="btn primary xs" data-apply="${esc(s.id)}">Apply</button>
            <button class="btn ghost xs" data-dismiss="${esc(s.id)}">Dismiss</button>
          </div>
        </article>`;
      })
      .join('');

    listEl.querySelectorAll('[data-apply]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        btn.disabled = true;
        await runSafely(
          async () => {
            await api(`${base}/suggestions/${encodeURIComponent(btn.dataset.apply)}/apply`, { method: 'POST' });
            toast('Suggestion applied');
            await render();
            await loadMemories();
          },
          (err) => {
            btn.disabled = false;
            toast(err.message);
          },
        );
      });
    });
    listEl.querySelectorAll('[data-dismiss]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        btn.disabled = true;
        await runSafely(
          async () => {
            await api(`${base}/suggestions/${encodeURIComponent(btn.dataset.dismiss)}/dismiss`, { method: 'POST' });
            toast('Suggestion dismissed');
            await render();
          },
          (err) => {
            btn.disabled = false;
            toast(err.message);
          },
        );
      });
    });
  }

  function renderAutoApplied(rows) {
    if (!rows.length) {
      autoEl.innerHTML = '<div class="card muted">AI has not changed anything yet.</div>';
      return;
    }
    autoEl.innerHTML = rows
      .map((s) => {
        const target =
          s.kind === 'link' || s.kind === 'merge'
            ? ` → ${esc(s.duplicate_title || s.duplicate_of || '')}`
            : '';
        const confidence = Number.isFinite(Number(s.confidence)) && s.confidence !== null
          ? ` · ${Math.round(Number(s.confidence) * 100)}%`
          : '';
        return `<article class="card">
          <div class="row between">
            <span class="pill">${esc(AI_SUGGESTION_LABELS[s.kind] || s.kind)}</span>
            <span class="muted xs">${esc(new Date(s.updated_at).toLocaleString())}${confidence}</span>
          </div>
          <h4>${esc(s.learning_title || s.learning_id)}${target}</h4>
          <p class="muted sm">${esc(s.rationale)}</p>
          <div class="row gap-xs">
            <button class="btn ghost xs" data-revert="${esc(s.id)}">Undo</button>
          </div>
        </article>`;
      })
      .join('');
    autoEl.querySelectorAll('[data-revert]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        btn.disabled = true;
        try {
          await api(`${base}/suggestions/${encodeURIComponent(btn.dataset.revert)}/revert`, { method: 'POST' });
          toast('Change undone. AI will not repeat it for a while.');
          await render();
          await loadMemories();
        } catch (err) {
          toast(err.message || 'Could not undo');
          btn.disabled = false;
        }
      });
    });
  }

  runBtn.addEventListener('click', async () => {
    running = true;
    runBtn.disabled = true;
    runBtn.textContent = 'Checking…';
    try {
      const result = await api(`${base}/run`, { method: 'POST' });
      toast(
        `Check done: ${result.curation?.suggested || 0} to review, ` +
          `${(result.curation?.autoApplied?.length || 0) + (result.semantic?.links || 0)} changes made`,
      );
      await render();
      await loadMemories();
    } catch (err) {
      toast(err.message || 'The check failed');
    } finally {
      running = false;
      runBtn.disabled = paused;
      runBtn.textContent = 'Check now';
    }
  });

  render().catch((err) => {
    statusEl.textContent = err.message || 'Could not load AI settings';
  });
}

/** Small screens show one at a time: the memories or the AI column. */
function showAiPanel(open) {
  $('tab-memories').classList.toggle('ai-open', open);
  $('aiToggle').setAttribute('aria-expanded', String(open));
  $('aiToggle').textContent = open ? 'Show memories' : 'AI suggestions';
}
$('aiToggle').addEventListener('click', () => showAiPanel(!$('tab-memories').classList.contains('ai-open')));

function openMemoryModal(existing = null) {
  const wsSlug = existing?.workspaceSlug || state.activeWorkspace?.slug;
  if (!wsSlug) return;
  openModal(
    existing ? 'Edit Memory' : 'New Memory / Rule / Skill',
    `<form id="memForm" class="stack sm">
      <label><span>Title</span><input name="title" required value="${esc(existing?.title || '')}" placeholder="e.g. Always run migrations before seed" /></label>
      <div class="row gap-sm">
        <label class="flex-1"><span>Kind</span>
          <select name="kind">
            <option value="learning" ${existing?.kind === 'learning' ? 'selected' : ''}>Learning</option>
            <option value="rule" ${existing?.kind === 'rule' ? 'selected' : ''}>Always-Follow Rule</option>
            <option value="skill" ${existing?.kind === 'skill' ? 'selected' : ''}>Reusable Skill</option>
          </select>
        </label>
        <label class="flex-1"><span>Scope</span>
          <select name="scope">
            <option value="team" ${(existing?.scope || 'team') === 'team' ? 'selected' : ''}>Team (shared)</option>
            <option value="repo" ${existing?.scope === 'repo' ? 'selected' : ''}>Repo (shared)</option>
            <option value="personal" ${existing?.scope === 'personal' ? 'selected' : ''}>Personal (only me)</option>
          </select>
        </label>
        <label class="flex-1"><span>Repo (optional)</span><input name="repo" value="${esc(existing?.repo || '')}" placeholder="small-hours" /></label>
      </div>
      <label><span>Description (optional — when to use a skill)</span><input name="description" value="${esc(existing?.description || '')}" /></label>
      <label><span>Body (Markdown)</span><textarea name="body" rows="6" required placeholder="Explain what was decided, why, and what was ruled out.">${esc(existing?.body || '')}</textarea></label>
      <label><span>Tags (comma-separated)</span><input name="tags" value="${esc((existing?.tags || []).join(', '))}" placeholder="auth, docker, brand" /></label>
      <label><span>Touched Files (comma-separated)</span><input name="files" value="${esc((existing?.files || []).join(', '))}" placeholder="src/server.js, docker-compose.yml" /></label>
      <label class="toggle-chip" style="width:fit-content">
        <input type="checkbox" name="always_follow" ${existing?.always_follow ? 'checked' : ''} />
        <span>Always follow (agents enforce this even if asked otherwise)</span>
      </label>
      <button type="submit" class="btn primary">${existing ? 'Save Changes' : 'Save Memory'}</button>
    </form>`,
    (body) => {
      body.querySelector('#memForm').addEventListener('submit', async (e) => {
        e.preventDefault();
        const fd = new FormData(e.currentTarget);
        const payload = {
          title: fd.get('title'),
          kind: fd.get('kind'),
          scope: fd.get('scope'),
          repo: fd.get('repo'),
          description: fd.get('description'),
          body: fd.get('body'),
          tags: String(fd.get('tags') || '').split(',').map((s) => s.trim()).filter(Boolean),
          files: String(fd.get('files') || '').split(',').map((s) => s.trim()).filter(Boolean),
          always_follow: fd.get('always_follow') === 'on',
        };
        try {
          if (existing) {
            await api(`/api/v1/workspaces/${encodeURIComponent(wsSlug)}/learnings/${encodeURIComponent(existing.id)}`, {
              method: 'PATCH',
              body: payload,
            });
          } else {
            await api(`/api/v1/workspaces/${encodeURIComponent(wsSlug)}/learnings`, {
              method: 'POST',
              body: payload,
            });
          }
          closeModal();
          toast(existing ? 'Memory updated' : 'Memory saved');
          await loadWorkspaces();
          await refreshActiveTab();
        } catch (err) {
          toast(err.message);
        }
      });
    },
  );
}

// ---------------- TAB 3: BRAND KIT ----------------

/** Shows the server's copy of a project's brand. */
function setBrand(brand, slug) {
  state.brand = brand;
  state.brandSaved = structuredClone(brand);
  state.brandSlug = slug;
}

/** A new logo is saved at once; every other field keeps what is being typed. */
function setBrandLogo(brand, slug) {
  if (state.brandSlug !== slug || !state.brand) return;
  state.brand.logo_url = brand.logo_url;
  state.brandSaved.logo_url = brand.logo_url;
  renderBrandForm();
}

async function loadBrand() {
  if (!state.activeWorkspace) return;
  const { slug } = state.activeWorkspace;
  const { brand, prepared_deck } = await api(`/api/v1/workspaces/${encodeURIComponent(slug)}/brand`);
  if (!isActiveProject(slug)) return;
  if (state.brandSlug !== slug || !brandUnsaved()) setBrand(brand, slug);
  state.preparedDeck = prepared_deck || null;
  state.brandPrepIndex = 0;
  state.logoCandidates = [];
  $('logoCandidatesWrap').hidden = true;
  $('brandFetchStatus').hidden = true;
  renderBrandForm();
}

function renderBrandPreparedPreview() {
  const deck = state.preparedDeck;
  const preview = $('brandPreparedPreview');
  if (!deck || !deck.slides?.length) {
    preview.innerHTML = '<div class="muted" style="margin:auto">No prepared presentation yet.</div>';
    $('brandPrepCounter').textContent = '0 / 0';
    $('brandPrepTitle').textContent = '';
    return;
  }
  state.brandPrepIndex = Math.max(0, Math.min(deck.slides.length - 1, state.brandPrepIndex));
  const slide = deck.slides[state.brandPrepIndex];
  renderSlideCanvas(preview, slide, state.brand, {
    workspaceName: state.activeWorkspace?.name || '',
    index: state.brandPrepIndex,
    total: deck.slides.length,
  });
  $('brandPrepCounter').textContent = `${state.brandPrepIndex + 1} / ${deck.slides.length}`;
  $('brandPrepTitle').textContent = `${deck.title} · ${slide.title}`;
}

function renderLogoCandidates() {
  const wrap = $('logoCandidatesWrap');
  const list = $('logoCandidatesList');
  if (!state.logoCandidates.length) {
    wrap.hidden = true;
    return;
  }
  wrap.hidden = false;
  list.innerHTML = state.logoCandidates
    .map(
      (c, i) => `<button type="button" class="logo-cand-btn" data-cand="${i}" title="${esc(c.url)}">
        <img src="${esc(c.url)}" alt="" onerror="this.style.display='none'" />
        <span>${esc(c.source)}</span>
      </button>`,
    )
    .join('');
  list.querySelectorAll('[data-cand]').forEach((b) => {
    b.addEventListener('click', async () => {
      const cand = state.logoCandidates[Number(b.dataset.cand)];
      if (!cand || !state.activeWorkspace) return;
      b.disabled = true;
      const { slug } = state.activeWorkspace;
      try {
        const { brand } = await api(`/api/v1/workspaces/${encodeURIComponent(slug)}/brand/logo-url`, { method: 'POST', body: { url: cand.url } });
        setBrandLogo(brand, slug);
        toast('Logo downloaded & saved');
      } catch (err) {
        toast(`Could not use logo: ${err.message}`);
      } finally {
        b.disabled = false;
      }
    });
  });
}

function renderPaletteBar() {
  const colors = state.brand?.colors || [];
  const totalShare = Math.max(1, colors.reduce((acc, c) => acc + (Number(c.share) || 0), 0));
  $('brandPaletteBar').innerHTML = colors
    .map(
      (c) =>
        `<div style="background:${esc(c.hex)};width:${((Number(c.share) || 10) / totalShare) * 100}%" title="${esc(c.name)} ${esc(c.hex)}"></div>`,
    )
    .join('');
}

const lines = (text) => text.split('\n').map((s) => s.trim()).filter(Boolean);
// Kept in state as they are typed: the form is drawn again whenever a row changes.
for (const [id, key] of Object.entries({ brandWebsite: 'website', brandTagline: 'tagline', brandLogoUrl: 'logo_url', brandOffBrand: 'off_brand' })) {
  $(id).addEventListener('input', (e) => {
    if (state.brand) state.brand[key] = key === 'off_brand' ? lines(e.target.value) : e.target.value;
  });
}

function renderBrandForm() {
  const b = state.brand;
  if (!b) return;
  $('brandWebsite').value = b.website || '';
  $('brandTagline').value = b.tagline || '';
  $('brandLogoUrl').value = b.logo_url || '';
  $('brandLogoPreview').innerHTML = b.logo_url
    ? `<img src="${esc(b.logo_url)}" alt="Logo" />`
    : 'No logo';
  $('brandOffBrand').value = (b.off_brand || []).join('\n');

  renderPaletteBar();

  $('brandColorsList').innerHTML = (b.colors || [])
    .map(
      (c, i) => `<div class="color-row" data-ci="${i}">
        <input type="color" value="${esc(c.hex)}" data-cf="hex" />
        <input class="input sm" value="${esc(c.name)}" data-cf="name" placeholder="Name" />
        <input class="input sm" value="${esc(c.hex)}" data-cf="hexText" />
        <select class="input sm" data-cf="role">
          ${['background', 'surface', 'accent', 'text', 'muted'].map((r) => `<option value="${r}" ${c.role === r ? 'selected' : ''}>${r}</option>`).join('')}
        </select>
        <input class="input sm" type="number" min="0" max="100" value="${Number(c.share) || 0}" data-cf="share" title="Share %" />
        <button class="btn danger xs" data-rm-color="${i}">✕</button>
      </div>`,
    )
    .join('');

  $('brandColorsList').querySelectorAll('[data-ci]').forEach((row) => {
    const idx = Number(row.dataset.ci);
    row.querySelector('[data-cf="hex"]').addEventListener('input', (e) => {
      b.colors[idx].hex = e.target.value.toUpperCase();
      row.querySelector('[data-cf="hexText"]').value = b.colors[idx].hex;
      // Not the whole form: that would remove the color picker while it is in use.
      renderPaletteBar();
      renderBrandPreparedPreview();
    });
    row.querySelector('[data-cf="hexText"]').addEventListener('change', (e) => {
      b.colors[idx].hex = e.target.value.trim().toUpperCase();
      renderBrandForm();
    });
    row.querySelector('[data-cf="name"]').addEventListener('input', (e) => (b.colors[idx].name = e.target.value));
    row.querySelector('[data-cf="role"]').addEventListener('change', (e) => (b.colors[idx].role = e.target.value));
    row.querySelector('[data-cf="share"]').addEventListener('change', (e) => {
      b.colors[idx].share = Number(e.target.value) || 0;
      renderBrandForm();
    });
    row.querySelector('[data-rm-color]').addEventListener('click', () => {
      b.colors.splice(idx, 1);
      renderBrandForm();
    });
  });

  $('brandFontsList').innerHTML = (b.fonts || [])
    .map(
      (f, i) => `<div class="font-row" data-fi="${i}">
        <input class="input sm" value="${esc(f.name)}" data-ff="name" placeholder="Font name" />
        <select class="input sm" data-ff="role">
          ${['heading', 'body', 'code', 'display'].map((r) => `<option value="${r}" ${f.role === r ? 'selected' : ''}>${r}</option>`).join('')}
        </select>
        <input class="input sm" value="${esc(f.fallback || '')}" data-ff="fallback" placeholder="Fallback stack" />
        <button class="btn danger xs" data-rm-font="${i}">✕</button>
      </div>`,
    )
    .join('');

  $('brandFontsList').querySelectorAll('[data-fi]').forEach((row) => {
    const idx = Number(row.dataset.fi);
    row.querySelector('[data-ff="name"]').addEventListener('input', (e) => (b.fonts[idx].name = e.target.value));
    row.querySelector('[data-ff="role"]').addEventListener('change', (e) => (b.fonts[idx].role = e.target.value));
    row.querySelector('[data-ff="fallback"]').addEventListener('input', (e) => (b.fonts[idx].fallback = e.target.value));
    row.querySelector('[data-rm-font]').addEventListener('click', () => {
      b.fonts.splice(idx, 1);
      renderBrandForm();
    });
  });

  $('brandVoiceList').innerHTML = (b.voice || [])
    .map(
      (v, i) => `<div class="voice-row" data-vi="${i}">
        <input class="input sm" value="${esc(v.trait)}" data-vf="trait" placeholder="Trait (e.g. Sharp)" />
        <input class="input sm" value="${esc(v.not_opposite || '')}" data-vf="not_opposite" placeholder="Not (e.g. Snarky)" />
        <input class="input sm" value="${esc(v.quote || '')}" data-vf="quote" placeholder="Example quote" />
        <button class="btn danger xs" data-rm-voice="${i}">✕</button>
      </div>`,
    )
    .join('');

  $('brandVoiceList').querySelectorAll('[data-vi]').forEach((row) => {
    const idx = Number(row.dataset.vi);
    row.querySelector('[data-vf="trait"]').addEventListener('input', (e) => (b.voice[idx].trait = e.target.value));
    row.querySelector('[data-vf="not_opposite"]').addEventListener('input', (e) => (b.voice[idx].not_opposite = e.target.value));
    row.querySelector('[data-vf="quote"]').addEventListener('input', (e) => (b.voice[idx].quote = e.target.value));
    row.querySelector('[data-rm-voice]').addEventListener('click', () => {
      b.voice.splice(idx, 1);
      renderBrandForm();
    });
  });

  renderLogoCandidates();
  renderBrandPreparedPreview();
}

$('addColorBtn').addEventListener('click', () => {
  if (!state.brand) return;
  state.brand.colors.push({ name: 'New Color', hex: '#38BDF8', role: 'accent', share: 10 });
  renderBrandForm();
});
$('addFontBtn').addEventListener('click', () => {
  if (!state.brand) return;
  state.brand.fonts.push({ name: 'Inter', role: 'body', fallback: 'system-ui, sans-serif' });
  renderBrandForm();
});
$('addVoiceBtn').addEventListener('click', () => {
  if (!state.brand) return;
  state.brand.voice.push({ trait: '', not_opposite: '', quote: '' });
  renderBrandForm();
});

$('brandLogoFile').addEventListener('change', async (e) => {
  const file = e.target.files?.[0];
  if (!file || !state.activeWorkspace) return;
  const { slug } = state.activeWorkspace;
  const reader = new FileReader();
  reader.onload = async () => {
    try {
      const { brand } = await api(`/api/v1/workspaces/${encodeURIComponent(slug)}/brand/logo`, { method: 'POST', body: { data_url: reader.result } });
      setBrandLogo(brand, slug);
      toast('Logo uploaded');
    } catch (err) {
      toast(err.message);
    }
  };
  reader.readAsDataURL(file);
});

async function saveBrand() {
  // Saved to the project the form was loaded from, never just the one picked in the menu.
  const slug = state.brandSlug;
  if (!state.brand || !isActiveProject(slug)) return toast('The brand kit has not loaded yet');
  const payload = {
    website: $('brandWebsite').value,
    tagline: $('brandTagline').value,
    logo_url: $('brandLogoUrl').value,
    colors: state.brand.colors,
    fonts: state.brand.fonts,
    voice: state.brand.voice,
    off_brand: lines($('brandOffBrand').value),
  };
  const { brand, prepared_deck } = await api(`/api/v1/workspaces/${encodeURIComponent(slug)}/brand`, { method: 'PUT', body: payload });
  if (!isActiveProject(slug)) return toast('Brand kit saved');
  setBrand(brand, slug);
  if (prepared_deck) state.preparedDeck = prepared_deck;
  renderBrandForm();
  toast('Brand kit saved');
}

$('fetchBrandBtn').addEventListener('click', async () => {
  if (!state.activeWorkspace) return;
  const url = $('brandWebsite').value.trim();
  if (!url) {
    toast('Enter a website URL first');
    return;
  }
  const { slug } = state.activeWorkspace;
  if (
    (state.brandSaved?.website || brandUnsaved()) &&
    !confirm('Fetching replaces the saved brand kit and rebuilds the prepared presentation. Unsaved changes here and edits to that deck are lost. Continue?')
  )
    return;
  const btn = $('fetchBrandBtn');
  const statusEl = $('brandFetchStatus');
  btn.disabled = true;
  btn.textContent = 'Fetching…';
  statusEl.hidden = false;
  statusEl.textContent = `Scanning ${url} for logos, palette, fonts, and metadata…`;
  try {
    const res = await api(`/api/v1/workspaces/${encodeURIComponent(slug)}/brand/fetch`, { method: 'POST', body: { url } });
    if (!isActiveProject(slug)) return;
    setBrand(res.brand, slug);
    state.preparedDeck = res.prepared_deck;
    state.logoCandidates = res.logo_candidates || [];
    state.brandPrepIndex = 0;
    renderBrandForm();
    statusEl.textContent = `Fetched ${res.extracted.logoFetched ? 'logo, ' : ''}${res.extracted.colorsFound} colors, ${res.extracted.fontsFound} fonts & updated Prepared Presentation.`;
    toast('Brand assets fetched & presentation prepared');
  } catch (err) {
    statusEl.textContent = `Fetch error: ${err.message}`;
    toast(err.message);
  } finally {
    btn.disabled = false;
    btn.textContent = 'Fetch Brand & Logo';
  }
});

$('brandPrepPrev').addEventListener('click', () => {
  if (state.brandPrepIndex > 0) {
    state.brandPrepIndex--;
    renderBrandPreparedPreview();
  }
});
$('brandPrepNext').addEventListener('click', () => {
  if (state.preparedDeck && state.brandPrepIndex < state.preparedDeck.slides.length - 1) {
    state.brandPrepIndex++;
    renderBrandPreparedPreview();
  }
});
/** Rebuilds the prepared deck on the server. Null when the person keeps the one they have. */
async function rebuildPreparedDeck() {
  if (!state.activeWorkspace) return null;
  if (!confirm('Rebuild the prepared presentation? This replaces all its slides, including edits made to them.')) return null;
  const { slug } = state.activeWorkspace;
  const { deck } = await api(`/api/v1/workspaces/${encodeURIComponent(slug)}/decks/prepared`, { method: 'POST' });
  return isActiveProject(slug) ? deck : null;
}
async function syncBrandPresentation() {
  const deck = await rebuildPreparedDeck();
  if (!deck) return;
  state.preparedDeck = deck;
  state.brandPrepIndex = 0;
  renderBrandPreparedPreview();
  toast('Prepared presentation refreshed from Brand Kit & memories');
}
function presentBrandDeck() {
  if (!state.preparedDeck || !mayReplaceDeck()) return;
  state.activeDeck = structuredClone(state.preparedDeck);
  state.activeSlideIndex = state.brandPrepIndex;
  openPresent();
}
function editBrandDeck() {
  if (!mayReplaceDeck()) return;
  if (state.preparedDeck) {
    state.activeDeck = structuredClone(state.preparedDeck);
    state.activeSlideIndex = state.brandPrepIndex;
  }
  switchTab('slides');
}
async function syncPreparedDeck() {
  if (state.activeDeck?.id !== state.preparedDeck?.id && !mayReplaceDeck()) return;
  const deck = await rebuildPreparedDeck();
  if (!deck) return;
  state.preparedDeck = deck;
  state.activeDeck = structuredClone(deck);
  state.activeSlideIndex = 0;
  await loadSlidesTab();
  toast('Prepared presentation synced');
}

// ---------------- TAB 4: MARKETING SLIDE STUDIO ----------------

async function loadClaudeGateway() {
  const pill = $('claudeGatewayPill');
  const box = $('claudeGatewayBox');
  if (!pill || !box) return;
  try {
    const { claude } = await api('/api/v1/ai-gateway/claude');
    state.claudeGateway = claude || null;
    renderClaudeGateway();
  } catch (err) {
    pill.textContent = 'Unavailable';
    pill.className = 'pill';
    box.innerHTML = `<p class="muted sm">${esc(err.message || 'Could not load the Claude Code status')}</p>`;
  }
}

function renderClaudeGateway() {
  const pill = $('claudeGatewayPill');
  const box = $('claudeGatewayBox');
  const c = state.claudeGateway;
  if (!pill || !box || !c) return;

  if (c.enabled) {
    pill.textContent = `Active · ${c.model}`;
    pill.className = 'pill skill';
  } else if (c.configured) {
    pill.textContent = 'Paused';
    pill.className = 'pill';
  } else {
    pill.textContent = 'Not configured';
    pill.className = 'pill';
  }

  const sourceLabel = c.source === 'app' ? 'Saved in app' : c.source === 'env' ? 'Server env' : 'None';
  const modelChoices = Array.isArray(c.models) && c.models.length
    ? c.models
    : [
        { id: 'sonnet', label: 'Claude Sonnet' },
        { id: 'haiku', label: 'Claude Haiku' },
        { id: 'opus', label: 'Claude Opus' },
      ];
  const fns = c.functions || { memory: true, github: true, gateway: true, slides: true };
  const activeFnLabels = [
    fns.memory ? 'Memory improver' : '',
    fns.github ? 'GitHub issues & reviews' : '',
    fns.gateway ? 'AI Gateway' : '',
    fns.slides ? 'Slide Studio' : '',
  ].filter(Boolean);
  const fnBadges = activeFnLabels.length
    ? activeFnLabels.map((label) => `<span class="pill ${c.enabled ? 'skill' : ''}">${esc(label)}</span>`).join(' ')
    : '<span class="muted xs">No functions selected</span>';

  const statusRow = `<div class="token-row">
    <div>
      <b>Claude Code CLI</b>
      <span class="pill ${c.source === 'app' ? 'workspace' : 'learning'}">${esc(sourceLabel)}</span>
      <div class="muted xs">Model <code>${esc(c.model)}</code>${c.token_hint ? ` · token <code>${esc(c.token_hint)}</code>` : ' · no token saved'}</div>
      <div class="row gap-xs" style="flex-wrap:wrap;margin-top:6px">${fnBadges}</div>
    </div>
    <span class="muted xs">${c.enabled ? 'Active' : c.configured ? 'Paused' : 'Off'}</span>
  </div>`;

  if (!c.can_manage) {
    box.innerHTML = `${statusRow}<p class="muted xs">Only an admin can configure or test the hub-wide Claude Code setup token.</p>`;
    return;
  }

  const tokenPlaceholder = c.configured && c.token_hint
    ? `Leave blank to keep saved token (${c.token_hint})`
    : 'sk-ant-oat01-...';
  const memChecked = fns.memory ? 'checked' : '';
  const ghChecked = fns.github ? 'checked' : '';
  const gwChecked = fns.gateway ? 'checked' : '';
  const slidesChecked = fns.slides !== false ? 'checked' : '';

  box.innerHTML = `${statusRow}
    <div class="row between gap-xs">
      <div class="muted xs">Generate a token on a machine signed in to Claude Code: <code>claude setup-token</code></div>
      <button id="claudeSetupCmdCopyBtn" class="btn ghost xs" type="button">Copy command</button>
    </div>
    <form id="claudeGatewayForm" class="stack sm">
      <label><span>Claude Code Setup Token (encrypted at rest)</span>
        <input id="claudeGatewayTokenInp" name="token" type="password" autocomplete="off" placeholder="${esc(tokenPlaceholder)}" />
      </label>
      <label style="max-width:260px"><span>Model</span>
        <select name="model" id="claudeGatewayModelSel">
          ${modelChoices
            .map((m) => `<option value="${esc(m.id)}"${m.id === c.model ? ' selected' : ''}>${esc(m.label)} (${esc(m.id)})</option>`)
            .join('')}
        </select>
      </label>
      <div class="stack xs">
        <span class="sm bold">Use Claude Code directly for</span>
        <label class="toggle-chip" style="width:fit-content">
          <input type="checkbox" name="use_memory" id="claudeFnMemoryChk" ${memChecked} />
          <span><b>Memory improver</b> — sharpen, merge, link, and clean up project memories</span>
        </label>
        <label class="toggle-chip" style="width:fit-content">
          <input type="checkbox" name="use_github" id="claudeFnGithubChk" ${ghChecked} />
          <span><b>GitHub issue creator &amp; reviewer</b> — sweep repos for bugs &amp; cleanup issues, review PRs, open fix PRs, handle @AI-vall</span>
        </label>
        <label class="toggle-chip" style="width:fit-content">
          <input type="checkbox" name="use_gateway" id="claudeFnGatewayChk" ${gwChecked} />
          <span><b>AI Gateway (<code>/api/llm/v1</code>)</b> — serve <code>trail build --deep</code> and gateway API calls</span>
        </label>
        <label class="toggle-chip" style="width:fit-content">
          <input type="checkbox" name="use_slides" id="claudeFnSlidesChk" ${slidesChecked} />
          <span><b>Slide Studio</b> — power slide chat and AI deck iteration across all workspaces automatically</span>
        </label>
      </div>
      <div class="row gap-xs" style="flex-wrap:wrap">
        <button type="submit" class="btn primary sm">Save Setup Token</button>
        <button id="claudeGatewayTestBtn" type="button" class="btn ghost sm">Test Connection</button>
        ${c.has_app_token ? '<button id="claudeGatewayRemoveBtn" type="button" class="btn danger sm">Remove Token</button>' : ''}
      </div>
      <div id="claudeGatewayTestStatus" class="muted xs" role="status" hidden></div>
    </form>`;

  box.querySelector('#claudeSetupCmdCopyBtn')?.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText('claude setup-token');
      toast('Copied: claude setup-token');
    } catch {
      toast('Run: claude setup-token');
    }
  });

  const testStatus = box.querySelector('#claudeGatewayTestStatus');
  const setTestStatus = (text, isError = false) => {
    if (!testStatus) return;
    testStatus.hidden = false;
    testStatus.className = isError ? 'error-banner sm' : 'muted xs';
    testStatus.textContent = text;
  };

  box.querySelector('#claudeGatewayForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const token = box.querySelector('#claudeGatewayTokenInp').value.trim();
    const model = box.querySelector('#claudeGatewayModelSel').value;
    const functions = {
      memory: box.querySelector('#claudeFnMemoryChk').checked,
      github: box.querySelector('#claudeFnGithubChk').checked,
      gateway: box.querySelector('#claudeFnGatewayChk').checked,
      slides: box.querySelector('#claudeFnSlidesChk').checked,
    };
    const enabled = functions.memory || functions.github || functions.gateway || functions.slides;
    try {
      const payload = { model, enabled, functions };
      if (token) payload.token = token;
      const { claude } = await api('/api/v1/ai-gateway/claude', { method: 'PUT', body: payload });
      state.claudeGateway = claude;
      renderClaudeGateway();
      loadAiProviders();
      refreshAiSwitch(true);
      toast(claude.enabled ? 'Claude Code setup token active' : 'Claude Code settings saved (paused)');
    } catch (err) {
      setTestStatus(err.message || 'Could not save Claude Code setup token', true);
    }
  });

  box.querySelector('#claudeGatewayTestBtn')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    const token = box.querySelector('#claudeGatewayTokenInp').value.trim();
    const model = box.querySelector('#claudeGatewayModelSel').value;
    btn.disabled = true;
    btn.textContent = 'Testing…';
    setTestStatus('Running claude -p test check…');
    try {
      const body = { model };
      if (token) body.token = token;
      const res = await api('/api/v1/ai-gateway/claude/test', { method: 'POST', body });
      setTestStatus(`Connected to ${res.model} in ${res.ms} ms — reply: "${res.reply}"`);
      toast('Claude Code setup token works');
    } catch (err) {
      setTestStatus(err.message || 'Claude Code test failed', true);
    } finally {
      btn.disabled = false;
      btn.textContent = 'Test Connection';
    }
  });

  box.querySelector('#claudeGatewayRemoveBtn')?.addEventListener('click', async () => {
    if (!confirm('Remove the saved Claude Code setup token from the AI gateway?')) return;
    try {
      const { claude } = await api('/api/v1/ai-gateway/claude', { method: 'DELETE' });
      state.claudeGateway = claude;
      renderClaudeGateway();
      loadAiProviders();
      refreshAiSwitch(true);
      toast('Claude Code setup token removed');
    } catch (err) {
      toast(err.message || 'Could not remove token');
    }
  });
}

async function loadAiProviders() {
  if (!state.activeWorkspace) return;
  const { slug } = state.activeWorkspace;
  const { providers, presets, can_manage } = await api(`/api/v1/workspaces/${encodeURIComponent(slug)}/ai/providers`);
  if (!isActiveProject(slug)) return;
  state.aiProviders = providers || [];
  state.aiPresets = presets || {};
  state.aiCanManage = Boolean(can_manage);
  renderAiProviderControls();
  refreshQuotaPill();
}

function renderAiProviderControls() {
  const sel = $('slideAiProviderSelect');
  if (sel) {
    const prev = sel.value;
    if (!state.aiProviders.length) {
      sel.innerHTML = '<option value="">No AI provider yet: click + Provider</option>';
    } else {
      sel.innerHTML = state.aiProviders
        .map(
          (p) =>
            `<option value="${esc(p.id)}">${esc(p.name)} (${esc(p.model)})${p.workspace_id ? ' · Project' : ''}</option>`,
        )
        .join('');
      if (prev && state.aiProviders.some((p) => p.id === prev)) sel.value = prev;
    }
  }
  renderModelPill();
  renderUsagePill();

  const list = $('aiProvidersList');
  if (list) {
    list.innerHTML = state.aiProviders.length
      ? state.aiProviders
          .map(
            (p) => `<div class="token-row">
              <div>
                <b>${esc(p.name)}</b>
                <span class="pill ${p.is_hub_managed ? 'workspace' : p.workspace_id ? 'workspace' : 'learning'}">${p.is_hub_managed ? 'Hub setup-token' : p.workspace_id ? 'This project' : 'Team shared'}</span>
                ${p.is_default ? '<span class="pill skill">Default</span>' : ''}
                <div class="muted xs">${esc(p.provider_type)} · <code>${esc(p.model)}</code> · ${esc(p.base_url)}${p.api_key_hint ? ` · key <code>${esc(p.api_key_hint)}</code>` : ' · no key'}</div>
              </div>
              ${state.aiCanManage ? `<div class="row gap-xs"><button class="btn ghost xs" data-test-ai="${esc(p.id)}">Test</button>${p.is_hub_managed ? '' : `<button class="btn danger xs" data-del-ai="${esc(p.id)}">Remove</button>`}</div>` : ''}
            </div>`,
          )
          .join('')
      : `<p class="muted sm">No provider yet, so the slide AI is off. ${state.aiCanManage ? 'Choose Add AI provider to start.' : 'Ask an admin or team owner to add one.'}</p>`;

    list.querySelectorAll('[data-test-ai]').forEach((b) => {
      b.addEventListener('click', async () => {
        b.disabled = true;
        b.textContent = 'Testing…';
        toast(aiTestText(await testAiProvider({ id: b.dataset.testAi })));
        b.disabled = false;
        b.textContent = 'Test';
      });
    });
    list.querySelectorAll('[data-del-ai]').forEach((b) => {
      b.addEventListener('click', async () => {
        if (!confirm('Remove this AI provider?')) return;
        await api(
          `/api/v1/workspaces/${encodeURIComponent(state.activeWorkspace.slug)}/ai/providers/${encodeURIComponent(b.dataset.delAi)}`,
          { method: 'DELETE' },
        );
        toast('AI provider removed');
        await loadAiProviders();
      });
    });
  }
}

/** What each provider needs, in the words shown in the form. No `url`: the address is fixed, so it stays under Advanced. */
const AI_PROVIDER_HELP = {
  anthropic: { label: 'Claude (Anthropic API key)', key: 'API key', hint: 'sk-ant-api…', steps: 'Create a key in the Claude Console under API keys, and paste it here. Use is billed to that account. Best choice for a team.' },
  openai: { label: 'OpenAI', key: 'API key', hint: 'sk-…', steps: 'Create a key at platform.openai.com under API keys, and paste it here.' },
  gemini: { label: 'Google Gemini', key: 'API key', hint: 'AIza…', steps: 'Create a key in Google AI Studio, and paste it here.' },
  'openai-compatible': { label: 'Your own server or OpenRouter', key: 'API key (leave empty if your server has none)', hint: '', url: true, steps: 'Enter the address of a server that speaks the OpenAI format, usually ending in /v1, and the exact model ID it lists. Ollama: http://<server>:11434/v1.' },
  'aldervall-gateway': { label: 'Aldervall AI Gateway', key: 'Gateway key', hint: '', steps: 'Paste a key for ai.aldervall.se.' },
  'claude-code': { label: 'Claude Code (your subscription)', key: 'Setup token', hint: 'sk-ant-oat01-…', steps: 'Run "claude setup-token" on a computer signed in to Claude Code, and paste the token here. Only for a hub you use alone: Anthropic does not allow one subscription to serve other people. For a team, choose Claude (Anthropic API key).' },
  'antigravity-cli': { label: 'Antigravity CLI', key: 'Bridge token', hint: '', url: true, steps: 'Start scripts/cli-bridge.js on the server with a CLI_BRIDGE_TOKEN, and paste that token here.' },
};

/** Runs the hub's connection test; never throws, so callers can show the outcome either way. */
async function testAiProvider(body) {
  try {
    return await api(`/api/v1/workspaces/${encodeURIComponent(state.activeWorkspace.slug)}/ai/providers/test`, { method: 'POST', body });
  } catch (err) {
    return { ok: false, error: err.message };
  }
}
const aiTestText = (r) => (r.ok ? `It works: ${r.model} answered in ${(r.ms / 1000).toFixed(1)} s` : `It did not work: ${r.error}`);

function openAiProviderModal() {
  if (!state.activeWorkspace) return;
  if (!state.aiCanManage) return toast('Only an admin or team owner can add an AI provider');
  const presets = state.aiPresets || {};
  const slug = state.activeWorkspace.slug;
  openModal(
    'Add a provider for the slide AI',
    `<form id="aiProvForm" class="stack sm">
      <label><span>Provider</span>
        <select name="provider_type" id="aiTypeSel">
          ${Object.entries(AI_PROVIDER_HELP).map(([id, h]) => `<option value="${id}">${esc(h.label)}</option>`).join('')}
        </select>
      </label>
      <p id="aiSteps" class="muted sm"></p>
      <div id="aiUrlHome"></div>
      <label><span id="aiKeyLabel"></span><input name="api_key" id="aiKeyInp" type="password" autocomplete="off" /></label>
      <label><span>Model ID</span><input name="model" id="aiModelInp" required /></label>
      <label><span>Who can use it</span>
        <select name="scope">
          <option value="team">All projects in the team</option>
          <option value="workspace">Everyone in this project only (${esc(state.activeWorkspace.name)})</option>
        </select>
      </label>
      <details id="aiAdvanced"><summary>Advanced</summary>
        <div class="stack sm">
          <label><span>Name in the list</span><input name="name" id="aiNameInp" required /></label>
          <label id="aiUrlRow"><span>Address (base URL)</span><input name="base_url" id="aiBaseInp" /></label>
          <label class="toggle-chip" style="width:fit-content"><input type="checkbox" name="is_default" checked /><span>Use it by default</span></label>
        </div>
      </details>
      <p id="aiTestStatus" class="muted sm" role="status" hidden></p>
      <div class="row gap-xs">
        <button type="submit" class="btn primary">Save provider</button>
        <button type="button" id="aiTestBtn" class="btn ghost">Test connection</button>
      </div>
    </form>`,
    (body) => {
      const q = (sel) => body.querySelector(sel);
      const form = q('#aiProvForm');
      const say = (text) => {
        q('#aiTestStatus').hidden = !text;
        q('#aiTestStatus').textContent = text;
      };
      const show = (type) => {
        const help = AI_PROVIDER_HELP[type];
        const preset = presets[type] || {};
        const hubToken = type === 'claude-code' && state.claudeGateway?.configured;
        q('#aiSteps').textContent = help.steps;
        q('#aiKeyLabel').textContent = hubToken ? `${help.key} (leave empty to use the hub's own)` : help.key;
        q('#aiKeyInp').placeholder = help.hint;
        q('#aiNameInp').value = help.label;
        q('#aiBaseInp').value = preset.defaultBaseUrl || '';
        q('#aiModelInp').value = preset.defaultModel || '';
        // The address matters for your own server; for the rest it is already right.
        if (help.url) q('#aiUrlHome').append(q('#aiUrlRow'));
        else q('#aiAdvanced .stack').append(q('#aiUrlRow'));
        say('');
      };
      q('#aiTypeSel').addEventListener('change', (e) => show(e.target.value));
      show(q('#aiTypeSel').value);
      const values = () => ({ ...Object.fromEntries(new FormData(form)), is_default: form.elements.is_default.checked });
      q('#aiTestBtn').addEventListener('click', async (e) => {
        const btn = e.currentTarget;
        btn.disabled = true;
        say('Testing…');
        say(aiTestText(await testAiProvider(values())));
        btn.disabled = false;
      });
      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        try {
          await api(`/api/v1/workspaces/${encodeURIComponent(slug)}/ai/providers`, { method: 'POST', body: values() });
        } catch (err) {
          return say(err.message);
        }
        closeModal();
        await loadAiProviders();
        toast('Provider saved');
      });
    },
  );
}

async function loadSlidesTab() {
  if (!state.activeWorkspace) return;
  const { slug } = state.activeWorkspace;
  const base = projectBase();
  const [brandRes, decksRes, mediaRes] = await Promise.all([api(`${base}/brand`), api(`${base}/decks`), api(`${base}/media`), loadAiProviders()]);
  if (!isActiveProject(slug)) return;
  if (state.brandSlug !== slug || !brandUnsaved()) setBrand(brandRes.brand, slug);
  const editing = deckUnsaved();
  state.decks = decksRes.decks;
  state.workspaceMedia = mediaRes.media || [];
  const fresh = state.decks.find((d) => d.id === state.activeDeck?.id);
  if (!fresh) {
    state.activeDeck = state.decks[0] ? structuredClone(state.decks[0]) : null;
    state.activeSlideIndex = 0;
    state.deckUndoSlides = null;
  } else if (!editing) {
    state.activeDeck = structuredClone(fresh);
  }
  await loadDeckChat();
  renderSlideStudio();
}

async function loadDeckChat() {
  state.chatNotes = [];
  if (!state.activeWorkspace || !state.activeDeck) {
    state.deckChatMessages = [];
    renderDeckChat();
    return;
  }
  const { id } = state.activeDeck;
  const { messages = [] } = await api(`${projectBase()}/decks/${encodeURIComponent(id)}/chat`).catch(() => ({}));
  if (state.activeDeck?.id !== id) return;
  state.deckChatMessages = messages;
  renderDeckChat();
}

function setSlideRightTab(tab) {
  state.slideRightTab = tab === 'edit' ? 'edit' : 'chat';
  $('slideTabChatBtn').classList.toggle('active', state.slideRightTab === 'chat');
  $('slideTabEditBtn').classList.toggle('active', state.slideRightTab === 'edit');
  $('slideChatPane').hidden = state.slideRightTab !== 'chat';
  $('slideEditPane').hidden = state.slideRightTab !== 'edit';
}

/** The running chat request, if it belongs to the deck on screen. */
const openDeckPending = () => {
  const p = state.chatPending;
  return p && isActiveProject(p.slug) && state.activeDeck?.id === p.deckId ? p : null;
};

function renderDeckChat() {
  const el = $('slideChatMessages');
  if (!el) return;
  const pendingState = openDeckPending();
  $('slideChatUndoBtn').hidden = !state.deckUndoSlides;

  const msgs = state.deckChatMessages || [];
  if (!msgs.length && !pendingState && !state.chatNotes.length) {
    el.innerHTML = `<div class="chat-empty">
      <div class="bold sm">Chatta direkt med AI om denna presentation</div>
      <p class="muted xs">Ask the AI to change headings, rewrite the text, translate it, add slides or talk through the structure. Your Brand Kit and the project rules always come along.</p>
      <div class="chat-suggestions">
        <button type="button" class="chip" data-chat-suggest="Turn this into a sharp 6-slide sales and launch pitch in our brand voice.">6-slide pitch</button>
        <button type="button" class="chip" data-chat-suggest="Rewrite the whole presentation in sharp, natural Swedish without buzzwords.">Write in Swedish</button>
        <button type="button" class="chip" data-chat-suggest="Improve only the current slide, with a stronger heading and clearer points.">Sharpen this slide</button>
        <button type="button" class="chip" data-chat-suggest="Add a new slide that shows why we are better than the alternatives.">Add a comparison</button>
      </div>
    </div>`;
    el.querySelectorAll('[data-chat-suggest]').forEach((b) => {
      b.addEventListener('click', () => {
        $('slideAiPrompt').value = b.dataset.chatSuggest;
        $('slideAiPrompt').focus();
      });
    });
    return;
  }

  const symMap = { added: '+', edited: '~', moved: '→', removed: '−', note: '•' };
  const renderedMsgs = msgs.map((m) => {
    if (m.role !== 'assistant') {
      return `<div class="chat-msg ${esc(m.role)}"><div>${esc(m.content)}</div></div>`;
    }

    const thinkingHtml = m.thinking
      ? `<details class="chat-thinking" open>
          <summary>Reasoning</summary>
          <div class="chat-thinking-body">${esc(m.thinking)}</div>
        </details>`
      : '';

    const changes = Array.isArray(m.changes) ? m.changes : [];
    const changesHtml = changes.length
      ? `<div class="chat-changes">
          ${changes
            .map((c) => {
              const act = c.action || 'edited';
              const sym = symMap[act] || '•';
              const hasTarget = Number.isInteger(c.slideIndex);
              if (hasTarget) {
                return `<button type="button" class="chat-change-item" data-jump-slide="${c.slideIndex}" title="Show slide ${c.slideIndex + 1}">
                  <span class="chg-badge ${esc(act)}">${sym}</span>
                  <span class="flex-1">${esc(c.detail)}</span>
                  <span class="muted xs">↗</span>
                </button>`;
              }
              return `<div class="chat-change-item">
                <span class="chg-badge ${esc(act)}">${sym}</span>
                <span class="flex-1">${esc(c.detail)}</span>
              </div>`;
            })
            .join('')}
        </div>`
      : '';

    const badge =
      m.slides_updated > 0
        ? `<span class="pill skill">${m.slides_updated} change${m.slides_updated > 1 ? 's' : ''}</span>`
        : '';

    return `<div class="chat-msg assistant">
      ${thinkingHtml}
      <div>${esc(m.content)}</div>
      ${changesHtml}
      <div class="chat-meta"><span>${esc(m.provider_label || 'AI')}</span>${badge}</div>
    </div>`;
  });

  for (const note of state.chatNotes) renderedMsgs.push(renderChatNote(note));

  if (pendingState) {
    renderedMsgs.push(
      `<div class="chat-msg user"><div>${esc(pendingState.message)}</div></div>`,
      `<div class="chat-msg assistant">
        <div class="chat-live-steps">
          <div class="chat-live-step done">✓ Reads the Brand Kit, rules and project memories (${esc(state.activeWorkspace?.name || '')})</div>
          <div id="chatPendingStep2" class="chat-live-step ${pendingState.elapsed >= 1 ? 'done' : 'active'}">${pendingState.elapsed >= 1 ? '✓' : '<span class="pulse-dot"></span>'} Analyserar ${pendingState.scope === 'slide' ? `Slide ${state.activeSlideIndex + 1}` : `alla ${state.activeDeck?.slides?.length || 0} slides`}</div>
          <div class="chat-live-step active"><span class="pulse-dot"></span> Running ${esc(pendingState.providerLabel)}… <span id="chatPendingElapsed">(${pendingState.elapsed}s)</span></div>
        </div>
      </div>`,
    );
  }

  el.innerHTML = renderedMsgs.join('');
  bindChatNoteHandlers(el);
  el.querySelectorAll('[data-jump-slide]').forEach((b) => {
    b.addEventListener('click', () => {
      const idx = Number(b.dataset.jumpSlide);
      if (state.activeDeck && idx >= 0 && idx < state.activeDeck.slides.length) {
        state.activeSlideIndex = idx;
        renderSlideStudio();
      }
    });
  });
  el.scrollTop = el.scrollHeight;
}

function renderSlideStudio() {
  const dl = $('decksList');
  dl.innerHTML = state.decks.length
    ? state.decks
        .map(
          (d) => `<button class="deck-item ${state.activeDeck?.id === d.id ? 'active' : ''}" data-deck-id="${esc(d.id)}">
            <b>${esc(d.title)}</b>
            <span class="muted xs">${d.slides.length} slides${d.audience ? ` · ${esc(d.audience)}` : ''}</span>
          </button>`,
        )
        .join('')
    : '<p class="muted xs">No decks yet. Click + Deck to create one.</p>';

  dl.querySelectorAll('[data-deck-id]').forEach((b) => {
    b.addEventListener('click', async () => {
      const found = state.decks.find((x) => x.id === b.dataset.deckId);
      if (found && found.id !== state.activeDeck?.id && mayReplaceDeck()) {
        state.activeDeck = structuredClone(found);
        state.activeSlideIndex = 0;
        state.deckUndoSlides = null;
        await loadDeckChat();
        renderSlideStudio();
      }
    });
  });

  const deck = state.activeDeck;
  if (!deck) {
    $('deckTitleInput').value = '';
    $('deckAudienceInput').value = '';
    $('slideThumbs').innerHTML = '';
    $('slidePreview').innerHTML = '<div class="muted" style="margin:auto">Create a marketing slide deck to begin.</div>';
    $('slideEditorForm').innerHTML = '';
    $('deckFeedbackList').innerHTML = '';
    $('slideCounter').textContent = '0 / 0';
    return;
  }

  $('deckTitleInput').value = deck.title;
  $('deckAudienceInput').value = deck.audience || '';

  state.activeSlideIndex = Math.max(0, Math.min(deck.slides.length - 1, state.activeSlideIndex));
  const slide = deck.slides[state.activeSlideIndex];

  $('slideThumbs').innerHTML = deck.slides
    .map(
      (s, i) => `<button class="thumb-item ${i === state.activeSlideIndex ? 'active' : ''}" data-si="${i}">
        <span class="muted xs">${String(i + 1).padStart(2, '0')} · ${esc(s.layout)}</span>
        <span>${esc(s.title)}</span>
      </button>`,
    )
    .join('');

  $('slideThumbs').querySelectorAll('[data-si]').forEach((b) => {
    b.addEventListener('click', () => {
      state.activeSlideIndex = Number(b.dataset.si);
      renderSlideStudio();
    });
  });

  $('slideCounter').textContent = `${state.activeSlideIndex + 1} / ${deck.slides.length}`;
  renderSlideCanvas($('slidePreview'), slide, state.brand, {
    workspaceName: state.activeWorkspace.name,
    index: state.activeSlideIndex,
    total: deck.slides.length,
  });

  renderSlideEditor(slide);
  renderFeedbackList(deck);
}

function renderSlideEditor(slide) {
  const form = $('slideEditorForm');
  if (!slide) {
    form.innerHTML = '';
    return;
  }

  const metricsText = (slide.metrics || []).map((m) => `${m.value} | ${m.label}`).join('\n');
  const isVisualLayout = slide.layout === 'image-split' || slide.layout === 'image-full';
  const mediaStripHtml = state.workspaceMedia.length
    ? `<div class="stack xs">
        <span class="muted xs">Project images (click to choose)</span>
        <div class="media-strip">
          ${state.workspaceMedia
            .map(
              (m) => `<button type="button" class="media-chip" data-pick-media="${esc(m.url)}" data-pick-label="${esc(m.label)}">
                <img src="${esc(m.url)}" alt="" />
                <span>${esc(m.label)}</span>
              </button>`,
            )
            .join('')}
        </div>
      </div>`
    : '';

  form.innerHTML = `
    <h4>Edit Slide</h4>
    <label><span>Layout</span>
      <select id="seLayout">
        ${['cover', 'bullets', 'two-col', 'metrics', 'quote', 'cta', 'image-split', 'image-full']
          .map((l) => `<option value="${l}" ${slide.layout === l ? 'selected' : ''}>${l}</option>`)
          .join('')}
      </select>
    </label>
    <label><span>Eyebrow</span><input id="seEyebrow" value="${esc(slide.eyebrow || '')}" /></label>
    <label><span>Title</span><input id="seTitle" value="${esc(slide.title || '')}" /></label>
    <label><span>Subtitle</span><textarea id="seSubtitle" rows="2">${esc(slide.subtitle || '')}</textarea></label>
    ${
      slide.layout === 'bullets' || slide.layout === 'two-col' || slide.layout === 'image-split'
        ? `<label><span>Bullets (one per line)</span><textarea id="seBullets" rows="4">${esc((slide.bullets || []).join('\n'))}</textarea></label>`
        : ''
    }
    ${
      isVisualLayout
        ? `<div class="stack xs">
             <div class="row between">
               <span class="muted xs bold">Image / screenshot</span>
               <label class="btn ghost xs file-btn">Upload image<input id="seImageFile" type="file" accept="image/*" hidden /></label>
             </div>
             <input id="seImageUrl" class="input sm" value="${esc(slide.imageUrl || '')}" placeholder="/uploads/... eller https://..." />
             <div class="row gap-xs">
               <input id="seImageCaption" class="input sm flex-1" value="${esc(slide.imageCaption || '')}" placeholder="Caption (optional)" />
               <select id="seImageFit" class="input sm">
                 <option value="contain" ${slide.imageFit !== 'cover' ? 'selected' : ''}>Contain</option>
                 <option value="cover" ${slide.imageFit === 'cover' ? 'selected' : ''}>Cover</option>
               </select>
             </div>
             ${mediaStripHtml}
             <label><span>Inline SVG diagram (optional, or let the AI draw it)</span><textarea id="seDiagramSvg" rows="3" placeholder="<svg viewBox=&quot;0 0 640 360&quot;>...</svg>">${esc(slide.diagramSvg || '')}</textarea></label>
           </div>`
        : ''
    }
    ${
      slide.layout === 'two-col'
        ? `<label><span>Right Column Title</span><input id="seRightTitle" value="${esc(slide.rightTitle || '')}" /></label>
           <label><span>Right Bullets (one per line)</span><textarea id="seRightBullets" rows="3">${esc((slide.rightBullets || []).join('\n'))}</textarea></label>`
        : ''
    }
    ${
      slide.layout === 'metrics'
        ? `<label><span>Metrics (Value | Label per line)</span><textarea id="seMetrics" rows="4">${esc(metricsText)}</textarea></label>`
        : ''
    }
    ${
      slide.layout === 'quote'
        ? `<label><span>Quote</span><textarea id="seQuote" rows="3">${esc(slide.quote || '')}</textarea></label>
           <label><span>Attribution</span><input id="seQuoteAuthor" value="${esc(slide.quoteAuthor || '')}" /></label>`
        : ''
    }
    ${
      slide.layout === 'cta'
        ? `<label><span>CTA Button Text</span><input id="seCta" value="${esc(slide.cta || '')}" /></label>`
        : ''
    }
    <label><span>Speaker Notes</span><textarea id="seNotes" rows="2">${esc(slide.speakerNotes || '')}</textarea></label>
  `;

  const sync = () => {
    renderSlideCanvas($('slidePreview'), slide, state.brand, {
      workspaceName: state.activeWorkspace.name,
      index: state.activeSlideIndex,
      total: state.activeDeck.slides.length,
    });
    const thumb = $('slideThumbs').querySelector(`[data-si="${state.activeSlideIndex}"] span:last-child`);
    if (thumb) thumb.textContent = slide.title;
  };

  $('seLayout').addEventListener('change', (e) => {
    slide.layout = e.target.value;
    renderSlideStudio();
  });
  $('seEyebrow').addEventListener('input', (e) => { slide.eyebrow = e.target.value; sync(); });
  $('seTitle').addEventListener('input', (e) => { slide.title = e.target.value; sync(); });
  $('seSubtitle').addEventListener('input', (e) => { slide.subtitle = e.target.value; sync(); });
  $('seNotes').addEventListener('input', (e) => { slide.speakerNotes = e.target.value; });
  $('seBullets')?.addEventListener('input', (e) => {
    slide.bullets = e.target.value.split('\n').map((s) => s.trim()).filter(Boolean);
    sync();
  });
  $('seRightTitle')?.addEventListener('input', (e) => { slide.rightTitle = e.target.value; sync(); });
  $('seRightBullets')?.addEventListener('input', (e) => {
    slide.rightBullets = e.target.value.split('\n').map((s) => s.trim()).filter(Boolean);
    sync();
  });
  $('seMetrics')?.addEventListener('input', (e) => {
    slide.metrics = e.target.value
      .split('\n')
      .map((line) => {
        const [v, ...rest] = line.split('|');
        return { value: (v || '').trim(), label: rest.join('|').trim() };
      })
      .filter((m) => m.value || m.label);
    sync();
  });
  $('seQuote')?.addEventListener('input', (e) => { slide.quote = e.target.value; sync(); });
  $('seQuoteAuthor')?.addEventListener('input', (e) => { slide.quoteAuthor = e.target.value; sync(); });
  $('seCta')?.addEventListener('input', (e) => { slide.cta = e.target.value; sync(); });
  $('seImageUrl')?.addEventListener('input', (e) => { slide.imageUrl = e.target.value.trim(); sync(); });
  $('seImageCaption')?.addEventListener('input', (e) => { slide.imageCaption = e.target.value; sync(); });
  $('seImageFit')?.addEventListener('change', (e) => { slide.imageFit = e.target.value; sync(); });
  $('seDiagramSvg')?.addEventListener('input', (e) => { slide.diagramSvg = e.target.value; sync(); });
  $('seImageFile')?.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const asset = await uploadWorkspaceMediaFile(file);
    if (asset) {
      slide.imageUrl = asset.url;
      slide.diagramSvg = '';
      if (!slide.imageCaption) slide.imageCaption = asset.label;
      renderSlideStudio();
    }
  });
  form.querySelectorAll('[data-pick-media]').forEach((b) => {
    b.addEventListener('click', () => {
      slide.imageUrl = b.dataset.pickMedia;
      slide.diagramSvg = '';
      if (!slide.imageCaption) slide.imageCaption = b.dataset.pickLabel;
      renderSlideStudio();
    });
  });
}

async function uploadWorkspaceMediaFile(file, customLabel = '') {
  if (!state.activeWorkspace || !file) return null;
  const label = customLabel || file.name?.replace(/\.[^.]+$/, '') || 'Screenshot';
  const dataUrl = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error('Could not read the file'));
    reader.readAsDataURL(file);
  });
  const { asset } = await api(
    `/api/v1/workspaces/${encodeURIComponent(state.activeWorkspace.slug)}/media`,
    { method: 'POST', body: { label, data_url: dataUrl } },
  );
  state.workspaceMedia.unshift(asset);
  toast(`Bild uppladdad: ${asset.label}`);
  return asset;
}

function renderFeedbackList(deck) {
  const el = $('deckFeedbackList');
  el.innerHTML = (deck.feedback || [])
    .map(
      (f, i) => `<div class="feedback-item ${f.resolved ? 'resolved' : ''}">
        <span data-toggle-fb="${i}" style="cursor:pointer">${esc(f.text)}</span>
        <button class="btn ghost xs" data-rm-fb="${i}">✕</button>
      </div>`,
    )
    .join('');

  el.querySelectorAll('[data-toggle-fb]').forEach((s) => {
    s.addEventListener('click', () => {
      const i = Number(s.dataset.toggleFb);
      deck.feedback[i].resolved = !deck.feedback[i].resolved;
      renderFeedbackList(deck);
    });
  });
  el.querySelectorAll('[data-rm-fb]').forEach((b) => {
    b.addEventListener('click', () => {
      deck.feedback.splice(Number(b.dataset.rmFb), 1);
      renderFeedbackList(deck);
    });
  });
}

$('deckTitleInput').addEventListener('input', (e) => {
  if (state.activeDeck) state.activeDeck.title = e.target.value;
});
$('deckAudienceInput').addEventListener('input', (e) => {
  if (state.activeDeck) state.activeDeck.audience = e.target.value;
});
$('addFeedbackBtn').addEventListener('click', () => {
  const text = $('newFeedbackInput').value.trim();
  if (!text || !state.activeDeck) return;
  state.activeDeck.feedback.push({ id: crypto.randomUUID(), text, resolved: false });
  $('newFeedbackInput').value = '';
  renderFeedbackList(state.activeDeck);
});

function openNewDeckModal() {
  if (!state.activeWorkspace || !mayReplaceDeck()) return;
  openModal(
    'New Marketing Slide Deck',
    `<form id="deckForm" class="stack sm">
      <label><span>Deck Title</span><input name="title" required placeholder="e.g. Launch Pitch Deck" /></label>
      <label><span>Subtitle</span><input name="subtitle" placeholder="One-line hook for the cover slide" /></label>
      <label><span>Audience</span><input name="audience" placeholder="Customers / Investors / Partners" /></label>
      <button type="submit" class="btn primary">Create Deck</button>
    </form>`,
    (body) => {
      body.querySelector('#deckForm').addEventListener('submit', async (e) => {
        e.preventDefault();
        const fd = new FormData(e.currentTarget);
        const { deck } = await api(
          `/api/v1/workspaces/${encodeURIComponent(state.activeWorkspace.slug)}/decks`,
          {
            method: 'POST',
            body: { title: fd.get('title'), subtitle: fd.get('subtitle'), audience: fd.get('audience') },
          },
        );
        closeModal();
        state.activeDeck = structuredClone(deck);
        state.activeSlideIndex = 0;
        await loadWorkspaces();
        await loadSlidesTab();
        toast(`Created "${deck.title}"`);
      });
    },
  );
}

function addSlide() {
  if (!state.activeDeck) return;
  state.activeDeck.slides.push({
    id: crypto.randomUUID(),
    layout: 'bullets',
    eyebrow: 'NEW SECTION',
    title: 'Key Point',
    subtitle: '',
    bullets: ['First point', 'Second point'],
    metrics: [],
    quote: '',
    quoteAuthor: '',
    cta: '',
    speakerNotes: '',
  });
  state.activeSlideIndex = state.activeDeck.slides.length - 1;
  renderSlideStudio();
}

$('slidePrevBtn').addEventListener('click', () => {
  if (state.activeSlideIndex > 0) {
    state.activeSlideIndex--;
    renderSlideStudio();
  }
});
$('slideNextBtn').addEventListener('click', () => {
  if (state.activeDeck && state.activeSlideIndex < state.activeDeck.slides.length - 1) {
    state.activeSlideIndex++;
    renderSlideStudio();
  }
});
function moveSlideUp() {
  const i = state.activeSlideIndex;
  if (!state.activeDeck || i <= 0) return;
  const s = state.activeDeck.slides;
  [s[i - 1], s[i]] = [s[i], s[i - 1]];
  state.activeSlideIndex = i - 1;
  renderSlideStudio();
}
function moveSlideDown() {
  const i = state.activeSlideIndex;
  if (!state.activeDeck || i >= state.activeDeck.slides.length - 1) return;
  const s = state.activeDeck.slides;
  [s[i + 1], s[i]] = [s[i], s[i + 1]];
  state.activeSlideIndex = i + 1;
  renderSlideStudio();
}
function duplicateSlide() {
  if (!state.activeDeck) return;
  const copy = structuredClone(state.activeDeck.slides[state.activeSlideIndex]);
  copy.id = crypto.randomUUID();
  state.activeDeck.slides.splice(state.activeSlideIndex + 1, 0, copy);
  state.activeSlideIndex++;
  renderSlideStudio();
}
function removeSlide() {
  if (!state.activeDeck) return;
  if (state.activeDeck.slides.length <= 1) return toast('A deck needs at least one slide');
  if (!confirm('Remove this slide?')) return;
  state.activeDeck.slides.splice(state.activeSlideIndex, 1);
  state.activeSlideIndex = Math.max(0, state.activeSlideIndex - 1);
  renderSlideStudio();
}

$('slideAddAiKeyBtn').addEventListener('click', openAiProviderModal);
$('slideTabChatBtn').addEventListener('click', () => setSlideRightTab('chat'));
$('slideTabEditBtn').addEventListener('click', () => setSlideRightTab('edit'));

// ---------------- SLASH COMMANDS (/model, /usage, /help, /clear) — mirrors the agy CLI ----------------

const SLASH_COMMANDS = [
  { cmd: '/model', hint: 'show and switch model' },
  { cmd: '/usage', hint: 'quota and usage' },
  { cmd: '/help', hint: 'all commands' },
  { cmd: '/clear', hint: 'clear the chat' },
];

function quotaGroupFor(modelId) {
  const id = String(modelId || '').toLowerCase();
  return id.startsWith('claude') || id.startsWith('gpt') ? 'Claude and GPT models' : 'Gemini Models';
}

function selectedProvider() {
  const id = $('slideAiProviderSelect')?.value;
  return state.aiProviders.find((p) => p.id === id) || state.aiProviders[0] || null;
}

function pctClass(p) {
  return p <= 0 ? 'out' : p < 25 ? 'low' : 'ok';
}

function fmtReset(iso) {
  if (!iso) return '';
  const ms = Date.parse(iso) - Date.now();
  if (!Number.isFinite(ms)) return '';
  if (ms <= 0) return 'resets now';
  const m = Math.round(ms / 60000);
  if (m < 90) return `resets in ${m} min`;
  const h = Math.round(m / 60);
  if (h < 48) return `resets in ${h} h`;
  return `resets in ${Math.round(h / 24)} days`;
}

function renderModelPill() {
  const pill = $('slideModelPill');
  if (!pill) return;
  const p = selectedProvider();
  pill.textContent = p ? `⚙ ${p.model}` : '⚙ no model';
  pill.title = p ? `${p.name} · click for /model` : 'Add an AI provider first';
}

function renderUsagePill() {
  const pill = $('slideUsagePill');
  if (!pill) return;
  pill.classList.remove('ok', 'low', 'out');
  pill.textContent = '/usage';
  const p = selectedProvider();
  const g = p && state.aiQuota?.groups?.find((x) => x.group === quotaGroupFor(p.model));
  const five = g?.five_hour?.remaining_pct;
  if (typeof five !== 'number') return;
  pill.textContent = `5h ${Math.round(five)}%`;
  pill.classList.add(pctClass(five));
  pill.title = `Quota left (${g.group}): 5h ${Math.round(five)}%${g.weekly ? `, week ${Math.round(g.weekly.remaining_pct)}%` : ''} · click for /usage`;
}

async function refreshQuotaPill() {
  const p = selectedProvider();
  if (!state.activeWorkspace || !p || p.provider_type !== 'antigravity-cli') {
    state.aiQuota = null;
    renderUsagePill();
    return;
  }
  try {
    const data = await api(
      `/api/v1/workspaces/${encodeURIComponent(state.activeWorkspace.slug)}/ai/usage?providerId=${encodeURIComponent(p.id)}`,
    );
    state.aiQuota = data.quota || null;
  } catch {
    state.aiQuota = null;
  }
  renderUsagePill();
}

function quotaBar(label, win) {
  if (!win) return '';
  const pct = Math.max(0, Math.min(100, Math.round(win.remaining_pct)));
  const cls = pctClass(pct);
  const reset = fmtReset(win.resets_at);
  return `<div class="quota-row">
    <div class="quota-head"><span>${esc(label)}</span><span>${pct}% left${reset ? ` · <span class="muted">${esc(reset)}</span>` : ''}</span></div>
    <div class="quota-bar"><i class="${cls}" style="width:${pct}%"></i></div>
  </div>`;
}

function renderChatNote(n) {
  if (n.type === 'cmd') {
    return `<div class="chat-msg user"><div>${esc(n.text)}</div></div>`;
  }
  if (n.type === 'loading') {
    return `<div class="chat-note"><div class="chat-live-step active"><span class="pulse-dot"></span> ${esc(n.text)}</div></div>`;
  }
  if (n.type === 'info') {
    return `<div class="chat-note"><div>${esc(n.text)}</div></div>`;
  }
  if (n.type === 'help') {
    return `<div class="chat-note">
      <h5>Commands</h5>
      ${SLASH_COMMANDS.map(
        (c) => `<button type="button" class="model-option" data-run-slash="${esc(c.cmd)}"><span>${esc(c.cmd)}</span><span class="mo-label">${esc(c.hint)}</span></button>`,
      ).join('')}
      <div class="note-sub">/model &lt;id or number&gt; switches at once. /usage shows the real quota from Antigravity CLI.</div>
    </div>`;
  }
  if (n.type === 'models') {
    const d = n.data;
    const groups = new Map();
    d.models.forEach((m, i) => {
      const g = m.group || 'Models';
      if (!groups.has(g)) groups.set(g, []);
      groups.get(g).push({ ...m, num: i + 1 });
    });
    const body = [...groups.entries()]
      .map(([g, list]) => {
        const q = state.aiQuota?.groups?.find((x) => x.group === g)?.five_hour;
        const quota = q ? ` · 5h ${Math.round(q.remaining_pct)}% left` : '';
        return `<div class="model-group-title">${esc(g)}${esc(quota)}</div>${list
          .map(
            (m) => `<button type="button" class="model-option${m.id === d.current ? ' current' : ''}" data-set-model="${esc(m.id)}"${m.id === d.current ? ' disabled aria-current="true"' : ''}>
              <span>${m.num}. ${esc(m.id)}${m.id === d.current ? ' ✓' : ''}</span>
              <span class="mo-label">${esc(m.label !== m.id ? m.label : '')}</span>
            </button>`,
          )
          .join('')}`;
      })
      .join('');
    return `<div class="chat-note">
      <h5>/model · ${esc(d.provider.name)}</h5>
      <div class="note-sub">Current: <b>${esc(d.current)}</b>. Click to switch, or type /model &lt;number&gt;.</div>
      ${body}
      ${d.warning ? `<div class="note-sub">Could not read the whole list: ${esc(d.warning)}</div>` : ''}
    </div>`;
  }
  if (n.type === 'usage') {
    const d = n.data;
    const activeGroup = d.provider ? quotaGroupFor(d.provider.model) : '';
    let quotaHtml = '';
    if (d.quota?.groups?.length) {
      quotaHtml = d.quota.groups
        .map(
          (g) => `<div class="stack xs">
            <div class="model-group-title">${esc(g.group)}${g.group === activeGroup ? ' · aktiv' : ''}</div>
            ${quotaBar('5 timmar', g.five_hour)}
            ${quotaBar('Vecka', g.weekly)}
          </div>`,
        )
        .join('');
    } else if (d.provider && d.provider.type !== 'antigravity-cli') {
      quotaHtml = '<div class="note-sub">Live quota is only available for Antigravity CLI. Usage through Trail Hub is shown below.</div>';
    } else if (d.quota_error) {
      quotaHtml = `<div class="note-sub">Could not read the quota: ${esc(d.quota_error)}</div>`;
    }

    const active = d.quota?.groups?.find((g) => g.group === activeGroup);
    let warn = '';
    if (active?.five_hour && active.five_hour.remaining_pct <= 0) {
      const alt = activeGroup === 'Gemini Models' ? 'claude-sonnet-5-5-medium' : 'gemini-4-neon-medium';
      warn = `<div class="chat-note" style="border-color:rgba(229,83,75,.5);background:rgba(229,83,75,.1)">
        The 5-hour quota is used up for ${esc(activeGroup)}${active.five_hour.resets_at ? ` (${esc(fmtReset(active.five_hour.resets_at))})` : ''}.
        Switch model with <b>/model ${esc(alt)}</b>.
        <button type="button" class="model-option" data-set-model="${esc(alt)}"><span>Switch to ${esc(alt)}</span></button>
      </div>`;
    }

    const w = (label, x) => `<tr><td>${label}</td><td>${x.calls}</td><td>${x.failed}</td><td>≈${x.tokens_in.toLocaleString('sv-SE')}</td><td>≈${x.tokens_out.toLocaleString('sv-SE')}</td></tr>`;
    const byModel = (d.local.last_24h.by_model || [])
      .map((m) => `<tr><td>${esc(m.model)}</td><td>${m.calls}</td><td>${m.failed}</td><td>≈${m.tokens_in.toLocaleString('sv-SE')}</td><td>${m.avg_seconds}s</td></tr>`)
      .join('');
    return `<div class="chat-note">
      <h5>/usage${d.provider ? ` · ${esc(d.provider.name)} · ${esc(d.provider.model)}` : ''}</h5>
      ${quotaHtml}
      ${warn}
      <div class="model-group-title">Usage through Trail Hub (this project)</div>
      <table class="usage-table">
        <tr><th></th><th>Calls</th><th>Failed</th><th>Tokens in</th><th>Tokens out</th></tr>
        ${w('24 h', d.local.last_24h)}${w('7 days', d.local.last_7d)}
      </table>
      ${byModel ? `<table class="usage-table"><tr><th>Model (24 h)</th><th>Calls</th><th>Failed</th><th>Tokens in</th><th>Average</th></tr>${byModel}</table>` : ''}
      <div class="note-sub">Tokens are estimates (about 4 characters per token).</div>
    </div>`;
  }
  return '';
}

function bindChatNoteHandlers(el) {
  el.querySelectorAll('[data-set-model]').forEach((b) => {
    b.addEventListener('click', () => setProviderModel(b.dataset.setModel));
  });
  el.querySelectorAll('[data-run-slash]').forEach((b) => {
    b.addEventListener('click', () => handleSlashCommand(b.dataset.runSlash));
  });
}

function clearChatNotesBySlot(slot) {
  if (!slot) return;
  state.chatNotes = state.chatNotes.filter((n) => n.slot !== slot);
}

function pushChatNote(note) {
  note.id = `${Date.now()}-${Math.random()}`;
  state.chatNotes.push(note);
  renderDeckChat();
  return note.id;
}

function replaceChatNote(id, note) {
  const i = state.chatNotes.findIndex((n) => n.id === id);
  note.id = id;
  if (i === -1) state.chatNotes.push(note);
  else state.chatNotes[i] = { ...note, slot: note.slot || state.chatNotes[i].slot };
  renderDeckChat();
}

async function setProviderModel(modelId) {
  const p = selectedProvider();
  if (!p || !state.activeWorkspace) return;
  if (p.model === modelId) {
    toast(`${modelId} is already active`);
    return;
  }
  try {
    const { provider: updated } = await api(
      `/api/v1/workspaces/${encodeURIComponent(state.activeWorkspace.slug)}/ai/providers/${encodeURIComponent(p.id)}`,
      { method: 'PATCH', body: { model: modelId } },
    );
    const keep = p.id;
    if (updated) Object.assign(p, updated);
    else p.model = modelId;
    renderAiProviderControls();
    $('slideAiProviderSelect').value = keep;
    renderModelPill();
    if (p.is_hub_managed) loadClaudeGateway();
    clearChatNotesBySlot('model');
    pushChatNote({ type: 'info', slot: 'model', text: `Switched model to ${p.model} (${p.name}). The next message uses it.` });
    refreshQuotaPill();
  } catch (err) {
    pushChatNote({ type: 'info', slot: 'model', text: `Could not switch model: ${err.message}` });
  }
}

async function loadModelsNote(filterText = '') {
  const p = selectedProvider();
  const id = pushChatNote({ type: 'loading', slot: 'model', text: 'Getting models…' });
  try {
    const data = await api(
      `/api/v1/workspaces/${encodeURIComponent(state.activeWorkspace.slug)}/ai/models?providerId=${encodeURIComponent(p.id)}`,
    );
    state.lastModelList = data;
    if (filterText) {
      const q = filterText.toLowerCase();
      const hits = data.models.filter((m) => m.id.toLowerCase().includes(q) || String(m.label).toLowerCase().includes(q));
      replaceChatNote(id, { type: 'models', slot: 'model', data: { ...data, models: hits.length ? hits : data.models, warning: hits.length ? data.warning : `No model matched "${filterText}"` } });
      return;
    }
    replaceChatNote(id, { type: 'models', slot: 'model', data });
  } catch (err) {
    replaceChatNote(id, { type: 'info', slot: 'model', text: `Could not get the models: ${err.message}` });
  }
}

async function handleSlashCommand(raw) {
  const [cmdRaw, ...rest] = raw.trim().split(/\s+/);
  const cmd = cmdRaw.toLowerCase();
  const arg = rest.join(' ').trim();
  const slot = cmd === '/model' ? 'model' : cmd === '/usage' || cmd === '/quota' ? 'usage' : cmd === '/help' || cmd === '/?' ? 'help' : null;
  if (slot) clearChatNotesBySlot(slot);
  pushChatNote({ type: 'cmd', slot, text: raw.trim() });

  if (cmd === '/help' || cmd === '/?') {
    pushChatNote({ type: 'help', slot: 'help' });
    return;
  }
  if (cmd === '/clear') {
    $('slideChatClearBtn').click();
    return;
  }

  const p = selectedProvider();
  if (!p) {
    pushChatNote({ type: 'info', slot, text: 'No AI provider yet. Click + Provider first.' });
    openAiProviderModal();
    return;
  }

  if (cmd === '/usage' || cmd === '/quota') {
    const id = pushChatNote({ type: 'loading', slot: 'usage', text: 'Reading quota and usage…' });
    try {
      const data = await api(
        `/api/v1/workspaces/${encodeURIComponent(state.activeWorkspace.slug)}/ai/usage?providerId=${encodeURIComponent(p.id)}${arg === 'refresh' ? '&refresh=1' : ''}`,
      );
      state.aiQuota = data.quota || null;
      renderUsagePill();
      replaceChatNote(id, { type: 'usage', slot: 'usage', data });
    } catch (err) {
      replaceChatNote(id, { type: 'info', slot: 'usage', text: `Could not read the usage: ${err.message}` });
    }
    return;
  }

  if (cmd === '/model') {
    if (!arg) {
      await loadModelsNote();
      return;
    }
    const id = pushChatNote({ type: 'loading', slot: 'model', text: 'Looking up the model…' });
    try {
      const data = await api(
        `/api/v1/workspaces/${encodeURIComponent(state.activeWorkspace.slug)}/ai/models?providerId=${encodeURIComponent(p.id)}`,
      );
      state.chatNotes = state.chatNotes.filter((n) => n.id !== id);
      let target = null;
      if (/^\d+$/.test(arg)) target = data.models[Number(arg) - 1] || null;
      if (!target) target = data.models.find((m) => m.id.toLowerCase() === arg.toLowerCase()) || null;
      if (!target) {
        const q = arg.toLowerCase();
        const hits = data.models.filter((m) => m.id.toLowerCase().includes(q) || String(m.label).toLowerCase().includes(q));
        if (hits.length === 1) target = hits[0];
        else {
          pushChatNote({
            type: 'models',
            slot: 'model',
            data: { ...data, models: hits.length ? hits : data.models, warning: hits.length ? `${hits.length} models match "${arg}". Choose one.` : `No model matched "${arg}".` },
          });
          return;
        }
      }
      await setProviderModel(target.id);
    } catch (err) {
      replaceChatNote(id, { type: 'info', slot: 'model', text: `Could not switch model: ${err.message}` });
    }
    return;
  }

  pushChatNote({ type: 'info', text: `Unknown command ${cmd}. Type /help for all commands.` });
}

function updateSlashHint() {
  const hint = $('slashHint');
  const text = $('slideAiPrompt').value;
  if (!text.startsWith('/') || /\s/.test(text)) {
    hint.hidden = true;
    return;
  }
  const hits = SLASH_COMMANDS.filter((c) => c.cmd.startsWith(text.toLowerCase()));
  if (!hits.length) {
    hint.hidden = true;
    return;
  }
  hint.innerHTML = hits
    .map((c) => `<button type="button" class="slash-chip" data-hint-cmd="${esc(c.cmd)}">${esc(c.cmd)}<small>${esc(c.hint)}</small></button>`)
    .join('');
  hint.hidden = false;
  hint.querySelectorAll('[data-hint-cmd]').forEach((b) => {
    b.addEventListener('click', () => {
      $('slideAiPrompt').value = '';
      updateSlashHint();
      handleSlashCommand(b.dataset.hintCmd);
    });
  });
}

$('slideAiPrompt').addEventListener('input', updateSlashHint);
$('slideModelPill').addEventListener('click', () => handleSlashCommand('/model'));
$('slideUsagePill').addEventListener('click', () => handleSlashCommand('/usage'));
$('slideAiProviderSelect').addEventListener('change', () => {
  renderModelPill();
  refreshQuotaPill();
});

/** Saves a deck and remembers the saved copy. The caller decides what to show. */
async function putDeck(slug, deck) {
  const res = await api(`/api/v1/workspaces/${encodeURIComponent(slug)}/decks/${encodeURIComponent(deck.id)}`, { method: 'PUT', body: deck });
  if (isActiveProject(slug)) rememberSavedDeck(res.deck);
  return res.deck;
}

function rememberSavedDeck(deck) {
  const idx = state.decks.findIndex((d) => d.id === deck.id);
  if (idx !== -1) state.decks[idx] = deck;
  if (deck.slug === 'prepared-overview') state.preparedDeck = deck;
}

async function sendSlideChat() {
  if (!state.activeWorkspace || !state.activeDeck) return;
  const message = $('slideAiPrompt').value.trim();
  if (!message) return;

  if (message.startsWith('/')) {
    $('slideAiPrompt').value = '';
    updateSlashHint();
    await handleSlashCommand(message);
    return;
  }

  if (state.chatPending) {
    toast('Wait for the current AI reply to finish');
    return;
  }

  const providerId = $('slideAiProviderSelect').value || null;
  if (!providerId && !state.aiProviders.length) {
    openAiProviderModal();
    return;
  }

  const btn = $('slideAiRunBtn');
  const prevSlides = structuredClone(state.activeDeck.slides);
  const scope = $('slideAiScope').value;
  const provObj = state.aiProviders.find((p) => p.id === providerId) || state.aiProviders[0];
  const providerLabel = provObj ? `${provObj.name} (${provObj.model})` : 'AI';
  const startedAt = Date.now();
  const { slug } = state.activeWorkspace;
  const { id: deckId, title: deckTitle } = state.activeDeck;
  const slideIndex = state.activeSlideIndex;
  // The person may open another deck or project before the answer comes.
  const stillOpen = () => isActiveProject(slug) && state.activeDeck?.id === deckId;
  const pendingState = { slug, deckId, message, scope, providerLabel, elapsed: 0 };
  state.chatNotes = [];
  state.chatPending = pendingState;

  $('slideAiPrompt').value = '';
  btn.disabled = true;
  btn.textContent = '…';
  renderDeckChat();

  const timer = setInterval(() => {
    pendingState.elapsed = Math.floor((Date.now() - startedAt) / 1000);
    if (!openDeckPending()) return;
    const elapsedEl = $('chatPendingElapsed');
    if (elapsedEl) elapsedEl.textContent = `(${pendingState.elapsed}s)`;
    const step2El = $('chatPendingStep2');
    if (step2El && pendingState.elapsed >= 1 && !step2El.classList.contains('done')) {
      step2El.classList.remove('active');
      step2El.classList.add('done');
      const scopeLabel = pendingState.scope === 'slide' ? `Slide ${slideIndex + 1}` : `alla ${state.activeDeck?.slides?.length || 0} slides`;
      step2El.textContent = `✓ Analyserar ${scopeLabel}`;
    }
  }, 1000);

  try {
    // The AI works on the saved deck: save first, so it sees these edits and cannot replace them.
    if (deckUnsaved()) {
      const sent = JSON.stringify(state.activeDeck);
      const saved = await putDeck(slug, state.activeDeck);
      if (stillOpen() && JSON.stringify(state.activeDeck) === sent) {
        state.activeDeck = structuredClone(saved);
        renderSlideStudio();
      }
    }
    const baseChatUrl = `/api/v1/workspaces/${encodeURIComponent(slug)}/decks/${encodeURIComponent(deckId)}/chat`;
    const started = await api(`${baseChatUrl}?async=1`, {
      method: 'POST',
      body: {
        providerId,
        message,
        scope,
        slideIndex,
      },
    });

    let res = started;
    if (started.jobId) {
      let pollErrors = 0;
      while (true) {
        await new Promise((r) => setTimeout(r, 1200));
        let job;
        try {
          job = await api(`${baseChatUrl}/jobs/${encodeURIComponent(started.jobId)}`);
          pollErrors = 0;
        } catch (pollErr) {
          const status = Number(pollErr?.status || 0);
          if (status === 404) {
            const chatSnap = await api(baseChatUrl).catch(() => null);
            const last = (chatSnap?.messages || []).at(-1);
            if (last && last.role === 'assistant' && Date.parse(last.created_at) >= startedAt - 2000) {
              const decksSnap = await api(`/api/v1/workspaces/${encodeURIComponent(slug)}/decks`).catch(() => null);
              const recoveredDeck = decksSnap?.decks?.find((d) => d.id === deckId) || state.activeDeck;
              res = {
                messages: chatSnap.messages,
                deck: recoveredDeck,
                slides_updated: Number(last.slides_updated || 0),
                changes: Array.isArray(last.changes) ? last.changes : [],
              };
              break;
            }
            throw pollErr;
          }
          if (status > 0 && status < 500) throw pollErr;
          pollErrors += 1;
          if (pollErrors > 4) throw pollErr;
          continue;
        }
        if (job.status === 'done') {
          res = job.result;
          break;
        }
        if (job.status === 'error') {
          throw new Error(job.error || 'AI chat failed');
        }
      }
    }

    clearInterval(timer);
    state.chatPending = null;
    const editedMeanwhile = stillOpen() && deckUnsaved();
    if (res.slides_updated > 0 && isActiveProject(slug)) rememberSavedDeck(res.deck);
    if (!stillOpen()) {
      toast(`AI finished with "${deckTitle}"`);
      return;
    }
    state.deckChatMessages = res.messages || [];
    if (
      res.slides_updated > 0 &&
      (!editedMeanwhile || confirm(`AI changed "${deckTitle}" while you were editing it. Show the AI's version and discard your edits since you sent the message?`))
    ) {
      state.deckUndoSlides = prevSlides;
      state.activeDeck = structuredClone(res.deck);
      // Auto-jump preview to the first added/edited slide so the change is immediately visible
      const firstJump = (res.changes || []).find(
        (c) => (c.action === 'added' || c.action === 'edited') && Number.isInteger(c.slideIndex),
      );
      if (firstJump) state.activeSlideIndex = firstJump.slideIndex;
      renderSlideStudio();
      toast(`The AI made ${res.slides_updated} change${res.slides_updated > 1 ? 's' : ''}`);
    }
    renderDeckChat();
  } catch (err) {
    clearInterval(timer);
    state.chatPending = null;
    if (!stillOpen()) {
      toast(`"${deckTitle}": ${err.message}`);
      return;
    }
    // Give the message back, unless a new one is being written.
    if (!$('slideAiPrompt').value) $('slideAiPrompt').value = message;
    state.deckChatMessages.push({
      role: 'error',
      content: `Error: ${err.message}`,
      created_at: new Date().toISOString(),
    });
    renderDeckChat();
    toast(err.message);
  } finally {
    clearInterval(timer);
    state.chatPending = null;
    btn.disabled = false;
    btn.textContent = 'Send';
    if (stillOpen() && state.activeTab === 'slides' && !$('slideEditPane').contains(document.activeElement)) $('slideAiPrompt').focus();
    refreshQuotaPill();
  }
}

$('slideAiRunBtn').addEventListener('click', sendSlideChat);
$('chatMediaFile').addEventListener('change', async (e) => {
  const file = e.target.files?.[0];
  if (!file) return;
  try {
    const asset = await uploadWorkspaceMediaFile(file);
    if (asset) {
      const box = $('slideAiPrompt');
      const note = `Use the uploaded image "${asset.label}" (${asset.url}) `;
      box.value = box.value ? `${box.value}\n${note}` : note;
      box.focus();
    }
  } catch (err) {
    toast(err.message);
  } finally {
    e.target.value = '';
  }
});
$('slideAiPrompt').addEventListener('paste', async (e) => {
  const items = [...(e.clipboardData?.items || [])];
  const imgItem = items.find((it) => it.type.startsWith('image/'));
  if (!imgItem) return;
  e.preventDefault();
  const file = imgItem.getAsFile();
  if (!file) return;
  const label = prompt('Name for the pasted screenshot (for example "Side panel"):', 'Screenshot');
  if (label === null) return;
  try {
    const asset = await uploadWorkspaceMediaFile(file, label.trim() || 'Screenshot');
    if (asset) {
      const box = $('slideAiPrompt');
      const note = `Insert the screenshot "${asset.label}" (${asset.url}) `;
      box.value = box.value ? `${box.value}\n${note}` : note;
      box.focus();
    }
  } catch (err) {
    toast(err.message);
  }
});
$('slideAiPrompt').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    sendSlideChat();
  }
});

$('slideChatUndoBtn').addEventListener('click', async () => {
  if (!state.deckUndoSlides || !state.activeDeck || !state.activeWorkspace) return;
  const restored = state.deckUndoSlides;
  state.deckUndoSlides = null;
  state.activeDeck.slides = restored;
  const { deck } = await api(
    `/api/v1/workspaces/${encodeURIComponent(state.activeWorkspace.slug)}/decks/${encodeURIComponent(state.activeDeck.id)}`,
    { method: 'PUT', body: state.activeDeck },
  );
  state.activeDeck = structuredClone(deck);
  const idx = state.decks.findIndex((d) => d.id === deck.id);
  if (idx !== -1) state.decks[idx] = deck;
  renderSlideStudio();
  renderDeckChat();
  toast('Undid the latest AI change');
});

$('slideChatClearBtn').addEventListener('click', async () => {
  if (!state.activeWorkspace || !state.activeDeck) return;
  if (!state.deckChatMessages.length) {
    // Only local command output (/model, /usage…) on screen — just clear that.
    state.chatNotes = [];
    renderDeckChat();
    return;
  }
  if (!confirm('Clear the chat history for this presentation?')) return;
  await api(
    `/api/v1/workspaces/${encodeURIComponent(state.activeWorkspace.slug)}/decks/${encodeURIComponent(state.activeDeck.id)}/chat`,
    { method: 'DELETE' },
  );
  state.deckChatMessages = [];
  state.chatNotes = [];
  renderDeckChat();
  toast('Chatten rensad');
});

$('slideCliHandoffBtn').addEventListener('click', async () => {
  if (!state.activeWorkspace || !state.activeDeck) return;
  const instruction = $('slideAiPrompt').value.trim();
  const data = await api(
    `/api/v1/workspaces/${encodeURIComponent(state.activeWorkspace.slug)}/decks/${encodeURIComponent(state.activeDeck.id)}/cli-prompt`,
    { method: 'POST', body: { instruction } },
  );
  openModal(
    'Iterate with Claude Code / Antigravity CLI',
    `<p class="muted sm">No extra API key needed — your CLI agent reads your Brand Kit & memories over MCP and saves slides straight back into Slide Studio via <code>save_deck</code>.</p>
    <div class="stack xs">
      <div class="row between"><label class="sm bold">Prompt (paste into Claude Code / Antigravity / Cursor)</label><button class="btn ghost xs" id="copyCliPrompt">Copy</button></div>
      <pre class="code-box" id="cliPromptText">${esc(data.prompt)}</pre>
    </div>
    <div class="stack xs">
      <div class="row between"><label class="sm bold">Claude Code One-Liner</label><button class="btn ghost xs" id="copyClaudeCmd">Copy</button></div>
      <pre class="code-box" id="claudeCmdText">${esc(data.claudeCodeCmd)}</pre>
    </div>
    <div class="stack xs">
      <div class="row between"><label class="sm bold">Antigravity CLI One-Liner</label><button class="btn ghost xs" id="copyAgyCmd">Copy</button></div>
      <pre class="code-box" id="agyCmdText">${esc(data.antigravityCmd)}</pre>
    </div>`,
    (body) => {
      const bindCopy = (btnId, srcId) => {
        body.querySelector(btnId).addEventListener('click', async () => {
          await copyText(body.querySelector(srcId).textContent);
        });
      };
      bindCopy('#copyCliPrompt', '#cliPromptText');
      bindCopy('#copyClaudeCmd', '#claudeCmdText');
      bindCopy('#copyAgyCmd', '#agyCmdText');
    },
  );
});

async function saveDeck() {
  if (!state.activeWorkspace || !state.activeDeck) return;
  const { slug } = state.activeWorkspace;
  const { id } = state.activeDeck;
  const deck = await putDeck(slug, state.activeDeck);
  if (isActiveProject(slug) && state.activeDeck?.id === id) {
    state.activeDeck = structuredClone(deck);
    await loadSlidesTab();
  }
  toast('Slide deck saved');
}

async function deleteDeck() {
  if (!state.activeWorkspace || !state.activeDeck) return;
  if (!confirm(`Delete deck "${state.activeDeck.title}"?`)) return;
  await api(
    `/api/v1/workspaces/${encodeURIComponent(state.activeWorkspace.slug)}/decks/${encodeURIComponent(state.activeDeck.id)}`,
    { method: 'DELETE' },
  );
  state.activeDeck = null;
  await loadWorkspaces();
  await loadSlidesTab();
  toast('Deck deleted');
}

// Fullscreen Presenter
function openPresent() {
  if (!state.activeDeck?.slides?.length) return;
  $('presentOverlay').hidden = false;
  renderPresentSlide();
}
function renderPresentSlide() {
  const deck = state.activeDeck;
  if (!deck) return;
  const host = $('presentSlide');
  host.innerHTML = '<div class="slide-canvas"></div>';
  renderSlideCanvas(host.firstChild, deck.slides[state.activeSlideIndex], state.brand, {
    workspaceName: state.activeWorkspace.name,
    index: state.activeSlideIndex,
    total: deck.slides.length,
  });
  $('presentCounter').textContent = `${state.activeSlideIndex + 1} / ${deck.slides.length}`;
}
$('presentExit').addEventListener('click', () => ($('presentOverlay').hidden = true));
$('presentPrev').addEventListener('click', () => {
  if (state.activeSlideIndex > 0) {
    state.activeSlideIndex--;
    renderPresentSlide();
  }
});
$('presentNext').addEventListener('click', () => {
  if (state.activeDeck && state.activeSlideIndex < state.activeDeck.slides.length - 1) {
    state.activeSlideIndex++;
    renderPresentSlide();
  }
});
window.addEventListener('keydown', (e) => {
  if ($('presentOverlay').hidden) return;
  if (e.key === 'Escape') $('presentOverlay').hidden = true;
  if (e.key === 'ArrowRight' || e.key === ' ') $('presentNext').click();
  if (e.key === 'ArrowLeft') $('presentPrev').click();
});

// ---------------- TAB 5: CONNECT & ACCESS ----------------

async function loadConnectTab() {
  const [{ tokens }, { teams }] = await Promise.all([
    api('/api/v1/tokens'),
    api('/api/v1/teams'),
    loadAiProviders(),
    loadClaudeGateway(),
  ]);
  state.tokens = tokens;
  state.teams = teams;

  renderDevices(tokens);

  if (state.activeWorkspace) {
    const slug = encodeURIComponent(state.activeWorkspace.slug);
    const loadSnippets = async () => {
      const client = $('snippetClient').value;
      const snippets = await api(`/api/v1/workspaces/${slug}/snippets?client=${encodeURIComponent(client)}`);
      $('snippetMcp').textContent = snippets.mcpJson;
      $('snippetAgents').textContent = snippets.agentsSnippet;
    };
    $('snippetClient').onchange = () => loadSnippets().catch((err) => toast(err.message));
    await loadSnippets();
  }

  $('teamsList').innerHTML = teams
    .map(
      (t) => `<div class="token-row">
        <div>
          <b>${esc(t.name)}</b> <span class="muted xs">(${esc(t.slug)})</span>
          <div class="muted xs">${t.members.map((m) => esc(m.display_name)).join(', ') || 'No members'}</div>
        </div>
      </div>`,
    )
    .join('');

  if (state.user.role === 'admin') {
    $('usersAdminBox').hidden = false;
    $('newUserTeam').innerHTML = teams
      .map((t) => `<option value="${esc(t.id)}">${esc(t.name)}</option>`)
      .join('');
    const { users } = await api('/api/v1/users');
    state.users = users;
    $('usersList').innerHTML = users
      .map(
        (u) => `<div class="token-row"><span><b>${esc(u.display_name)}</b> <span class="muted xs">@${esc(u.username)}</span></span><span class="pill">${esc(u.role)}</span></div>`,
      )
      .join('');
  }
}

function timeAgo(iso) {
  if (!iso) return 'never';
  const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return `${Math.floor(s / 86400)} d ago`;
}

function renderDevices(tokens) {
  const list = $('tokensList');
  if (!tokens.length) {
    list.innerHTML = '<p class="muted sm">No connected devices yet.</p>';
    return;
  }
  list.innerHTML = tokens
    .map((t) => {
      const where = t.hostname || t.last_ip;
      const meta = [
        where ? `<span title="${esc(t.last_ip)}">${esc(where)}</span>` : '',
        t.default_workspace_name ? esc(t.default_workspace_name) : '',
        `used ${timeAgo(t.last_used_at)}`,
      ].filter(Boolean);
      return `<div class="token-row" data-id="${esc(t.id)}">
        <div class="flex-1">
          <b class="device-name">${esc(t.name)}</b>
          <span class="pill">${t.kind === 'cli' ? 'Trail CLI' : 'MCP'}</span>
          <div class="muted xs">${meta.join(' · ')}</div>
        </div>
        <button class="btn ghost xs" data-rename>Rename</button>
        <button class="btn danger xs" data-revoke>Revoke</button>
      </div>`;
    })
    .join('');

  list.querySelectorAll('.token-row').forEach((row) => {
    const id = encodeURIComponent(row.dataset.id);
    row.querySelector('[data-revoke]').addEventListener('click', async () => {
      if (!confirm(`Revoke "${row.querySelector('.device-name').textContent}"? It loses access immediately.`)) return;
      await api(`/api/v1/tokens/${id}`, { method: 'DELETE' });
      toast('Device revoked');
      await loadConnectTab();
    });
    row.querySelector('[data-rename]').addEventListener('click', () => {
      const nameEl = row.querySelector('.device-name');
      const input = Object.assign(document.createElement('input'), {
        className: 'input xs',
        value: nameEl.textContent,
      });
      nameEl.replaceWith(input);
      input.focus();
      input.select();
      let done = false;
      const save = async () => {
        if (done) return;
        done = true;
        const name = input.value.trim();
        if (name && name !== nameEl.textContent) {
          await api(`/api/v1/tokens/${id}`, { method: 'PATCH', body: { name } });
          toast('Device renamed');
        }
        await loadConnectTab();
      };
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') save();
        if (e.key === 'Escape') {
          done = true;
          loadConnectTab();
        }
      });
      input.addEventListener('blur', save);
    });
  });
}

/** One reveal box for whatever was just created: label, secret values with copy buttons, a note. */
function showReveal(title, items, note) {
  const box = $('connectReveal');
  box.hidden = false;
  box.innerHTML = `<b>${esc(title)}</b>${items
    .map(
      (it, i) => `<div class="row between gap-sm" style="margin-top:6px">
        <code class="flex-1" style="word-break:break-all">${esc(it.value)}</code>
        <button class="btn ghost xs" data-copy-reveal="${i}">Copy${it.label ? ` ${esc(it.label)}` : ''}</button>
      </div>`,
    )
    .join('')}${note ? `<div class="muted xs" style="margin-top:6px">${esc(note)}</div>` : ''}`;
  box.querySelectorAll('[data-copy-reveal]').forEach((b) =>
    b.addEventListener('click', async () => {
      await copyText(items[Number(b.dataset.copyReveal)].value);
    }),
  );
}

async function createCliCode() {
  if (!state.activeWorkspace) return toast('Select a workspace first');
  const r = await api('/api/cli/web/login-codes', {
    method: 'POST',
    body: { workspace: state.activeWorkspace.slug },
  });
  showReveal(
    `Run on the machine to connect (${state.activeWorkspace.name})`,
    [{ value: r.command }],
    'One-time code, valid for 10 minutes. The device shows up below once it signs in.',
  );
}

$('createTokenBtn').addEventListener('click', async () => {
  const name = $('newTokenName').value.trim() || 'Dev Machine';
  const created = await api('/api/v1/tokens', {
    method: 'POST',
    body: { name, workspace: state.activeWorkspace?.slug },
  });
  $('newTokenName').value = '';
  showReveal(`MCP token for ${name}`, [{ value: created.token }], 'Shown once. Paste it into the MCP config below.');
  await loadConnectTab();
});

$('createTeamBtn').addEventListener('click', async () => {
  const name = $('newTeamName').value.trim();
  if (!name) return;
  await api('/api/v1/teams', { method: 'POST', body: { name } });
  $('newTeamName').value = '';
  await loadConnectTab();
  toast(`Team "${name}" created`);
});

$('createUserBtn').addEventListener('click', async () => {
  try {
    await api('/api/v1/users', {
      method: 'POST',
      body: {
        username: $('newUserUsername').value,
        display_name: $('newUserDisplay').value,
        password: $('newUserPass').value,
        team_id: $('newUserTeam').value,
      },
    });
    $('newUserUsername').value = '';
    $('newUserDisplay').value = '';
    $('newUserPass').value = '';
    await loadConnectTab();
    toast('Team member added');
  } catch (err) {
    toast(err.message);
  }
});

document.querySelectorAll('.copy-btn').forEach((btn) => {
  btn.addEventListener('click', async () => {
    const text = $(btn.dataset.copy).textContent;
    await copyText(text);
  });
});

boot().catch((err) => {
  console.error(err);
  toast(err.message);
});

/** A node with more links than this pulls on each of them less. See stepPhysics. */
const MAX_FULL_SPRINGS = 40;

const NODE_COLORS = {
  workspace: '#e5534b',
  repo: '#06b6d4',
  rule: '#f59e0b',
  learning: '#6366f1',
  skill: '#10b981',
  tag: '#64748b',
  brand: '#ec4899',
  deck: '#a855f7',
};

const CLUSTER_TINTS = [
  '229, 83, 75',   // coral
  '56, 189, 248',  // sky
  '168, 85, 247',  // violet
  '16, 185, 129',  // emerald
  '245, 158, 11',  // amber
  '236, 72, 153',  // pink
];

const EDGE_COLORS = {
  contains: 'rgba(148, 179, 214, 0.20)',
  in_repo: 'rgba(6, 182, 212, 0.26)',
  tagged: 'rgba(100, 116, 139, 0.16)',
  shared_file: 'rgba(129, 140, 248, 0.42)',
  brand: 'rgba(236, 72, 153, 0.36)',
  replaces: 'rgba(245, 158, 11, 0.78)',
  relates_to: 'rgba(16, 185, 129, 0.70)',
  derived_from: 'rgba(168, 85, 247, 0.72)',
  depends_on: 'rgba(229, 83, 75, 0.78)',
};

const DIRECTIONAL_EDGES = new Set(['replaces', 'depends_on', 'derived_from']);

const TOOL_COLORS = {
  get_context: '#38bdf8',
  search_learnings: '#22d3ee',
  check_diff: '#f59e0b',
  check_diff_conflict: '#ef4444',
  save_learning: '#10b981',
  update_learning: '#34d399',
  delete_learning: '#fb7185',
  link_memory: '#818cf8',
  use_skill: '#a855f7',
  edit_skill: '#a855f7',
  finish_skill: '#34d399',
  get_brand: '#ec4899',
  make_collateral: '#ec4899',
  save_deck: '#f472b6',
  team_overview: '#38bdf8',
  trail_ask: '#38bdf8',
  file_edit: '#f59e0b',
  test_pulse: '#22d3ee',
  live_activity: '#38bdf8',
  ai_embedding: '#22c55e',
  ai_curation: '#a78bfa',
  ai_improvement_done: '#22c55e',
  ai_improvement_error: '#ef4444',
  ai_working: '#8b5cf6',
  ai_link: '#c084fc',
  ai_sharpen: '#a78bfa',
  ai_merge: '#e879f9',
  ai_stale: '#94a3b8',
  ai_github_review: '#d946ef',
  ai_github_issue: '#f472b6',
  ai_github_finding: '#c084fc',
  ai_tool: '#818cf8',
};

function roundRectPath(ctx, x, y, w, h, r) {
  const rad = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rad, y);
  ctx.arcTo(x + w, y, x + w, y + h, rad);
  ctx.arcTo(x + w, y + h, x, y + h, rad);
  ctx.arcTo(x, y + h, x, y, rad);
  ctx.arcTo(x, y, x + w, y, rad);
  ctx.closePath();
}

function polygonPath(ctx, cx, cy, r, sides, rotation = -Math.PI / 2) {
  ctx.beginPath();
  for (let i = 0; i < sides; i++) {
    const a = rotation + (i / sides) * Math.PI * 2;
    const x = cx + Math.cos(a) * r;
    const y = cy + Math.sin(a) * r;
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  }
  ctx.closePath();
}

// TV "All Projects" cell layout
const TV_TOP = 54; // default px reserved for the top bar (the TV measures the real height)
// Lucide "brain" (ISC licence), 24 x 24, stroked: a repo that only exists in memories, not on GitHub.
const BRAIN_MARK = new Path2D(
  'M12 5a3 3 0 1 0-5.997.125 4 4 0 0 0-2.526 5.77 4 4 0 0 0 .556 6.588A4 4 0 1 0 12 18Z' +
    'M12 5a3 3 0 1 1 5.997.125 4 4 0 0 1 2.526 5.77 4 4 0 0 1-.556 6.588A4 4 0 1 1 12 18Z' +
    'M15 13a4.5 4.5 0 0 1-3-4 4.5 4.5 0 0 1-3 4M17.599 6.5a3 3 0 0 0 .399-1.375M6.003 5.125A3 3 0 0 0 6.401 6.5' +
    'M3.477 10.896a4 4 0 0 1 .585-.396M19.938 10.5a4 4 0 0 1 .585.396M6 18a4 4 0 0 1-1.967-.516M19.967 17.484A4 4 0 0 1 18 18',
);
const GITHUB_MARK = new Path2D('M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z');
const TV_RULE_COLOR = '#a5b4fc';
const HOT_MS = 90_000; // a project stays "working" (big cell) this long after an event
const TV_MAX_W = 1920; // Android TV draws apps in full HD at most, also on a 4K panel
const TV_MAX_H = 1080;
const MOTION_SCALE_MIN = 0.625; // lowest share of full resolution while things move
const SHARPEN_AFTER_MS = 1000; // stillness before going back to full resolution
const IDLE_CHECK_MS = 30; // how often a TV with nothing to draw looks for something new
const ACTIVE_MS = 10 * 60_000; // projects idle longer than this are dimmed
const HUB_TYPES = new Set(['repo', 'brand', 'deck']);
const MEMORY_TYPES = new Set(['rule', 'learning', 'skill']);

const STATE_COLORS = { working: '#38bdf8', waiting: '#a7b8cc', attention: '#fbbf24', paused: '#c4b5fd', unknown: '#94a3b8' };

function relativeTime(ms, now) {
  if (!ms) return 'no activity yet';
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 15) return 'active just now';
  if (s < 60) return `active ${s}s ago`;
  const m = Math.round(s / 60);
  if (m < 60) return `active ${m}m ago`;
  const h = Math.round(m / 60);
  if (h < 48) return `active ${h}h ago`;
  return `active ${Math.round(h / 24)}d ago`;
}

function hashUnit(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return ((h >>> 0) % 1000) / 1000;
}

/**
 * What the screens call a model: Claude Code runs show their Claude alias,
 * gateway chat models show "AI-vall", and the embedder keeps its own name.
 */
export function modelName(model, host = '', kind = 'chat') {
  if (kind === 'embed') return model || 'embedder';
  if (host === 'claude-code') return model ? `Claude ${model}` : 'Claude';
  return 'AI-vall';
}

export class MemoryGraphView {
  constructor(canvas, { onSelect, onHover } = {}) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.onSelect = onSelect;
    this.onHover = onHover;

    this.rawNodes = [];
    this.rawEdges = [];
    this.nodes = [];
    this.edges = [];
    this.nodeMap = new Map();
    this.clusters = new Map();

    this.visibleTypes = new Set([
      'workspace',
      'repo',
      'rule',
      'learning',
      'skill',
      'tag',
      'brand',
      'deck',
    ]);
    this.layout = 'constellation'; // 'constellation' | 'orbit'
    this.searchTerm = '';
    this.selectedId = null;
    this.hoveredId = null;
    this.frozen = false;

    this.camera = { x: 0, y: 0, zoom: 1 };
    this.targetCamera = { x: 0, y: 0, zoom: 1 };
    this.draggingNode = null;
    this.panning = false;
    this.panStart = { x: 0, y: 0 };
    this.pointerScreen = { x: 0, y: 0 };
    this.rafId = null;
    this.energy = 1;
    this.tickCount = 0;
    this.pendingFit = false;

    // Live memory activity state
    this.nodePulses = new Map();
    this.livePackets = [];
    this.autoFollow = false;
    this.tvDisplay = false;
    this.compactClusters = false;
    this.autoFollowResetTimer = null;
    this.activity = new Map(); // workspaceId -> last activity ms
    this.llm = new Map(); // workspaceId -> { calls: Map(id -> call) } for model calls running now
    this.hotWs = null;
    this.cellSlots = [];
    this.cellCounts = new Map(); // workspaceId -> { mem, repos }, rebuilt per setData
    this.onFrame = null; // called after every drawn frame (TV overlays follow the camera)
    this._lastDrawAt = 0;
    // TV rendering quality: a still picture is drawn at full device resolution (sharp);
    // while things move, slow boxes may use a lower, adaptive resolution (smooth).
    this.topInset = TV_TOP; // measured top-bar height on the TV
    this.ui = 0; // TV page: size of its body text in px, so the canvas text matches it (0 = built-in sizes)
    this.projectStates = new Map(); // workspaceId -> { state, label, reason }, set by the TV page
    this.renderScale = 1; // current internal resolution factor
    this.motionScale = 1; // learned factor used while animating
    this.sharp = true; // drawing at full resolution
    this._idleSince = 0; // when something last moved
    this._drawMsAvg = 0;
    this._scaleCheckAt = 0;
    this._staticCanvas = null;
    this._staticCtx = null;
    this._staticDirty = true;
    this._staticBuiltAt = 0;
    this._lastCamSig = '';
    this._cellsSettled = true;
    this._textWidthCache = new Map();
    this._dirty = true;
    this._orbitSettled = false;

    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(canvas.parentElement);
    this.resize();
    this.bindEvents();
    this.startLoop();
  }

  /** The clock for activity times. The TV page replaces it with the hub's: a TV's own is often wrong. */
  now() {
    return Date.now();
  }

  /** Project activity from the newest memory and the running calls, so cells sort sensibly before any live event. */
  seedActivity() {
    for (const n of this.nodes) {
      const t = Math.min(Date.parse(n.meta?.updated_at || ''), this.now() - HOT_MS);
      if (t > (this.activity.get(n.workspaceId) || 0)) this.activity.set(n.workspaceId, t);
    }
    // A model call may have been reported before the graph was here.
    for (const [id, st] of this.llm) {
      if (this.clusters.has(id) && [...st.calls.values()].some((c) => c.kind !== 'embed')) this.activity.set(id, this.now());
    }
  }

  /** On the TV page an amber mark means trouble, so a rule memory is a calm diamond there. */
  nodeColor(n) {
    if (this.ui && n.type === 'rule') return TV_RULE_COLOR;
    return NODE_COLORS[n.type];
  }

  markDirty(staticChanged = true) {
    this._dirty = true;
    if (staticChanged) this._staticDirty = true;
  }

  /** Pixel ratio for the canvas. TV: enough for full HD, which is also the GPU's largest surface, and at least 1x. */
  pixelRatio() {
    const device = window.devicePixelRatio || 1;
    if (!this.tvDisplay) return Math.min(device, 2);
    const fullHd = Math.min(TV_MAX_W / this.width, TV_MAX_H / this.height);
    return Math.min(device, Math.max(1, fullHd)) * this.renderScale;
  }

  /** The TV tells the graph how much space its top bar and side panels take. */
  setTopInset(px, left = this.leftInset || 0, right = this.rightInset || 0) {
    const nextTop = Math.max(30, Math.round(px));
    const nextLeft = Math.max(0, Math.round(left));
    const nextRight = Math.max(0, Math.round(right));
    if (
      Math.abs(nextTop - this.topInset) < 2 &&
      Math.abs(nextLeft - (this.leftInset || 0)) < 2 &&
      Math.abs(nextRight - (this.rightInset || 0)) < 2
    ) return;
    this.topInset = nextTop;
    this.leftInset = nextLeft;
    this.rightInset = nextRight;
    if (this.cellMode) {
      this.computeCells();
      if (!this.focusedWs) this.fitToScreen();
    }
    this.markDirty();
  }

  /** The TV page's text size; canvas text follows it, so both read from the same distance. */
  setUiSize(px) {
    if (Math.abs(px - this.ui) < 0.2) return;
    this.ui = px;
    if (this.cellMode) this.computeCells();
    this.markDirty();
  }

  /** What each project is doing, in words, for its cell header. */
  setProjectStates(states) {
    const same = states.size === this.projectStates.size && [...states].every(([id, s]) => {
      const old = this.projectStates.get(id);
      return old && old.state === s.state && old.reason === s.reason;
    });
    if (same) return;
    this.projectStates = states;
    this.markDirty();
  }

  /** Height of a cell's name and state lines; a tall cell also has a line for the reason. */
  cellHeader(h) {
    return this.ui * (h > this.ui * 16 ? 5.1 : 3.9);
  }

  /** Change only the backing-store resolution (no layout work), then redraw. */
  applyPixelRatio() {
    const dpr = this.pixelRatio();
    // The small addition keeps rounding errors from making the canvas a pixel short, which blurs it.
    const w = Math.floor(this.width * dpr + 0.001);
    const h = Math.floor(this.height * dpr + 0.001);
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
    }
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.markDirty();
  }

  resize() {
    const rect = this.canvas.parentElement.getBoundingClientRect();
    this.width = Math.max(300, rect.width);
    this.height = Math.max(240, rect.height);
    // Every graph reload comes through here; a canvas that keeps its size keeps its memory too.
    this.applyPixelRatio();
    if (this.cellMode) {
      this.computeCells();
      if (!this.focusedWs) this.fitToScreen();
    }
    this.markDirty();
  }

  /** TV "All Projects": every project gets its own cell in a grid that fills the screen. */
  get cellMode() {
    return this.tvDisplay && this.layout === 'constellation' && this.clusters.size > 1;
  }

  computeCells() {
    const list = [...this.clusters.values()];
    const n = list.length;
    if (!n) return;
    const leftIn = this.leftInset || 0;
    const rightIn = this.rightInset || 0;
    const W = Math.max(240, this.width - leftIn - rightIn);
    const H = Math.max(200, this.height - this.topInset);
    const now = this.now();
    const order = [...list].sort(
      (a, b) => (this.activity.get(b.id) || 0) - (this.activity.get(a.id) || 0) || String(a.label).localeCompare(String(b.label)),
    );
    const lead = order[0];
    const hot = n >= 4 && lead && now - (this.activity.get(lead.id) || 0) < HOT_MS ? lead.id : null;

    // Pick the column count that gives the roomiest cells.
    const slots = n + (hot ? 3 : 0);
    let best = { cols: 1, rows: slots, score: -1 };
    for (let cols = 1; cols <= slots; cols += 1) {
      const rows = Math.ceil(slots / cols);
      if (hot && (cols < 3 || rows < 2)) continue;
      const cw = W / cols;
      const ch = H / rows;
      const score = Math.min(cw / 1.45, ch);
      if (score > best.score) best = { cols, rows, score };
    }
    const { cols, rows } = best;
    const cw = W / cols;
    const ch = H / rows;
    const taken = Array.from({ length: rows }, () => Array(cols).fill(false));
    const cells = new Map();
    if (hot) {
      taken[0][0] = taken[0][1] = taken[1][0] = taken[1][1] = true;
      cells.set(hot, { c: 0, r: 0, cs: 2, rs: 2 });
    }
    let i = 0;
    for (const cl of order) {
      if (cl.id === hot) continue;
      while (i < rows * cols && taken[Math.floor(i / cols)][i % cols]) i += 1;
      if (i >= rows * cols) break;
      cells.set(cl.id, { c: i % cols, r: Math.floor(i / cols), cs: 1, rs: 1 });
      taken[Math.floor(i / cols)][i % cols] = true;
    }

    this.hotWs = hot;
    this.cellSlots = [];
    const startX = -this.width / 2 + leftIn;
    for (const cl of list) {
      const g = cells.get(cl.id) || { c: 0, r: 0, cs: 1, rs: 1 };
      const x = startX + g.c * cw;
      const y = -H / 2 + g.r * ch;
      const w = cw * g.cs;
      const h = ch * g.rs;
      cl.cell = { x, y, w, h };
      cl.cx = x + w / 2;
      cl.cy = y + h / 2 + 14;
      cl.R = Math.max(40, Math.min(w, h - 60) * 0.36);
      if (this.ui) {
        // The ring gets the space under the header, and moves left when a folder map fits beside it.
        const head = this.cellHeader(h);
        const room = h - head - this.ui;
        cl.R = Math.max(24, Math.min(w * 0.9, room) / 2.7);
        cl.cy = y + head + room / 2;
        const spare = w - cl.R * 2.6;
        if (spare > this.ui * 13) cl.cx = x + cl.R * 1.3 + Math.min(spare * 0.12, this.ui * 2);
      }
      this.cellSlots.push(cl.cell);
    }

    // Neat concentric rings: hub in the middle, repos/brand inside, memories outside.
    const groups = new Map();
    for (const node of this.nodes) {
      if (!groups.has(node.workspaceId)) groups.set(node.workspaceId, []);
      groups.get(node.workspaceId).push(node);
    }
    for (const [wsId, nodes] of groups) {
      const cl = this.clusters.get(wsId);
      if (!cl) continue;
      const inner = nodes.filter((n) => HUB_TYPES.has(n.type));
      const typeRank = { rule: 0, skill: 1, learning: 2 };
      const outer = nodes
        .filter((n) => n.type !== 'workspace' && !HUB_TYPES.has(n.type))
        .sort((a, b) => (typeRank[a.type] ?? 3) - (typeRank[b.type] ?? 3) || String(a.label).localeCompare(String(b.label)));
      for (const node of nodes) {
        if (node.type === 'workspace') {
          node.tx = cl.cx;
          node.ty = cl.cy;
        }
      }
      // Keep repos/brand clear of the hub: hub radius + node radius + a gap, never less than 0.45 R.
      const innerScale = Math.max(this.ui ? 0.3 : 0.55, Math.min(1, cl.R / 95));
      const innerR = Math.max(cl.R * 0.45, (21 + 14) * innerScale + (this.ui ? 16 * innerScale : 16));
      inner.forEach((node, k) => {
        // Start below the hub: the chip under a repo then never covers the hub.
        const a = Math.PI / 2 + (k / Math.max(1, inner.length)) * Math.PI * 2;
        node.tx = cl.cx + Math.cos(a) * innerR;
        node.ty = cl.cy + Math.sin(a) * innerR;
      });
      // Small cells (e.g. a 960x540 TV box): shrink the nodes so the rings never overlap.
      const scale = Math.max(this.ui ? 0.3 : 0.55, Math.min(1, cl.R / 95));
      for (const node of nodes) node.radius = (node.baseRadius || node.radius) * scale;
      const twoRings = outer.length > 22;
      outer.forEach((node, k) => {
        const ring = twoRings && k % 2 ? 0.74 : 1;
        const count = twoRings ? Math.ceil(outer.length / 2) : outer.length;
        const idx = twoRings ? Math.floor(k / 2) : k;
        const a = -Math.PI / 2 + ((idx + (ring < 1 ? 0.5 : 0)) / Math.max(1, count)) * Math.PI * 2;
        node.tx = cl.cx + Math.cos(a) * cl.R * ring;
        node.ty = cl.cy + Math.sin(a) * cl.R * ring;
      });
    }
    this._cellsSettled = false;
    this.markDirty();
  }

  /** Re-sort cells when a project cools down (called periodically by the TV). */
  refreshCells() {
    if (!this.cellMode) return;
    const lead = [...this.activity.entries()].sort((a, b) => b[1] - a[1])[0];
    const hot = this.clusters.size >= 4 && lead && this.now() - lead[1] < HOT_MS ? lead[0] : null;
    if (hot !== this.hotWs) {
      this.computeCells();
      if (!this.focusedWs) this.fitToScreen();
    }
    this.markDirty();
  }

  focusCell(wsId) {
    const cl = this.clusters.get(wsId);
    if (!cl?.cell) return false;
    const { x, y, w, h } = cl.cell;
    const H = this.height - this.topInset;
    const left = this.leftInset || 0;
    const right = this.rightInset || 0;
    const zoom = Math.max(0.6, Math.min(2.2, Math.min((this.width - left - right) / (w * 1.3), H / (h * 1.3))));
    const cx = x + w / 2;
    const cy = y + h / 2;
    this.focusedWs = wsId;
    this.targetCamera = { x: (left - right) / 2 - cx * zoom, y: this.topInset / 2 - cy * zoom, zoom };
    this.markDirty();
    return true;
  }

  /** Radius of a project's disc (the memory ring) in screen pixels. */
  getClusterScreenRadius(workspaceId) {
    const cl = this.clusters.get(workspaceId);
    if (this.cellMode) return cl?.R ? cl.R * 1.25 * this.camera.zoom : 0; // the drawn halo is 1.25 x R
    const hub = this.nodeMap.get(`ws:${workspaceId}`);
    if (!hub) return 0;
    return Math.max(0, ...this.nodes.filter((n) => n.workspaceId === workspaceId).map((n) => Math.hypot(n.x - hub.x, n.y - hub.y) + n.radius)) * this.camera.zoom;
  }

  /** A project's grid cell in screen pixels (null outside the cell grid). */
  getCellScreenRect(workspaceId) {
    const cl = this.clusters.get(workspaceId);
    if (!this.cellMode || !cl?.cell) return null;
    const { x, y, w, h } = cl.cell;
    const a = this.worldToScreen(x, y);
    return { x: a.x, y: a.y, w: w * this.camera.zoom, h: h * this.camera.zoom };
  }

  getNodeScreenPos(id) {
    const n = this.nodeMap.get(id);
    if (!n) return null;
    return { ...this.worldToScreen(n.x, n.y), radius: n.radius * this.camera.zoom };
  }

  setTvDisplayMode(val) {
    this.tvDisplay = Boolean(val);
    this.resize();
  }

  setData(graph) {
    const prevPos = new Map(this.nodes.map((n) => [n.id, { x: n.x, y: n.y }]));
    this.rawNodes = graph.nodes || [];
    this.rawEdges = graph.edges || [];

    // Build per-workspace constellation centers. On the TV "All Projects" view the
    // projects need to stay within one glance, so pack the centers much closer.
    const wsNodes = this.rawNodes.filter((n) => n.type === 'workspace');
    this.clusters.clear();
    const wsCount = Math.max(1, wsNodes.length);
    const compact = this.tvDisplay && wsNodes.length > 1;
    const reposition = this.compactClusters !== compact;
    this.compactClusters = compact;
    const spread = wsCount === 1 ? 0 : Math.max(260, 175 * wsCount);
    const cols = Math.ceil(Math.sqrt(wsCount));
    const rows = Math.ceil(wsCount / cols);

    wsNodes.forEach((ws, idx) => {
      let cx = 0;
      let cy = 0;
      if (wsCount > 1) {
        if (compact) {
          // A slightly irregular grid reads as a constellation instead of an orbit,
          // and keeps every cluster halo clear of its neighbors.
          const gx = (idx % cols) - (cols - 1) / 2;
          const gy = Math.floor(idx / cols) - (rows - 1) / 2;
          cx = gx * 360 + (hashUnit(`${ws.id}:x`) - 0.5) * 40;
          cy = gy * 360 + (hashUnit(`${ws.id}:y`) - 0.5) * 40;
        } else {
          const angle = (idx / wsCount) * Math.PI * 2 - Math.PI / 2;
          cx = Math.cos(angle) * spread;
          cy = Math.sin(angle) * spread;
        }
      }
      this.clusters.set(ws.workspaceId, {
        id: ws.workspaceId,
        label: ws.label,
        cx,
        cy,
        tint: CLUSTER_TINTS[idx % CLUSTER_TINTS.length],
        orbitRadii: [92, 162, 232],
      });
    });

    this.nodes = this.rawNodes.map((n, i) => {
      const old = prevPos.get(n.id);
      const cl = this.clusters.get(n.workspaceId) || { cx: 0, cy: 0, tint: CLUSTER_TINTS[0] };
      const angle = hashUnit(n.id) * Math.PI * 2;
      const dist =
        n.type === 'workspace'
          ? 0
          : n.type === 'repo' || n.type === 'brand' || n.type === 'deck'
            ? (compact ? 52 : 85)
            : compact
              ? 76 + (i % 4) * 14
              : 145 + (i % 4) * 28;
      return {
        ...n,
        x: old && !reposition ? old.x : cl.cx + Math.cos(angle) * dist,
        y: old && !reposition ? old.y : cl.cy + Math.sin(angle) * dist,
        tx: cl.cx,
        ty: cl.cy,
        vx: 0,
        vy: 0,
        radius: this.computeRadius(n),
        baseRadius: this.computeRadius(n),
      };
    });

    this.nodeMap = new Map(this.nodes.map((n) => [n.id, n]));

    this.cellCounts.clear();
    for (const n of this.nodes) {
      if (!this.cellCounts.has(n.workspaceId)) this.cellCounts.set(n.workspaceId, { mem: 0, repos: 0 });
      const c = this.cellCounts.get(n.workspaceId);
      if (MEMORY_TYPES.has(n.type)) c.mem += 1;
      if (n.type === 'repo') c.repos += 1;
    }

    this.seedActivity();
    if (this.cellMode) {
      this.computeCells();
      for (const n of this.nodes) {
        if (!prevPos.has(n.id) || reposition) {
          n.x = n.tx;
          n.y = n.ty;
        }
      }
    }

    this.edges = this.rawEdges
      .map((e) => {
        const sourceNode = this.nodeMap.get(e.source);
        const targetNode = this.nodeMap.get(e.target);
        const curveSign = hashUnit(`${e.source}:${e.target}`) > 0.5 ? 1 : -1;
        const curveAmount = e.type === 'contains' || e.type === 'in_repo' ? 0.10 : 0.18;
        return {
          ...e,
          sourceNode,
          targetNode,
          curve: curveSign * curveAmount,
        };
      })
      .filter((e) => e.sourceNode && e.targetNode);

    this.computeOrbitTargets();
    if (this.layout === 'orbit') {
      for (const n of this.nodes) {
        n.x = n.tx;
        n.y = n.ty;
      }
    }

    this.energy = 1;
    this._orbitSettled = false;
    this.pendingFit = true;
    this.markDirty();
    if (this.selectedId && !this.nodeMap.has(this.selectedId)) {
      this.selectedId = null;
      this.onSelect?.(null, []);
    }
  }

  computeOrbitTargets() {
    const byWs = new Map();
    for (const n of this.nodes) {
      if (!byWs.has(n.workspaceId)) byWs.set(n.workspaceId, []);
      byWs.get(n.workspaceId).push(n);
    }

    for (const [wsId, list] of byWs.entries()) {
      const cl = this.clusters.get(wsId) || { cx: 0, cy: 0 };
      const ring0 = []; // workspace
      const ring1 = []; // repo, brand, deck
      const ring2 = []; // rule, skill
      const ring3 = []; // learning, tag

      for (const n of list) {
        if (n.type === 'workspace') ring0.push(n);
        else if (n.type === 'repo' || n.type === 'brand' || n.type === 'deck') ring1.push(n);
        else if (n.type === 'rule' || n.type === 'skill') ring2.push(n);
        else ring3.push(n);
      }

      const compact = this.compactClusters;
      const maxOrbit = compact ? 84 : Infinity;
      const r1 = Math.min(maxOrbit, Math.max(compact ? 52 : 82, ring1.length * (compact ? 12 : 18)));
      const r2 = Math.min(maxOrbit, Math.max(r1 + (compact ? 28 : 66), ring2.length * (compact ? 9 : 16)));
      const r3 = Math.min(maxOrbit, Math.max(r2 + (compact ? 24 : 72), ring3.length * (compact ? 8 : 13)));
      if (cl) cl.orbitRadii = [r1, r2, r3];

      const placeRing = (arr, radius, offset = 0) => {
        if (!arr.length) return;
        arr.forEach((n, idx) => {
          const a = offset + (idx / arr.length) * Math.PI * 2 - Math.PI / 2;
          n.tx = cl.cx + Math.cos(a) * radius;
          n.ty = cl.cy + Math.sin(a) * radius;
        });
      };

      for (const n of ring0) {
        n.tx = cl.cx;
        n.ty = cl.cy;
      }
      placeRing(ring1, r1, 0.2);
      placeRing(ring2, r2, 0.55);
      placeRing(ring3, r3, 0.1);
    }
  }

  computeRadius(n) {
    if (n.type === 'workspace') return 21;
    if (n.type === 'repo') return 14;
    if (n.type === 'brand') return 14;
    if (n.type === 'deck') return 14;
    if (n.type === 'rule') return 13.5;
    if (n.type === 'skill') return 13;
    if (n.type === 'tag') return 7.5 + Math.min(n.degree || 0, 6) * 0.6;
    return 10.5 + Math.min(n.weight || 1, 4) * 1.9;
  }

  setLayout(mode) {
    this.layout = mode === 'orbit' ? 'orbit' : 'constellation';
    if (this.cellMode) this.computeCells();
    this.computeOrbitTargets();
    this.energy = 0.9;
    this._orbitSettled = false;
    this.pendingFit = true;
    this.markDirty();
  }

  setTypeVisible(type, visible) {
    if (visible) this.visibleTypes.add(type);
    else this.visibleTypes.delete(type);
    this.markDirty();
  }

  setSearch(term) {
    this.searchTerm = String(term || '').trim().toLowerCase();
    if (this.searchTerm) {
      const hit = this.nodes.find((n) => this.isVisible(n) && this.matchesSearch(n));
      if (hit) this.focusNode(hit.id);
    }
    this.markDirty();
  }

  isVisible(n) {
    return this.visibleTypes.has(n.type);
  }

  matchesSearch(n) {
    if (!this.searchTerm) return false;
    const hay = `${n.label} ${n.subtitle || ''} ${(n.meta?.tags || []).join(' ')} ${(n.meta?.files || []).join(' ')} ${n.meta?.body || ''}`.toLowerCase();
    return hay.includes(this.searchTerm);
  }

  setFrozen(val) {
    this.frozen = val;
    if (!val) this.energy = 0.6;
  }

  setAutoFollow(val) {
    this.autoFollow = Boolean(val);
    if (!this.autoFollow && this.autoFollowResetTimer) {
      clearTimeout(this.autoFollowResetTimer);
      this.autoFollowResetTimer = null;
    }
  }

  getActivePulse(nodeId, nowMs = performance.now()) {
    const p = this.nodePulses.get(nodeId);
    if (!p) return null;
    if (nowMs >= p.expiresAt) {
      this.nodePulses.delete(nodeId);
      return null;
    }
    return p;
  }

  focusNodeSet(nodeIds) {
    const targets = (nodeIds || [])
      .map((id) => this.nodeMap.get(id))
      .filter((n) => n && this.isVisible(n));
    if (!targets.length) return;
    if (targets.length === 1) {
      this.targetCamera = {
        x: -targets[0].x * 1.05,
        y: -targets[0].y * 1.05,
        zoom: Math.max(this.camera.zoom, 1.05),
      };
      return;
    }
    let minX = Infinity,
      maxX = -Infinity,
      minY = Infinity,
      maxY = -Infinity;
    for (const n of targets) {
      minX = Math.min(minX, n.x - n.radius - 70);
      maxX = Math.max(maxX, n.x + n.radius + 70);
      minY = Math.min(minY, n.y - n.radius - 60);
      maxY = Math.max(maxY, n.y + n.radius + 75);
    }
    const bw = Math.max(220, maxX - minX);
    const bh = Math.max(200, maxY - minY);
    const padX = this.tvDisplay ? 130 : 72;
    const padTop = this.tvDisplay ? 110 : 72;
    const padBottom = this.tvDisplay ? 185 : 72;
    const maxZoom = this.tvDisplay ? 0.96 : 1.35;
    const zoom = Math.max(
      0.45,
      Math.min(maxZoom, Math.min((this.width - padX * 2) / bw, (this.height - padTop - padBottom) / bh)),
    );
    const cx = (minX + maxX) / 2;
    const cy = (minY + maxY) / 2;
    const yOffset = this.tvDisplay ? (padTop - padBottom) / 2 : 0;
    const xOffset = this.tvDisplay ? ((this.leftInset || 0) - (this.rightInset || 0)) / 2 : 0;
    this.targetCamera = { x: -cx * zoom + xOffset, y: -cy * zoom + yOffset, zoom };
    this.markDirty();
  }

  triggerLiveEvent(event) {
    if (!event) return;
    this.markDirty();
    if (event.workspace_id && this.clusters.has(event.workspace_id)) {
      this.activity.set(event.workspace_id, this.now());
      if (this.cellMode) this.computeCells();
    }
    const now = performance.now();
    const isConflict = event.tool === 'check_diff' && Number(event.meta?.conflicts || 0) > 0;
    const color = isConflict
      ? TOOL_COLORS.check_diff_conflict
      : TOOL_COLORS[event.tool] || '#38bdf8';
    const rawIds = Array.isArray(event.node_ids) ? event.node_ids : [];
    const hitSet = new Set(rawIds);

    // Auto-bridge intermediate parent repo/brand/workspace hubs so packets always cascade cleanly
    for (const e of this.edges) {
      if (hitSet.has(e.target) && (e.source.startsWith('repo:') || e.source.startsWith('brand:') || e.source.startsWith('ws:'))) {
        hitSet.add(e.source);
      }
      if (hitSet.has(e.source) && (e.target.startsWith('repo:') || e.target.startsWith('brand:') || e.target.startsWith('ws:'))) {
        hitSet.add(e.target);
      }
    }

    for (const id of hitSet) {
      const isHub = id.startsWith('ws:');
      const isBridge = id.startsWith('repo:') || id.startsWith('brand:');
      const delay = isHub ? 0 : isBridge ? 140 : 260;
      this.nodePulses.set(id, {
        startedAt: now + delay,
        expiresAt: now + delay + (isHub ? 5200 : isBridge ? 6400 : 8600),
        color,
        tool: event.tool,
        isHub,
      });
    }

    // Spawn multi-hop cascaded light packets: ws -> repo/brand -> mem -> linked mem
    const hopRank = (id) => {
      if (id.startsWith('ws:')) return 0;
      if (id.startsWith('repo:') || id.startsWith('brand:')) return 1;
      if (id.startsWith('mem:') || id.startsWith('deck:')) return 2;
      return 3;
    };

    let hop0Count = 0;
    let hop1Count = 0;
    let hop2Count = 0;

    for (const e of this.edges) {
      if (!hitSet.has(e.source) || !hitSet.has(e.target)) continue;
      const rA = hopRank(e.source);
      const rB = hopRank(e.target);
      const reverse = rB < rA;
      const src = reverse ? e.targetNode : e.sourceNode;
      const dst = reverse ? e.sourceNode : e.targetNode;
      const curve = reverse ? -e.curve : e.curve;
      const minRank = Math.min(rA, rB);

      let delay = 0;
      if (minRank === 0) {
        delay = hop0Count++ * 35;
      } else if (minRank === 1) {
        delay = 220 + hop1Count++ * 40;
      } else {
        delay = 500 + hop2Count++ * 45;
      }

      this.livePackets.push({
        sourceNode: src,
        targetNode: dst,
        curve,
        startedAt: now + delay,
        durationMs: minRank === 0 ? 780 : 1050,
        color,
      });
    }

    // Keep packet queue bounded
    if (this.livePackets.length > 110) {
      this.livePackets.splice(0, this.livePackets.length - 110);
    }

    // Auto-follow active trail on TV mode
    if (this.autoFollow && this.cellMode && this.focusCell(event.workspace_id)) {
      if (this.autoFollowResetTimer) clearTimeout(this.autoFollowResetTimer);
      this.autoFollowResetTimer = setTimeout(() => {
        this.focusedWs = null;
        if (this.autoFollow) this.fitToScreen();
      }, 9000);
    } else if (this.autoFollow) {
      const focusIds = [...hitSet].filter((id) => !id.startsWith('ws:') && this.nodeMap.has(id));
      if (focusIds.length) {
        this.focusNodeSet(focusIds);
      } else if (hitSet.size) {
        this.focusNodeSet([...hitSet]);
      }
      if (this.autoFollowResetTimer) clearTimeout(this.autoFollowResetTimer);
      this.autoFollowResetTimer = setTimeout(() => {
        if (this.autoFollow) this.fitToScreen();
      }, 9000);
    }
  }

  zoomBy(factor) {
    this.targetCamera.zoom = Math.max(0.28, Math.min(2.8, this.targetCamera.zoom * factor));
    this.markDirty();
  }

  fitToScreen() {
    if (this.cellMode) {
      this.focusedWs = null;
      this.targetCamera = { x: 0, y: this.topInset / 2, zoom: 1 };
      this.markDirty();
      return;
    }
    const vis = this.nodes.filter((n) => this.isVisible(n));
    if (!vis.length) {
      this.targetCamera = { x: 0, y: 0, zoom: 1 };
      return;
    }
    let minX = Infinity,
      maxX = -Infinity,
      minY = Infinity,
      maxY = -Infinity;
    for (const n of vis) {
      minX = Math.min(minX, n.x - n.radius - 45);
      maxX = Math.max(maxX, n.x + n.radius + 45);
      minY = Math.min(minY, n.y - n.radius - 40);
      maxY = Math.max(maxY, n.y + n.radius + 55);
    }
    const bw = Math.max(160, maxX - minX);
    const bh = Math.max(160, maxY - minY);
    const leftIn = this.tvDisplay ? (this.leftInset || 0) : 0;
    // One project alone: its folder map stands to the right of it.
    const map = this.ui && this.clusters.size === 1 ? this.ui * 22 : 0;
    const rightIn = this.tvDisplay ? (this.rightInset || 0) + map : 0;
    const padX = this.ui ? this.ui : 48;
    const padTop = this.tvDisplay ? this.topInset + (this.ui ? this.cellHeader(this.height) : 24) : 48;
    const padBottom = this.ui ? this.ui * 2 : this.tvDisplay ? 72 : 48;
    const maxZoom = this.ui ? this.ui / 13 : this.tvDisplay ? 0.92 : 1.45;
    const availW = Math.max(200, this.width - leftIn - rightIn - padX * 2);
    const zoom = Math.max(
      0.32,
      Math.min(maxZoom, Math.min(availW / bw, (this.height - padTop - padBottom) / bh)),
    );
    const cx = (minX + maxX) / 2;
    const cy = (minY + maxY) / 2;
    const xOffset = this.tvDisplay ? (leftIn - rightIn) / 2 : 0;
    const yOffset = this.tvDisplay ? (padTop - padBottom) / 2 : 0;
    this.targetCamera = { x: -cx * zoom + xOffset, y: -cy * zoom + yOffset, zoom };
    this.markDirty();
  }

  resetView() {
    this.energy = 0.7;
    this.fitToScreen();
  }

  focusNode(id) {
    const node = this.nodeMap.get(id);
    if (!node) return;
    this.selectedId = id;
    const zoom = Math.max(this.targetCamera.zoom, 1.15);
    this.targetCamera = { x: -node.x * zoom, y: -node.y * zoom, zoom };
    this.markDirty();
    this.onSelect?.(node, this.getNeighbors(id));
  }

  getNeighbors(id) {
    const out = [];
    for (const e of this.edges) {
      if (e.source === id) {
        out.push({ node: e.targetNode, relation: e.label || e.type, edge: e });
      } else if (e.target === id) {
        out.push({ node: e.sourceNode, relation: e.label || e.type, edge: e });
      }
    }
    return out;
  }

  screenToWorld(sx, sy) {
    return {
      x: (sx - this.width / 2 - this.camera.x) / this.camera.zoom,
      y: (sy - this.height / 2 - this.camera.y) / this.camera.zoom,
    };
  }

  worldToScreen(wx, wy) {
    return {
      x: wx * this.camera.zoom + this.width / 2 + this.camera.x,
      y: wy * this.camera.zoom + this.height / 2 + this.camera.y,
    };
  }

  hitTest(sx, sy) {
    const { x, y } = this.screenToWorld(sx, sy);
    for (let i = this.nodes.length - 1; i >= 0; i--) {
      const n = this.nodes[i];
      if (!this.isVisible(n)) continue;
      const dx = x - n.x;
      const dy = y - n.y;
      const r = n.radius + 6;
      if (dx * dx + dy * dy <= r * r) return n;
    }
    return null;
  }

  bindEvents() {
    let downPos = null;
    this.canvas.addEventListener('pointerdown', (e) => {
      const rect = this.canvas.getBoundingClientRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;
      downPos = { x: sx, y: sy };
      const hit = this.hitTest(sx, sy);
      if (hit) {
        this.draggingNode = hit;
        this.energy = Math.max(this.energy, 0.35);
      } else {
        this.panning = true;
        this.panStart = { x: sx - this.camera.x, y: sy - this.camera.y };
      }
      this.canvas.setPointerCapture(e.pointerId);
    });

    this.canvas.addEventListener('pointermove', (e) => {
      const rect = this.canvas.getBoundingClientRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;
      this.pointerScreen = { x: sx, y: sy };

      if (this.draggingNode) {
        const w = this.screenToWorld(sx, sy);
        this.draggingNode.x = w.x;
        this.draggingNode.y = w.y;
        this.draggingNode.vx = 0;
        this.draggingNode.vy = 0;
        this.onHover?.(null, this.pointerScreen);
        return;
      }
      if (this.panning) {
        this.camera.x = sx - this.panStart.x;
        this.camera.y = sy - this.panStart.y;
        this.targetCamera.x = this.camera.x;
        this.targetCamera.y = this.camera.y;
        this.onHover?.(null, this.pointerScreen);
        return;
      }
      const hit = this.hitTest(sx, sy);
      const nextHover = hit ? hit.id : null;
      this.hoveredId = nextHover;
      this.canvas.style.cursor = hit ? 'pointer' : 'grab';
      this.onHover?.(hit, { x: sx, y: sy, width: this.width, height: this.height });
    });

    this.canvas.addEventListener('pointerleave', () => {
      this.hoveredId = null;
      this.onHover?.(null, this.pointerScreen);
    });

    this.canvas.addEventListener('pointerup', (e) => {
      const rect = this.canvas.getBoundingClientRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;
      const moved = downPos ? Math.hypot(sx - downPos.x, sy - downPos.y) : 99;
      if (moved < 5) {
        const hit = this.hitTest(sx, sy);
        this.selectedId = hit ? hit.id : null;
        this.onSelect?.(hit, hit ? this.getNeighbors(hit.id) : []);
      }
      this.draggingNode = null;
      this.panning = false;
    });

    this.canvas.addEventListener(
      'wheel',
      (e) => {
        e.preventDefault();
        const rect = this.canvas.getBoundingClientRect();
        const sx = e.clientX - rect.left;
        const sy = e.clientY - rect.top;
        const factor = e.deltaY < 0 ? 1.13 : 0.885;
        const nextZoom = Math.max(0.25, Math.min(3.2, this.camera.zoom * factor));
        const ratio = nextZoom / this.camera.zoom;
        this.camera.x = sx - this.width / 2 - (sx - this.width / 2 - this.camera.x) * ratio;
        this.camera.y = sy - this.height / 2 - (sy - this.height / 2 - this.camera.y) * ratio;
        this.camera.zoom = nextZoom;
        this.targetCamera = { ...this.camera };
      },
      { passive: false },
    );
  }

  stepPhysics() {
    // Smooth camera interpolation
    if (!this.panning) {
      this.camera.x += (this.targetCamera.x - this.camera.x) * 0.14;
      this.camera.y += (this.targetCamera.y - this.camera.y) * 0.14;
      this.camera.zoom += (this.targetCamera.zoom - this.camera.zoom) * 0.14;
      // The last bit is too small to see; landing exactly lets the TV keep its drawn picture.
      const { x, y, zoom } = this.targetCamera;
      if (this.tvDisplay && Math.abs(x - this.camera.x) < 0.2 && Math.abs(y - this.camera.y) < 0.2 && Math.abs(zoom - this.camera.zoom) < 0.0004) this.camera = { x, y, zoom };
    }

    if (this.frozen) return;

    if (this.cellMode) {
      let maxDelta = 0;
      for (const n of this.nodes) {
        if (n === this.draggingNode || !Number.isFinite(n.tx)) continue;
        const dx = n.tx - n.x;
        const dy = n.ty - n.y;
        n.x += dx * 0.12;
        n.y += dy * 0.12;
        maxDelta = Math.max(maxDelta, Math.abs(dx) + Math.abs(dy));
      }
      this._cellsSettled = maxDelta < 0.3;
      if (this._cellsSettled) {
        for (const n of this.nodes) {
          if (n === this.draggingNode || !Number.isFinite(n.tx)) continue;
          n.x = n.tx;
          n.y = n.ty;
        }
      }
      return;
    }

    if (this.layout === 'orbit') {
      let maxDelta = 0;
      for (const n of this.nodes) {
        if (n === this.draggingNode) continue;
        const dx = n.tx - n.x;
        const dy = n.ty - n.y;
        n.x += dx * 0.14;
        n.y += dy * 0.14;
        maxDelta = Math.max(maxDelta, Math.abs(dx) + Math.abs(dy));
      }
      this._orbitSettled = maxDelta < 0.25;
      if (this.pendingFit && maxDelta < 25) {
        this.pendingFit = false;
        this.fitToScreen();
      }
      return;
    }

    if (this.energy < 0.008) {
      if (this.pendingFit) {
        this.pendingFit = false;
        this.fitToScreen();
      }
      return;
    }

    const vis = this.nodes.filter((n) => this.isVisible(n));
    const repulsion = this.compactClusters ? 1900 : 3400;

    for (let i = 0; i < vis.length; i++) {
      const a = vis[i];
      for (let j = i + 1; j < vis.length; j++) {
        const b = vis[j];
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const dist2 = dx * dx + dy * dy + 24;
        const dist = Math.sqrt(dist2);
        const minSep = a.radius + b.radius + (this.compactClusters ? 13 : 26);
        let force = (repulsion / dist2) * this.energy;
        if (dist < minSep) {
          force += (minSep - dist) * 0.18;
        }
        const fx = (dx / dist) * force;
        const fy = (dy / dist) * force;
        a.vx -= fx;
        a.vy -= fy;
        b.vx += fx;
        b.vy += fy;
      }
    }

    const springs = this.edges.filter((e) => this.isVisible(e.sourceNode) && this.isVisible(e.targetNode));
    const degree = new Map();
    for (const e of springs) {
      degree.set(e.sourceNode, (degree.get(e.sourceNode) || 0) + 1);
      degree.set(e.targetNode, (degree.get(e.targetNode) || 0) + 1);
    }
    // Past about 100 springs at full strength a node overshoots further every step, until
    // every position is infinite and the graph goes blank. Busy hubs share the pull instead.
    const share = (n) => Math.min(1, MAX_FULL_SPRINGS / degree.get(n));

    for (const e of springs) {
      const a = e.sourceNode;
      const b = e.targetNode;
      const idealScale = this.compactClusters ? 0.74 : 1;
      const ideal =
        (e.type === 'contains'
          ? 120
          : e.type === 'in_repo'
            ? 105
            : e.type === 'tagged'
              ? 88
              : 100) * idealScale;
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const dist = Math.hypot(dx, dy) || 1;
      const pull = (dist - ideal) * 0.036 * this.energy;
      const fx = (dx / dist) * pull;
      const fy = (dy / dist) * pull;
      const sa = share(a);
      const sb = share(b);
      a.vx += fx * sa;
      a.vy += fy * sa;
      b.vx -= fx * sb;
      b.vy -= fy * sb;
    }

    // Per-workspace constellation gravity well
    for (const n of vis) {
      if (n === this.draggingNode) continue;
      const cl = this.clusters.get(n.workspaceId) || { cx: 0, cy: 0 };
      const g = n.type === 'workspace' ? 0.08 : this.compactClusters ? 0.05 : 0.022;
      n.vx += (cl.cx - n.x) * g * this.energy;
      n.vy += (cl.cy - n.y) * g * this.energy;
      n.vx *= 0.82;
      n.vy *= 0.82;
      n.x += n.vx;
      n.y += n.vy;

      // Keep compact TV clusters inside their own circle so neighboring halos
      // never merge into one blob. The project hub itself stays at the center.
      // Keep compact TV clusters inside their own circle so neighboring halos
      // never merge into one blob. The project hub itself stays at the center.
      if (this.compactClusters) {
        if (n.type === 'workspace') {
          n.x = cl.cx;
          n.y = cl.cy;
          n.vx = 0;
          n.vy = 0;
        } else {
          const dx = n.x - cl.cx;
          const dy = n.y - cl.cy;
          const dist = Math.hypot(dx, dy);
          const maxR = 84;
          if (dist > maxR) {
            const scale = maxR / dist;
            n.x = cl.cx + dx * scale;
            n.y = cl.cy + dy * scale;
            n.vx *= 0.35;
            n.vy *= 0.35;
          }
        }
      }
    }

    this.energy *= 0.988;
    if (this.pendingFit && this.energy < 0.45) {
      this.pendingFit = false;
      this.fitToScreen();
    }
  }

  drawBackdrop(ctx) {
    if (this.tvDisplay) return;
    // Subtle cartographic dot grid synced to camera
    const spacing = 36 * this.camera.zoom;
    if (spacing < 12) return;
    const alpha = Math.min(0.24, Math.max(0.05, (spacing - 12) / 120));
    ctx.fillStyle = `rgba(148, 179, 214, ${alpha.toFixed(3)})`;

    const ox = ((this.width / 2 + this.camera.x) % spacing + spacing) % spacing;
    const oy = ((this.height / 2 + this.camera.y) % spacing + spacing) % spacing;

    for (let x = ox; x < this.width; x += spacing) {
      for (let y = oy; y < this.height; y += spacing) {
        ctx.fillRect(x - 0.75, y - 0.75, 1.5, 1.5);
      }
    }
  }

  /** A model call started for a project (from the live stream). */
  llmStart(call) {
    if (!call?.workspace_id) return;
    let st = this.llm.get(call.workspace_id);
    if (!st) {
      st = { calls: new Map() };
      this.llm.set(call.workspace_id, st);
    }
    st.calls.set(call.id, { ...call, t0: Date.parse(call.started_at) || this.now() });
    // A real model run makes its project "working"; tiny embedder calls should not reshuffle the grid.
    if (call.kind !== 'embed' && this.clusters.has(call.workspace_id)) {
      this.activity.set(call.workspace_id, this.now());
      if (this.cellMode) this.computeCells();
    }
    this.markDirty();
  }

  /** The call finished: stop its ring. */
  llmEnd(call) {
    const st = this.llm.get(call?.workspace_id);
    if (!st) return;
    st.calls.delete(call.id);
    if (!st.calls.size) this.llm.delete(call.workspace_id);
    this.markDirty(false);
  }

  /** Replace everything with the calls the server says are running (on connect). */
  llmReset(calls = []) {
    this.llm.clear();
    for (const call of calls) this.llmStart(call);
  }

  /** Spinning ring on the project's hub while a model call runs. What it is doing is in the log. */
  drawLlmActivity(ctx, timeSec) {
    if (!this.llm.size) return;
    for (const [wsId, st] of this.llm) {
      const cl = this.clusters.get(wsId);
      if (!cl || !st.calls.size) continue;
      // Outside the cell grid the hub drifts with the layout; the ring belongs on it.
      const hub = this.cellMode ? null : this.nodeMap.get(`ws:${wsId}`);
      const cx = hub ? hub.x : cl.cx;
      const cy = hub ? hub.y : cl.cy;
      const a = timeSec * 3.2;
      const r = this.ui && this.cellMode ? 36 * Math.max(0.3, Math.min(1, cl.R / 95)) : 36; // follows the hub, which shrinks in small cells
      ctx.save();
      ctx.lineWidth = 3;
      ctx.lineCap = 'round';
      ctx.strokeStyle = 'rgba(56, 189, 248, 0.9)';
      ctx.beginPath();
      ctx.arc(cx, cy, r, a, a + Math.PI * 1.15);
      ctx.stroke();
      ctx.strokeStyle = 'rgba(56, 189, 248, 0.25)';
      ctx.beginPath();
      ctx.arc(cx, cy, r, a + Math.PI * 1.15, a + Math.PI * 2);
      ctx.stroke();
      ctx.restore();
    }
  }

  drawCells(ctx) {
    const now = this.now();
    const line = 1 / this.camera.zoom;
    for (const cl of this.clusters.values()) {
      if (!cl.cell) continue;
      const { x, y, w, h } = cl.cell;
      const last = this.activity.get(cl.id) || 0;
      const hot = cl.id === this.hotWs;
      // Hairline cell divider; the working project gets a faint tint and a soft glow.
      ctx.strokeStyle = 'rgba(148, 179, 214, 0.07)';
      ctx.lineWidth = line;
      ctx.strokeRect(x, y, w, h);
      if (hot || now - last < HOT_MS) {
        ctx.fillStyle = `rgba(${cl.tint}, 0.035)`;
        ctx.fillRect(x, y, w, h);
        ctx.beginPath();
        ctx.arc(cl.cx, cl.cy, cl.R * 1.25, 0, Math.PI * 2);
        ctx.fillStyle = `rgba(${cl.tint}, 0.06)`;
        ctx.fill();
      }
    }
  }

  /** Cell headers and idle dimming, drawn on top of the nodes. */
  drawCellChrome(ctx, timeSec) {
    const now = this.now();
    const counts = this.cellCounts;
    for (const cl of this.clusters.values()) {
      if (!cl.cell) continue;
      const { x, y, w, h } = cl.cell;
      if (this.ui) {
        // Same size on screen at any zoom, and never dimmed: a quiet project must still be readable.
        ctx.save();
        ctx.translate(x, y);
        ctx.scale(1 / this.camera.zoom, 1 / this.camera.zoom);
        // While zoomed in, a neighbour can reach under the log column: shorten its name there, not cut it.
        const seen = this.width - (this.rightInset || 0) - this.worldToScreen(x, y).x;
        const room = Math.min(w * this.camera.zoom, seen) - this.ui * 1.8;
        if (room > this.ui * 5) this.drawProjectHeader(ctx, cl, this.ui * 0.9, this.ui * 1.9, room, h * this.camera.zoom);
        ctx.restore();
        continue;
      }
      const last = this.activity.get(cl.id) || 0;
      const working = now - last < HOT_MS;
      const idle = now - last > ACTIVE_MS;
      if (idle) {
        ctx.fillStyle = this.tvDisplay ? 'rgba(4, 8, 16, 0.34)' : 'rgba(4, 8, 16, 0.45)';
        ctx.fillRect(x, y, w, h);
      }
      const c = counts.get(cl.id) || { mem: 0, repos: 0 };
      const pad = 20;
      ctx.textAlign = 'left';
      ctx.textBaseline = 'alphabetic';
      ctx.fillStyle = idle ? 'rgba(241, 245, 249, 0.68)' : 'rgba(241, 245, 249, 0.98)';
      const titleSize = this.tvDisplay ? (cl.id === this.hotWs ? 18.5 : 16.5) : cl.id === this.hotWs ? 17 : 15;
      ctx.font = `600 ${titleSize}px system-ui, sans-serif`;
      const name = String(cl.label || '');
      ctx.fillText(name, x + pad, y + 30);
      if (working) {
        const nameW = ctx.measureText(name).width;
        const pulse = 0.5 + 0.5 * Math.sin(timeSec * 4);
        ctx.beginPath();
        ctx.arc(x + pad + nameW + 10, y + 25, 3.4, 0, Math.PI * 2);
        ctx.fillStyle = `rgba(56, 189, 248, ${0.55 + pulse * 0.45})`;
        ctx.fill();
      }
      ctx.font = `500 ${this.tvDisplay ? 12 : 11}px system-ui, sans-serif`;
      if ('letterSpacing' in ctx) ctx.letterSpacing = '0.06em';
      ctx.fillStyle = this.tvDisplay ? 'rgba(186, 204, 224, 0.86)' : 'rgba(148, 163, 184, 0.75)';
      const meta = `${c.mem} memories · ${c.repos} repo${c.repos === 1 ? '' : 's'} · ${relativeTime(last, this.now())}`.toUpperCase();
      ctx.fillText(meta, x + pad, y + 50, w - pad * 2);
      if ('letterSpacing' in ctx) ctx.letterSpacing = '0px';
    }
  }

  /** A project's name and what it is doing, in words and colour, with a mark whose shape differs too. */
  drawProjectHeader(ctx, cl, x, y, maxW, h) {
    const u = this.ui;
    const fit = (text) => {
      if (ctx.measureText(text).width <= maxW) return text;
      let cut = text.length;
      while (cut > 1 && ctx.measureText(`${text.slice(0, cut)}…`).width > maxW) cut -= 1;
      return `${text.slice(0, cut).trimEnd()}…`;
    };
    ctx.textAlign = 'left';
    ctx.textBaseline = 'alphabetic';
    const name = String(cl.label || '');
    let size = u * 1.8;
    ctx.font = `700 ${size}px system-ui, sans-serif`;
    size = Math.max(u * 1.3, Math.min(size, (size * maxW) / Math.max(1, ctx.measureText(name).width)));
    ctx.font = `700 ${size}px system-ui, sans-serif`;
    ctx.fillStyle = '#f8fafc';
    ctx.fillText(fit(name), x, y);

    const st = this.projectStates.get(cl.id);
    if (!st) return;
    const line = y + u * 1.55;
    const mid = line - u * 0.36;
    const r = u * 0.36;
    ctx.fillStyle = ctx.strokeStyle = STATE_COLORS[st.state] || STATE_COLORS.unknown;
    ctx.lineWidth = u * 0.14;
    ctx.beginPath();
    if (st.state === 'attention') {
      ctx.moveTo(x + r, mid - r);
      ctx.lineTo(x + r * 2, mid + r);
      ctx.lineTo(x, mid + r);
      ctx.fill();
    } else {
      ctx.arc(x + r, mid, r * 0.9, 0, Math.PI * 2);
      if (st.state === 'working') ctx.fill();
      else ctx.stroke();
    }
    const last = this.activity.get(cl.id) || 0;
    let more = st.reason || (st.state === 'working' ? '' : relativeTime(last, this.now()));
    const tall = this.cellHeader(h) > u * 5;
    if (st.reason && !tall) {
      // One line only: the triangle already says that something is wrong, so the words say what.
      maxW -= r * 3;
      ctx.font = `600 ${u}px system-ui, sans-serif`;
      ctx.fillText(fit(st.reason), x + r * 3, line);
      return;
    }
    ctx.font = `700 ${u * 1.1}px system-ui, sans-serif`;
    ctx.fillText(st.label, x + r * 3, line);
    if (!more) return;
    if (st.reason) {
      ctx.font = `500 ${u}px system-ui, sans-serif`;
      ctx.fillStyle = '#e2e8f0';
      ctx.fillText(fit(st.reason), x, line + u * 1.4);
      return;
    }
    const used = r * 3 + ctx.measureText(st.label).width;
    ctx.font = `500 ${u}px system-ui, sans-serif`;
    ctx.fillStyle = '#c3d0df';
    maxW -= used + u * 0.4;
    if (ctx.measureText(`· ${more}`).width > maxW) more = more.replace(/^active /, '');
    if (maxW > u * 5) ctx.fillText(fit(`· ${more}`), x + used + u * 0.4, line);
  }

  drawClusterHalos(ctx) {
    if (this.cellMode) return this.drawCells(ctx);
    const byWs = new Map();
    for (const n of this.nodes) {
      if (!this.isVisible(n)) continue;
      if (!byWs.has(n.workspaceId)) byWs.set(n.workspaceId, []);
      byWs.get(n.workspaceId).push(n);
    }

    for (const [wsId, list] of byWs.entries()) {
      const cl = this.clusters.get(wsId);
      if (!cl || list.length < 2) continue;

      let cx = 0,
        cy = 0;
      const wsNode = list.find((n) => n.type === 'workspace');
      if (wsNode) {
        cx = wsNode.x;
        cy = wsNode.y;
      } else {
        for (const n of list) {
          cx += n.x;
          cy += n.y;
        }
        cx /= list.length;
        cy /= list.length;
      }

      let maxR = this.compactClusters ? 100 : 110;
      for (const n of list) {
        maxR = Math.max(maxR, Math.hypot(n.x - cx, n.y - cy) + n.radius + 42);
      }
      maxR = Math.min(maxR, this.compactClusters ? 145 : 380);

      // Nebula glow (flat translucent fill on TV to avoid per-frame radial gradient rasterization)
      ctx.beginPath();
      ctx.arc(cx, cy, maxR, 0, Math.PI * 2);
      if (this.tvDisplay) {
        ctx.fillStyle = `rgba(${cl.tint}, 0.055)`;
      } else {
        const grad = ctx.createRadialGradient(cx, cy, 12, cx, cy, maxR);
        grad.addColorStop(0, `rgba(${cl.tint}, 0.12)`);
        grad.addColorStop(0.65, `rgba(${cl.tint}, 0.04)`);
        grad.addColorStop(1, `rgba(${cl.tint}, 0)`);
        ctx.fillStyle = grad;
      }
      ctx.fill();

      // Subtle cartographic contour ring
      ctx.beginPath();
      ctx.arc(cx, cy, maxR * 0.88, 0, Math.PI * 2);
      ctx.strokeStyle = `rgba(${cl.tint}, 0.13)`;
      ctx.lineWidth = 1;
      ctx.setLineDash([4, 6]);
      ctx.stroke();

      // Orbit guide rings in Orbit layout
      if (this.layout === 'orbit' && cl.orbitRadii) {
        ctx.setLineDash([2, 6]);
        ctx.strokeStyle = `rgba(${cl.tint}, 0.14)`;
        for (const r of cl.orbitRadii) {
          ctx.beginPath();
          ctx.arc(cx, cy, r, 0, Math.PI * 2);
          ctx.stroke();
        }
      }
      ctx.setLineDash([]);
    }
  }

  /** Both nodes of the edge pulse now, so it is lit. */
  edgePulse(e, nowMs) {
    if (!this.nodePulses.has(e.source) || !this.nodePulses.has(e.target)) return null;
    const pA = this.getActivePulse(e.source, nowMs);
    const pB = this.getActivePulse(e.target, nowMs);
    return pA && pB && nowMs >= Math.min(pA.startedAt, pB.startedAt) ? { pA, pB } : null;
  }

  /**
   * The plain links: the bottom of the picture, and by far its most expensive part.
   * On the TV a lit link is drawn over its plain version, so this part does not depend on pulses.
   * `solid`: while things move, dashes and wide lines cost too much. A full line just under one screen
   * pixel wide is several times cheaper, and with its strength adjusted it looks about the same.
   */
  drawPlainEdges(ctx, activeId, solid = false) {
    const nowMs = performance.now();
    const staticGroups = new Map();
    const pixel = this.camera.zoom * this.pixelRatio();

    for (const e of this.edges) {
      const a = e.sourceNode;
      const b = e.targetNode;
      if (!this.isVisible(a) || !this.isVisible(b)) continue;

      const highlighted = Boolean(activeId && (e.source === activeId || e.target === activeId));
      if (highlighted || DIRECTIONAL_EDGES.has(e.type) || (!this.tvDisplay && this.edgePulse(e, nowMs))) continue;
      const dimmed = Boolean(activeId);
      const key = `${dimmed ? 1 : 0}|${e.type}|${e.explicit ? 1 : 0}`;
      let grp = staticGroups.get(key);
      if (!grp) {
        grp = {
          alpha: dimmed ? 0.14 : 1,
          strokeStyle: EDGE_COLORS[e.type] || 'rgba(148, 179, 214, 0.22)',
          lineWidth: e.explicit ? 1.5 : 1,
          dashed: e.type === 'shared_file' || e.type === 'tagged',
          items: [],
        };
        staticGroups.set(key, grp);
      }
      grp.items.push(e);
    }

    for (const grp of staticGroups.values()) {
      const wide = grp.lineWidth * pixel; // on the screen
      ctx.globalAlpha = solid ? grp.alpha * Math.min(1, wide * (grp.dashed ? 0.5 : 1)) : grp.alpha;
      ctx.strokeStyle = grp.strokeStyle;
      ctx.lineWidth = solid ? 0.98 / pixel : grp.lineWidth;
      ctx.setLineDash(grp.dashed && !solid ? [4, 4] : []);
      ctx.beginPath();
      for (const e of grp.items) {
        const a = e.sourceNode;
        const b = e.targetNode;
        const mx = (a.x + b.x) / 2 - (b.y - a.y) * e.curve;
        const my = (a.y + b.y) / 2 + (b.x - a.x) * e.curve;
        ctx.moveTo(a.x, a.y);
        ctx.quadraticCurveTo(mx, my, b.x, b.y);
      }
      ctx.stroke();
    }
    ctx.globalAlpha = 1;
    ctx.setLineDash([]);
  }

  /** Lit, highlighted and directional links, and the packets travelling along them. */
  drawLiveEdges(ctx, activeId, timeSec) {
    const nowEdgeMs = performance.now();
    for (const e of this.edges) {
      const a = e.sourceNode;
      const b = e.targetNode;
      const highlighted = Boolean(activeId && (e.source === activeId || e.target === activeId));
      const pulse = this.edgePulse(e, nowEdgeMs);
      const liveEdge = Boolean(pulse);
      if (!liveEdge && !highlighted && !DIRECTIONAL_EDGES.has(e.type)) continue;
      if (!this.isVisible(a) || !this.isVisible(b)) continue;
      const { pA, pB } = pulse || {};
      const dimmed = Boolean(activeId && !highlighted && !liveEdge);
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const dist = Math.hypot(dx, dy) || 1;
      const mx = (a.x + b.x) / 2 - dy * e.curve;
      const my = (a.y + b.y) / 2 + dx * e.curve;

      ctx.save();
      ctx.globalAlpha = dimmed ? 0.14 : 1;
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.quadraticCurveTo(mx, my, b.x, b.y);
      ctx.strokeStyle = liveEdge
        ? pB.color || pA.color
        : highlighted
          ? e.explicit
            ? '#fde047'
            : 'rgba(226, 239, 255, 0.85)'
          : EDGE_COLORS[e.type] || 'rgba(148, 179, 214, 0.22)';
      ctx.lineWidth = liveEdge ? 2.5 : highlighted ? 2 : e.explicit ? 1.5 : 1;
      if (liveEdge) {
        if (this.tvDisplay) {
          ctx.strokeStyle = pB.color || pA.color;
          ctx.lineWidth = 6;
          ctx.globalAlpha = 0.22;
          ctx.stroke();
          ctx.globalAlpha = dimmed ? 0.14 : 1;
          ctx.lineWidth = 2.4;
        } else {
          ctx.shadowColor = pB.color || pA.color;
          ctx.shadowBlur = 10;
        }
      }
      if (e.type === 'shared_file' || e.type === 'tagged') {
        ctx.setLineDash([4, 4]);
      }
      ctx.stroke();
      ctx.shadowBlur = 0;
      ctx.setLineDash([]);

      // Directional arrowhead for explicit causal/superseding links
      if (DIRECTIONAL_EDGES.has(e.type) || (highlighted && e.explicit)) {
        const t = Math.max(0.55, 1 - (b.radius + 7) / dist);
        const ax = (1 - t) * (1 - t) * a.x + 2 * (1 - t) * t * mx + t * t * b.x;
        const ay = (1 - t) * (1 - t) * a.y + 2 * (1 - t) * t * my + t * t * b.y;
        const tx = 2 * (1 - t) * (mx - a.x) + 2 * t * (b.x - mx);
        const ty = 2 * (1 - t) * (my - a.y) + 2 * t * (b.y - my);
        const ang = Math.atan2(ty, tx);
        const head = 7;
        ctx.beginPath();
        ctx.moveTo(ax, ay);
        ctx.lineTo(ax - head * Math.cos(ang - 0.45), ay - head * Math.sin(ang - 0.45));
        ctx.lineTo(ax - head * Math.cos(ang + 0.45), ay - head * Math.sin(ang + 0.45));
        ctx.closePath();
        ctx.fillStyle = highlighted ? '#fde047' : EDGE_COLORS[e.type] || '#cbd5e1';
        ctx.fill();
      }

      // Animated traveling light pulse along highlighted edges
      if (highlighted) {
        const phase = (timeSec * 0.65 + hashUnit(e.source + e.target)) % 1;
        const px = (1 - phase) * (1 - phase) * a.x + 2 * (1 - phase) * phase * mx + phase * phase * b.x;
        const py = (1 - phase) * (1 - phase) * a.y + 2 * (1 - phase) * phase * my + phase * phase * b.y;
        ctx.beginPath();
        ctx.arc(px, py, 2.8, 0, Math.PI * 2);
        ctx.fillStyle = '#ffffff';
        ctx.shadowColor = '#38bdf8';
        ctx.shadowBlur = 8;
        ctx.fill();
        ctx.shadowBlur = 0;
      }

      ctx.restore();
    }

    // Live event packets travelling along activated edges
    const nowMs = performance.now();
    this.livePackets = this.livePackets.filter((p) => nowMs <= p.startedAt + p.durationMs);
    for (const p of this.livePackets) {
      if (nowMs < p.startedAt) continue;
      const t = Math.min(1, (nowMs - p.startedAt) / p.durationMs);
      const a = p.sourceNode;
      const b = p.targetNode;
      if (!a || !b || !this.isVisible(a) || !this.isVisible(b)) continue;
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const mx = (a.x + b.x) / 2 - dy * p.curve;
      const my = (a.y + b.y) / 2 + dx * p.curve;

      const px = (1 - t) * (1 - t) * a.x + 2 * (1 - t) * t * mx + t * t * b.x;
      const py = (1 - t) * (1 - t) * a.y + 2 * (1 - t) * t * my + t * t * b.y;
      const tTail = Math.max(0, t - 0.08);
      const tx = (1 - tTail) * (1 - tTail) * a.x + 2 * (1 - tTail) * tTail * mx + tTail * tTail * b.x;
      const ty = (1 - tTail) * (1 - tTail) * a.y + 2 * (1 - tTail) * tTail * my + tTail * tTail * b.y;

      ctx.save();
      ctx.beginPath();
      ctx.moveTo(tx, ty);
      ctx.lineTo(px, py);
      ctx.strokeStyle = p.color;
      ctx.lineCap = 'round';
      if (this.tvDisplay) {
        ctx.globalAlpha = 0.30;
        ctx.lineWidth = 8;
        ctx.stroke();
        ctx.globalAlpha = 1;
        ctx.lineWidth = 3.2;
        ctx.stroke();
      } else {
        ctx.lineWidth = 3.2;
        ctx.shadowColor = p.color;
        ctx.shadowBlur = 12;
        ctx.stroke();
      }

      ctx.beginPath();
      ctx.arc(px, py, 4.2, 0, Math.PI * 2);
      ctx.fillStyle = '#ffffff';
      ctx.fill();
      ctx.restore();
    }
  }

  drawNodeShape(ctx, n, color, isSelected, isHovered, isMatch, timeSec) {
    const r = n.radius;
    const pulseInfo = this.getActivePulse(n.id);

    // Live sonar ripple rings when an agent touches this memory
    if (pulseInfo && performance.now() >= pulseInfo.startedAt) {
      const nowMs = performance.now();
      const elapsed = (nowMs - pulseInfo.startedAt) / 1000;
      const life = Math.max(0, 1 - (nowMs - pulseInfo.startedAt) / (pulseInfo.expiresAt - pulseInfo.startedAt));
      const pColor = pulseInfo.color;

      const haloR = r + 18 + Math.sin(elapsed * 5) * 4;
      ctx.beginPath();
      ctx.arc(n.x, n.y, haloR, 0, Math.PI * 2);
      if (this.tvDisplay) {
        ctx.fillStyle = `${pColor}38`;
      } else {
        const g = ctx.createRadialGradient(n.x, n.y, r * 0.4, n.x, n.y, haloR);
        g.addColorStop(0, `${pColor}aa`);
        g.addColorStop(1, `${pColor}00`);
        ctx.fillStyle = g;
      }
      ctx.fill();

      for (let wave = 0; wave < 2; wave++) {
        const phase = (elapsed * 0.75 + wave * 0.5) % 1;
        const ringR = r + 4 + phase * (pulseInfo.isHub ? 38 : 30);
        const alpha = Math.max(0, (1 - phase) * life * 0.85);
        ctx.save();
        ctx.globalAlpha = alpha;
        ctx.beginPath();
        ctx.arc(n.x, n.y, ringR, 0, Math.PI * 2);
        ctx.strokeStyle = pColor;
        ctx.lineWidth = 2.4 - phase * 1.2;
        ctx.stroke();
        ctx.restore();
      }
    }

    // Soft bloom glow for hubs, selected, hovered, or matched nodes
    if (isSelected || isHovered || isMatch || n.type === 'workspace' || (n.type === 'rule' && !this.ui)) {
      const pulse = !this.tvDisplay && n.type === 'rule' ? 2 + Math.sin(timeSec * 3) * 1.4 : 0;
      const glowR = r + (isSelected ? 14 : isHovered ? 11 : 8) + pulse;
      const glowColor = isMatch ? '#fde047' : color;
      ctx.beginPath();
      ctx.arc(n.x, n.y, glowR, 0, Math.PI * 2);
      if (this.tvDisplay) {
        ctx.fillStyle = `${glowColor}2c`;
      } else {
        const g = ctx.createRadialGradient(n.x, n.y, r * 0.4, n.x, n.y, glowR);
        g.addColorStop(0, `${glowColor}66`);
        g.addColorStop(1, `${glowColor}00`);
        ctx.fillStyle = g;
      }
      ctx.fill();
    }

    // Selection / match outer ring
    if (isSelected || isMatch) {
      ctx.beginPath();
      ctx.arc(n.x, n.y, r + 5.5, 0, Math.PI * 2);
      ctx.strokeStyle = isSelected ? '#ffffff' : '#fde047';
      ctx.lineWidth = isSelected ? 2.2 : 1.8;
      ctx.stroke();
    }

    if (n.type === 'workspace') {
      // Double orbital ring + coral orb + center compass dot
      ctx.beginPath();
      ctx.arc(n.x, n.y, r + 4, 0, Math.PI * 2);
      ctx.strokeStyle = `${color}88`;
      ctx.lineWidth = 1.4;
      ctx.stroke();

      ctx.beginPath();
      ctx.arc(n.x, n.y, r, 0, Math.PI * 2);
      if (this.tvDisplay) {
        ctx.fillStyle = color;
        ctx.fill();
        ctx.beginPath();
        ctx.arc(n.x - r * 0.28, n.y - r * 0.28, r * 0.42, 0, Math.PI * 2);
        ctx.fillStyle = 'rgba(255, 255, 255, 0.22)';
        ctx.fill();
        ctx.beginPath();
        ctx.arc(n.x, n.y, r, 0, Math.PI * 2);
      } else {
        const grad = ctx.createRadialGradient(n.x - r * 0.3, n.y - r * 0.3, 2, n.x, n.y, r);
        grad.addColorStop(0, '#ff7b74');
        grad.addColorStop(1, color);
        ctx.fillStyle = grad;
        ctx.fill();
      }
      ctx.strokeStyle = '#07111b';
      ctx.lineWidth = 2;
      ctx.stroke();

      ctx.beginPath();
      ctx.arc(n.x, n.y, 4.2, 0, Math.PI * 2);
      ctx.fillStyle = '#fff5f4';
      ctx.fill();
    } else if (n.type === 'brand') {
      // Actual project brand color wheel ring around dark center
      const palette = (n.meta?.colors || []).map((c) => c.hex).filter(Boolean);
      const segs = palette.length ? palette : [color, '#38bdf8', '#f59e0b'];
      ctx.beginPath();
      ctx.arc(n.x, n.y, r, 0, Math.PI * 2);
      ctx.fillStyle = '#0e1c2b';
      ctx.fill();

      const step = (Math.PI * 2) / segs.length;
      segs.forEach((hex, i) => {
        ctx.beginPath();
        ctx.arc(n.x, n.y, r - 1.5, i * step - Math.PI / 2, (i + 1) * step - Math.PI / 2);
        ctx.strokeStyle = hex;
        ctx.lineWidth = 4.2;
        ctx.stroke();
      });

      ctx.beginPath();
      ctx.arc(n.x, n.y, 3.2, 0, Math.PI * 2);
      ctx.fillStyle = '#eef4fa';
      ctx.fill();
    } else if (n.type === 'deck') {
      // Mini 16:9 slide card
      const w = r * 2.15;
      const h = r * 1.38;
      roundRectPath(ctx, n.x - w / 2, n.y - h / 2, w, h, 4);
      ctx.fillStyle = '#18132d';
      ctx.fill();
      ctx.strokeStyle = color;
      ctx.lineWidth = 1.8;
      ctx.stroke();
      // Accent bar + mini lines
      ctx.fillStyle = color;
      ctx.fillRect(n.x - w / 2 + 4, n.y - h / 2 + 4, w * 0.42, 2.6);
      ctx.fillStyle = 'rgba(238, 244, 250, 0.55)';
      ctx.fillRect(n.x - w / 2 + 4, n.y, w * 0.65, 2);
      ctx.fillRect(n.x - w / 2 + 4, n.y + 4.5, w * 0.48, 2);
    } else if (n.type === 'rule') {
      // Diamond shield, amber with a "!" mark except on the TV page
      polygonPath(ctx, n.x, n.y, r + 1.5, 4, -Math.PI / 2);
      ctx.fillStyle = color;
      ctx.fill();
      ctx.strokeStyle = '#07111b';
      ctx.lineWidth = 1.8;
      ctx.stroke();
      if (!this.ui) {
        ctx.fillStyle = '#07111b';
        ctx.font = '800 12px system-ui, sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText('!', n.x, n.y + 0.5);
      }
    } else if (n.type === 'skill') {
      // Emerald hexagon
      polygonPath(ctx, n.x, n.y, r + 0.8, 6, 0);
      ctx.fillStyle = color;
      ctx.fill();
      ctx.strokeStyle = '#07111b';
      ctx.lineWidth = 1.8;
      ctx.stroke();
      // Small play triangle
      ctx.beginPath();
      ctx.moveTo(n.x - 2.5, n.y - 3.8);
      ctx.lineTo(n.x + 4.2, n.y);
      ctx.lineTo(n.x - 2.5, n.y + 3.8);
      ctx.closePath();
      ctx.fillStyle = '#052e22';
      ctx.fill();
    } else if (n.type === 'repo') {
      // Cyan rounded badge
      roundRectPath(ctx, n.x - r, n.y - r * 0.84, r * 2, r * 1.68, 5);
      ctx.fillStyle = '#0a2533';
      ctx.fill();
      ctx.strokeStyle = color;
      ctx.lineWidth = 1.8;
      ctx.stroke();
      // The GitHub mark (Octicons mark-github, 16 x 16) for a connected repo; a brain for one that lives only in memories.
      const size = r * 1.25;
      ctx.save();
      ctx.translate(n.x - size / 2, n.y - size / 2);
      if (n.meta?.github) {
        ctx.scale(size / 16, size / 16);
        ctx.fillStyle = color;
        ctx.fill(GITHUB_MARK);
      } else {
        ctx.scale(size / 24, size / 24);
        ctx.strokeStyle = color;
        ctx.lineWidth = 2;
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        ctx.stroke(BRAIN_MARK);
      }
      ctx.restore();
    } else {
      // Luminous learning / tag orb with subtle highlight
      ctx.beginPath();
      ctx.arc(n.x, n.y, r, 0, Math.PI * 2);
      if (this.tvDisplay) {
        ctx.fillStyle = color;
      } else {
        const grad = ctx.createRadialGradient(n.x - r * 0.35, n.y - r * 0.35, 1, n.x, n.y, r);
        grad.addColorStop(0, n.type === 'tag' ? '#94a3b8' : '#a5b4fc');
        grad.addColorStop(1, color);
        ctx.fillStyle = grad;
      }
      ctx.fill();
      ctx.strokeStyle = '#07111b';
      ctx.lineWidth = 1.5;
      ctx.stroke();
    }
  }

  drawLabels(ctx, activeId, neighborSet) {
    const nowMs = performance.now();
    // Priority-ordered collision-avoiding screen-space pill labels
    const priority = (n) => {
      if (n.id === this.selectedId || n.id === this.hoveredId) return 100;
      if (this.getActivePulse(n.id, nowMs)) return 97;
      if (this.searchTerm && this.matchesSearch(n)) return 95;
      if (n.type === 'workspace') return 90;
      if (activeId && neighborSet.has(n.id)) return 80;
      if (n.type === 'repo' || n.type === 'brand' || n.type === 'deck') return 65;
      if (n.type === 'rule' || n.type === 'skill') return 55;
      if (n.type === 'learning') return 35 + Math.min(n.degree || 0, 10);
      return 15;
    };

    const cellMode = this.cellMode;
    const candidates = this.nodes
      .filter((n) => this.isVisible(n))
      // Cells carry the project name; only repos (and what you point at) get a chip, so nothing overlaps.
      .filter((n) => !cellMode || n.type === 'repo' || n.id === this.selectedId || n.id === this.hoveredId)
      .sort((a, b) => priority(b) - priority(a));

    const placed = [];
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';

    for (const n of candidates) {
      const p = priority(n);
      const livePulse = this.getActivePulse(n.id, nowMs);
      const isFocused = n.id === this.selectedId || n.id === this.hoveredId;
      const isMatch = Boolean((this.searchTerm && this.matchesSearch(n)) || livePulse);
      const dimmed =
        (activeId && !neighborSet.has(n.id)) || (this.searchTerm && !isMatch && !isFocused);

      // Hide minor labels when zoomed far out unless focused/matched
      if (!isFocused && !isMatch && p < 60 && this.camera.zoom < 0.62) continue;
      if (!isFocused && !isMatch && p < 25 && this.camera.zoom < 0.85) continue;
      if (dimmed && !isFocused) continue;

      const pos = this.worldToScreen(n.x, n.y);
      const maxChars = isFocused ? 46 : n.type === 'workspace' ? 30 : 26;
      const label = n.label.length > maxChars ? `${n.label.slice(0, maxChars - 1)}…` : n.label;
      // In a small cell the chip would cover the ring; the cell's name already says it.
      if (cellMode && this.ui && !isFocused && !livePulse && (this.clusters.get(n.workspaceId)?.R || 0) * this.camera.zoom < this.ui * 6) continue;
      const fontSize = this.ui
        ? this.ui
        : this.tvDisplay
        ? n.type === 'workspace'
          ? 15
          : livePulse
            ? 14.5
            : 13.5
        : n.type === 'workspace'
          ? 12
          : 11;
      const fontStr = `${n.type === 'workspace' || isFocused ? '650' : '500'} ${fontSize}px system-ui, sans-serif`;
      ctx.font = fontStr;

      const cacheKey = `${fontStr}|${label}`;
      let textW = this._textWidthCache.get(cacheKey);
      if (textW === undefined) {
        textW = ctx.measureText(label).width;
        if (this._textWidthCache.size > 600) this._textWidthCache.clear();
        this._textWidthCache.set(cacheKey, textW);
      }
      const padX = 7;
      const boxW = textW + padX * 2;
      const boxH = fontSize + 8;
      const bx = pos.x - boxW / 2;
      const by = pos.y + n.radius * this.camera.zoom + 6;

      // Skip if colliding with an already placed higher-priority label (unless focused)
      if (!isFocused) {
        const overlaps = placed.some(
          (r) => bx < r.x + r.w + 4 && bx + boxW + 4 > r.x && by < r.y + r.h + 2 && by + boxH + 2 > r.y,
        );
        if (overlaps) continue;
      }
      placed.push({ x: bx, y: by, w: boxW, h: boxH });

      roundRectPath(ctx, bx, by, boxW, boxH, 6);
      ctx.fillStyle = isFocused
        ? 'rgba(15, 30, 48, 0.96)'
        : this.tvDisplay
          ? 'rgba(7, 17, 27, 0.9)'
          : 'rgba(7, 17, 27, 0.82)';
      ctx.fill();
      ctx.strokeStyle = isFocused
        ? this.nodeColor(n) || '#e5534b'
        : livePulse
          ? livePulse.color
          : isMatch
            ? 'rgba(253, 224, 71, 0.7)'
            : 'rgba(148, 179, 214, 0.28)';
      ctx.lineWidth = isFocused ? 1.3 : 1;
      ctx.stroke();

      ctx.fillStyle = isFocused || isMatch || n.type === 'workspace' ? '#f8fbff' : this.tvDisplay ? '#e2e8f0' : '#d2e2f2';
      ctx.fillText(label, pos.x, by + boxH / 2 + 0.5);
    }
  }

  drawStaticScene(ctx, activeId, neighborSet, timeSec, solid = false) {
    this.drawBottom(ctx, activeId, solid);
    this.drawTop(ctx, activeId, neighborSet, timeSec);
  }

  /** What lies under everything else and does not change while only pulses and packets move. */
  drawBottom(ctx, activeId, solid = false) {
    this.drawBackdrop(ctx);
    ctx.save();
    ctx.translate(this.width / 2 + this.camera.x, this.height / 2 + this.camera.y);
    ctx.scale(this.camera.zoom, this.camera.zoom);
    this.drawClusterHalos(ctx);
    this.drawPlainEdges(ctx, activeId, solid);
    ctx.restore();
  }

  drawTop(ctx, activeId, neighborSet, timeSec) {
    ctx.save();
    ctx.translate(this.width / 2 + this.camera.x, this.height / 2 + this.camera.y);
    ctx.scale(this.camera.zoom, this.camera.zoom);
    this.drawLiveEdges(ctx, activeId, timeSec);

    for (const n of this.nodes) {
      if (!this.isVisible(n)) continue;
      const color = this.nodeColor(n) || '#6366f1';
      const isSelected = n.id === this.selectedId;
      const isHovered = n.id === this.hoveredId;
      const isMatch = Boolean(this.searchTerm && this.matchesSearch(n));
      const dimmed =
        (activeId && !neighborSet.has(n.id)) || (this.searchTerm && !isMatch && !isSelected);

      ctx.save();
      ctx.globalAlpha = dimmed ? 0.20 : 1;
      this.drawNodeShape(ctx, n, color, isSelected, isHovered, isMatch, timeSec);
      ctx.restore();
    }

    if (this.cellMode) this.drawCellChrome(ctx, timeSec);
    ctx.restore();

    // Draw crisp screen-space pill labels on top
    this.drawLabels(ctx, activeId, neighborSet);

    // One project alone has no cell, but still says its name and what it is doing.
    if (this.ui && !this.cellMode && this.clusters.size === 1) {
      const left = this.leftInset || 0;
      this.drawProjectHeader(ctx, [...this.clusters.values()][0], left + this.ui * 1.4, this.topInset + this.ui * 2, this.width - left - (this.rightInset || 0) - this.ui * 2.8, this.height);
    }
  }

  draw(nowMs = performance.now()) {
    const ctx = this.ctx;
    const timeSec = nowMs / 1000;
    ctx.clearRect(0, 0, this.width, this.height);

    const activeId = this.hoveredId || this.selectedId;
    const neighborSet = new Set();
    if (activeId) {
      neighborSet.add(activeId);
      for (const e of this.edges) {
        if (e.source === activeId) neighborSet.add(e.target);
        if (e.target === activeId) neighborSet.add(e.source);
      }
    }

    const held = this.draggingNode || this.panning || this.hoveredId;
    const moving = this.cameraMoving() || !this._cellsSettled;
    if (!this.tvDisplay || held || moving) {
      this.drawStaticScene(ctx, activeId, neighborSet, timeSec, this.tvDisplay && moving);
      this._staticDirty = true; // the kept picture is of another place
    } else if (this.isAnimating(nowMs) && this.layoutDrifts()) {
      this.drawStaticScene(ctx, activeId, neighborSet, timeSec);
    } else if (this.isAnimating(nowMs)) {
      this.drawKept(ctx, 'bottom', activeId, nowMs, (c) => this.drawBottom(c, activeId));
      this.drawTop(ctx, activeId, neighborSet, timeSec);
    } else {
      this.drawKept(ctx, 'scene', activeId, nowMs, (c) => this.drawStaticScene(c, activeId, neighborSet, timeSec));
    }

    if (this.llm.size) {
      ctx.save();
      ctx.translate(this.width / 2 + this.camera.x, this.height / 2 + this.camera.y);
      ctx.scale(this.camera.zoom, this.camera.zoom);
      this.drawLlmActivity(ctx, timeSec);
      ctx.restore();
    }
  }

  /** Copy a part of the picture that is kept in a canvas of its own; `paint` draws it again only when it changed. */
  drawKept(ctx, part, activeId, nowMs, paint) {
    const sig = `${part}|${this.canvas.width}|${this.canvas.height}|${this.camera.x.toFixed(2)}|${this.camera.y.toFixed(2)}|${this.camera.zoom.toFixed(4)}|${activeId || ''}|${this.searchTerm}`;
    if (!this._staticCanvas || this._staticDirty || this._lastCamSig !== sig || nowMs - this._staticBuiltAt > 15000) {
      if (!this._staticCanvas) {
        this._staticCanvas = document.createElement('canvas');
        this._staticCtx = this._staticCanvas.getContext('2d');
      }
      if (this._staticCanvas.width !== this.canvas.width || this._staticCanvas.height !== this.canvas.height) {
        this._staticCanvas.width = this.canvas.width;
        this._staticCanvas.height = this.canvas.height;
      }
      const dpr = this.pixelRatio();
      const sctx = this._staticCtx;
      sctx.setTransform(1, 0, 0, 1, 0, 0);
      sctx.clearRect(0, 0, this._staticCanvas.width, this._staticCanvas.height);
      sctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      paint(sctx);
      this._staticDirty = false;
      this._staticBuiltAt = nowMs;
      this._lastCamSig = sig;
    }
    ctx.drawImage(this._staticCanvas, 0, 0, this.width, this.height);
  }

  cameraMoving() {
    const { x, y, zoom } = this.targetCamera;
    return x !== this.camera.x || y !== this.camera.y || zoom !== this.camera.zoom;
  }

  needsTvFrame(nowMs) {
    if (this._dirty || this.draggingNode || this.panning || this.hoveredId) return true;
    if (this.livePackets.length > 0) return true;
    if (this.nodePulses.size > 0) {
      for (const [id, p] of this.nodePulses.entries()) {
        if (nowMs >= p.expiresAt) {
          this.nodePulses.delete(id);
          this.markDirty();
        }
      }
      if (this.nodePulses.size > 0 || this._dirty) return true;
    }
    if (this.cameraMoving()) return true;
    // A model call running now needs a spinning ring (~8 frames/s, blitted from static cache).
    for (const st of this.llm.values()) {
      if (st.calls.size && nowMs - this._lastDrawAt > 125) return true;
    }
    if (this.cellMode) {
      return !this._cellsSettled; // cells are placed directly; the force-layout energy does not apply here
    }
    return this.layoutDrifts();
  }

  /** Outside the cell grid the nodes find their own places over a few seconds. */
  layoutDrifts() {
    if (this.cellMode || this.frozen) return false;
    return this.layout === 'orbit' ? !this._orbitSettled : this.energy >= 0.008;
  }

  /** True when frames are for movement (camera, cells, packets, pulses), not a one-off repaint. */
  isAnimating(nowMs) {
    const camMoving =
      Math.abs(this.targetCamera.x - this.camera.x) > 0.5 ||
      Math.abs(this.targetCamera.y - this.camera.y) > 0.5 ||
      Math.abs(this.targetCamera.zoom - this.camera.zoom) > 0.003;
    return camMoving || this.livePackets.length > 0 || this.nodePulses.size > 0 || !this._cellsSettled;
  }

  /** Learn how much sharpness movement can afford on this TV. Used from the next frame, so no frame is left blank. */
  adaptRenderScale(drawMs, nowMs) {
    this._drawMsAvg = this._drawMsAvg ? this._drawMsAvg * 0.9 + drawMs * 0.1 : drawMs;
    if (nowMs < this._scaleCheckAt) return;
    this._scaleCheckAt = nowMs + 3000;
    if (this._drawMsAvg > 32) this.motionScale = Math.max(MOTION_SCALE_MIN, this.motionScale - 0.125);
    else if (this._drawMsAvg < 10) this.motionScale = Math.min(1, this.motionScale + 0.125);
  }

  isMoving(nowMs) {
    return Boolean(this.isAnimating(nowMs) || this.draggingNode || this.panning);
  }

  /** A TV that dropped resolution for movement owes one sharp frame once things have been still for a while. */
  sharpenDue(nowMs) {
    return !this.sharp && nowMs - this._idleSince >= SHARPEN_AFTER_MS;
  }

  /** Pick the resolution for the frame about to be drawn. */
  chooseRenderScale(moving, nowMs) {
    if (moving) {
      this._idleSince = nowMs;
      this.sharp = this.motionScale === 1;
    } else if (this.sharpenDue(nowMs)) {
      this.sharp = true;
    }
    const next = this.sharp ? 1 : this.motionScale;
    if (next === this.renderScale) return;
    this.renderScale = next;
    this.applyPixelRatio();
  }

  startLoop() {
    const tick = () => {
      if (this.paused) {
        this.rafId = requestAnimationFrame(tick);
        return;
      }
      this.tickCount++;
      const nowMs = performance.now();
      // TV boxes are slow: cap animation at ~30 frames/s and draw only when something changed.
      const tvReady = !this.tvDisplay || nowMs - this._lastDrawAt >= 31;
      const wantFrame = !this.tvDisplay || this.needsTvFrame(nowMs) || this.sharpenDue(nowMs);
      if (tvReady && (wantFrame || (this.tvDisplay && this._dirty))) {
        const moving = this.tvDisplay && this.isMoving(nowMs);
        if (this.tvDisplay) this.chooseRenderScale(moving, nowMs);
        this._dirty = false;
        this._lastDrawAt = nowMs;
        this.stepPhysics();
        const geometryChanged = Boolean(
          this._staticDirty ||
          this.isAnimating(nowMs) ||
          this.draggingNode ||
          this.panning ||
          this.hoveredId,
        );
        const t0 = performance.now();
        this.draw(nowMs);
        if (moving) this.adaptRenderScale(performance.now() - t0, nowMs);
        this.onFrame?.(geometryChanged);
      }
      // Asking for a frame makes the browser produce one, even if nothing is drawn. So a TV
      // with nothing to draw looks again on a timer, and its screen can rest.
      if (this.tvDisplay && !wantFrame) {
        const rest = () => {
          const now = performance.now();
          if (this.needsTvFrame(now) || this.sharpenDue(now)) this.rafId = requestAnimationFrame(tick);
          else this.idleTimer = setTimeout(rest, IDLE_CHECK_MS);
        };
        this.idleTimer = setTimeout(rest, IDLE_CHECK_MS);
      } else {
        this.rafId = requestAnimationFrame(tick);
      }
    };
    this.rafId = requestAnimationFrame(tick);
  }

  destroy() {
    if (this.rafId) cancelAnimationFrame(this.rafId);
    clearTimeout(this.idleTimer);
    this.resizeObserver.disconnect();
  }
}

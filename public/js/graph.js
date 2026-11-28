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

const EDGE_COLORS = {
  contains: 'rgba(148, 179, 214, 0.22)',
  in_repo: 'rgba(6, 182, 212, 0.28)',
  tagged: 'rgba(100, 116, 139, 0.20)',
  shared_file: 'rgba(99, 102, 241, 0.45)',
  brand: 'rgba(236, 72, 153, 0.38)',
  replaces: 'rgba(245, 158, 11, 0.72)',
  relates_to: 'rgba(16, 185, 129, 0.65)',
  derived_from: 'rgba(168, 85, 247, 0.65)',
  depends_on: 'rgba(229, 83, 75, 0.65)',
};

export class MemoryGraphView {
  constructor(canvas, { onSelect }) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.onSelect = onSelect;
    this.rawNodes = [];
    this.rawEdges = [];
    this.nodes = [];
    this.edges = [];
    this.nodeMap = new Map();
    this.visibleTypes = new Set(['workspace', 'repo', 'rule', 'learning', 'skill', 'tag', 'brand', 'deck']);
    this.searchTerm = '';
    this.selectedId = null;
    this.hoveredId = null;
    this.frozen = false;

    this.camera = { x: 0, y: 0, zoom: 1 };
    this.draggingNode = null;
    this.panning = false;
    this.panStart = { x: 0, y: 0 };
    this.rafId = null;
    this.energy = 1;

    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(canvas.parentElement);
    this.resize();
    this.bindEvents();
    this.startLoop();
  }

  resize() {
    const rect = this.canvas.parentElement.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.width = Math.max(300, rect.width);
    this.height = Math.max(240, rect.height);
    this.canvas.width = Math.floor(this.width * dpr);
    this.canvas.height = Math.floor(this.height * dpr);
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  setData(graph) {
    const prevPos = new Map(this.nodes.map((n) => [n.id, { x: n.x, y: n.y }]));
    this.rawNodes = graph.nodes || [];
    this.rawEdges = graph.edges || [];

    const count = Math.max(1, this.rawNodes.length);
    this.nodes = this.rawNodes.map((n, i) => {
      const old = prevPos.get(n.id);
      const angle = (i / count) * Math.PI * 2;
      const radius = n.type === 'workspace' ? 30 : 120 + (i % 5) * 42;
      return {
        ...n,
        x: old ? old.x : Math.cos(angle) * radius,
        y: old ? old.y : Math.sin(angle) * radius,
        vx: 0,
        vy: 0,
        radius: this.computeRadius(n),
      };
    });

    this.nodeMap = new Map(this.nodes.map((n) => [n.id, n]));
    this.edges = this.rawEdges
      .map((e) => ({
        ...e,
        sourceNode: this.nodeMap.get(e.source),
        targetNode: this.nodeMap.get(e.target),
      }))
      .filter((e) => e.sourceNode && e.targetNode);

    this.energy = 1;
    if (this.selectedId && !this.nodeMap.has(this.selectedId)) {
      this.selectedId = null;
      this.onSelect?.(null, []);
    }
  }

  computeRadius(n) {
    if (n.type === 'workspace') return 20;
    if (n.type === 'repo') return 14;
    if (n.type === 'brand') return 13;
    if (n.type === 'deck') return 12;
    if (n.type === 'tag') return 8 + Math.min(n.degree || 0, 6) * 0.7;
    return 10 + Math.min(n.weight || 1, 4) * 2.1;
  }

  setTypeVisible(type, visible) {
    if (visible) this.visibleTypes.add(type);
    else this.visibleTypes.delete(type);
  }

  setSearch(term) {
    this.searchTerm = String(term || '').trim().toLowerCase();
    if (this.searchTerm) {
      const hit = this.nodes.find((n) => this.isVisible(n) && this.matchesSearch(n));
      if (hit) this.focusNode(hit.id);
    }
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

  resetView() {
    this.camera = { x: 0, y: 0, zoom: 1 };
    this.energy = 0.8;
  }

  focusNode(id) {
    const node = this.nodeMap.get(id);
    if (!node) return;
    this.selectedId = id;
    this.camera.x = -node.x * this.camera.zoom;
    this.camera.y = -node.y * this.camera.zoom;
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

  hitTest(sx, sy) {
    const { x, y } = this.screenToWorld(sx, sy);
    for (let i = this.nodes.length - 1; i >= 0; i--) {
      const n = this.nodes[i];
      if (!this.isVisible(n)) continue;
      const dx = x - n.x;
      const dy = y - n.y;
      const r = n.radius + 5;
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
      if (this.draggingNode) {
        const w = this.screenToWorld(sx, sy);
        this.draggingNode.x = w.x;
        this.draggingNode.y = w.y;
        this.draggingNode.vx = 0;
        this.draggingNode.vy = 0;
        return;
      }
      if (this.panning) {
        this.camera.x = sx - this.panStart.x;
        this.camera.y = sy - this.panStart.y;
        return;
      }
      const hit = this.hitTest(sx, sy);
      this.hoveredId = hit ? hit.id : null;
      this.canvas.style.cursor = hit ? 'pointer' : 'grab';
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
        const factor = e.deltaY < 0 ? 1.12 : 0.89;
        const nextZoom = Math.max(0.25, Math.min(3.2, this.camera.zoom * factor));
        const ratio = nextZoom / this.camera.zoom;
        this.camera.x = sx - this.width / 2 - (sx - this.width / 2 - this.camera.x) * ratio;
        this.camera.y = sy - this.height / 2 - (sy - this.height / 2 - this.camera.y) * ratio;
        this.camera.zoom = nextZoom;
      },
      { passive: false },
    );
  }

  stepPhysics() {
    if (this.frozen || this.energy < 0.008) return;
    const vis = this.nodes.filter((n) => this.isVisible(n));
    const repulsion = 2600;
    const gravity = 0.018;

    for (let i = 0; i < vis.length; i++) {
      const a = vis[i];
      for (let j = i + 1; j < vis.length; j++) {
        const b = vis[j];
        let dx = b.x - a.x;
        let dy = b.y - a.y;
        let dist2 = dx * dx + dy * dy + 16;
        const force = (repulsion / dist2) * this.energy;
        const dist = Math.sqrt(dist2);
        const fx = (dx / dist) * force;
        const fy = (dy / dist) * force;
        a.vx -= fx;
        a.vy -= fy;
        b.vx += fx;
        b.vy += fy;
      }
    }

    for (const e of this.edges) {
      const a = e.sourceNode;
      const b = e.targetNode;
      if (!this.isVisible(a) || !this.isVisible(b)) continue;
      const ideal = e.type === 'contains' ? 110 : e.type === 'tagged' ? 85 : 95;
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const dist = Math.hypot(dx, dy) || 1;
      const pull = (dist - ideal) * 0.032 * this.energy;
      const fx = (dx / dist) * pull;
      const fy = (dy / dist) * pull;
      a.vx += fx;
      a.vy += fy;
      b.vx -= fx;
      b.vy -= fy;
    }

    for (const n of vis) {
      if (n === this.draggingNode) continue;
      n.vx -= n.x * gravity * this.energy;
      n.vy -= n.y * gravity * this.energy;
      n.vx *= 0.84;
      n.vy *= 0.84;
      n.x += n.vx;
      n.y += n.vy;
    }

    this.energy *= 0.992;
  }

  draw() {
    const ctx = this.ctx;
    ctx.clearRect(0, 0, this.width, this.height);

    ctx.save();
    ctx.translate(this.width / 2 + this.camera.x, this.height / 2 + this.camera.y);
    ctx.scale(this.camera.zoom, this.camera.zoom);

    const activeId = this.hoveredId || this.selectedId;
    const neighborSet = new Set();
    if (activeId) {
      neighborSet.add(activeId);
      for (const e of this.edges) {
        if (e.source === activeId) neighborSet.add(e.target);
        if (e.target === activeId) neighborSet.add(e.source);
      }
    }

    // Draw edges
    for (const e of this.edges) {
      const a = e.sourceNode;
      const b = e.targetNode;
      if (!this.isVisible(a) || !this.isVisible(b)) continue;
      const highlighted = activeId && (e.source === activeId || e.target === activeId);
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      ctx.strokeStyle = highlighted ? '#eef4fa' : EDGE_COLORS[e.type] || 'rgba(148, 179, 214, 0.25)';
      ctx.lineWidth = highlighted ? 1.8 : e.explicit ? 1.5 : 1;
      if (e.type === 'shared_file' || e.type === 'tagged') {
        ctx.setLineDash([4, 4]);
      } else {
        ctx.setLineDash([]);
      }
      ctx.stroke();
    }
    ctx.setLineDash([]);

    // Draw nodes
    for (const n of this.nodes) {
      if (!this.isVisible(n)) continue;
      const color = NODE_COLORS[n.type] || '#6366f1';
      const isSelected = n.id === this.selectedId;
      const isMatch = this.searchTerm && this.matchesSearch(n);
      const dimmed =
        (activeId && !neighborSet.has(n.id)) || (this.searchTerm && !isMatch && !isSelected);

      ctx.globalAlpha = dimmed ? 0.22 : 1;

      if (isSelected || isMatch || n.type === 'rule') {
        ctx.beginPath();
        ctx.arc(n.x, n.y, n.radius + (isSelected ? 5 : 3.5), 0, Math.PI * 2);
        ctx.strokeStyle = isSelected ? '#ffffff' : isMatch ? '#fde047' : color;
        ctx.lineWidth = isSelected ? 2.4 : 1.5;
        ctx.stroke();
      }

      ctx.beginPath();
      ctx.arc(n.x, n.y, n.radius, 0, Math.PI * 2);
      ctx.fillStyle = color;
      ctx.fill();
      ctx.strokeStyle = '#07111b';
      ctx.lineWidth = 1.6;
      ctx.stroke();

      // Label
      const showLabel =
        this.camera.zoom > 0.65 ||
        n.type === 'workspace' ||
        n.type === 'repo' ||
        isSelected ||
        isMatch ||
        n.id === this.hoveredId;
      if (showLabel) {
        const text = n.label.length > 34 ? `${n.label.slice(0, 32)}…` : n.label;
        ctx.font = `${n.type === 'workspace' ? '700 12.5px' : '500 11px'} system-ui, sans-serif`;
        ctx.textAlign = 'center';
        ctx.fillStyle = isSelected || isMatch ? '#ffffff' : '#dce8f5';
        ctx.fillText(text, n.x, n.y + n.radius + 14);
      }
      ctx.globalAlpha = 1;
    }

    ctx.restore();
  }

  startLoop() {
    const tick = () => {
      this.stepPhysics();
      this.draw();
      this.rafId = requestAnimationFrame(tick);
    };
    this.rafId = requestAnimationFrame(tick);
  }

  destroy() {
    if (this.rafId) cancelAnimationFrame(this.rafId);
    this.resizeObserver.disconnect();
  }
}

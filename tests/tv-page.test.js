import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

/**
 * Loads the real TV page script against a stub DOM. It does not check looks; it
 * fails when drawing throws, or when one bad message stops the ones after it.
 */

class Classes {
  constructor() { this.set = new Set(); }
  add(...c) { c.forEach((x) => this.set.add(x)); }
  remove(...c) { c.forEach((x) => this.set.delete(x)); }
  contains(c) { return this.set.has(c); }
  toggle(c, on = !this.set.has(c)) { if (on) this.set.add(c); else this.set.delete(c); return on; }
}
class El {
  static moved = [];
  constructor() {
    Object.assign(this, { classList: new Classes(), style: { setProperty() {} }, dataset: {}, parts: new Map(), listeners: {}, innerHTML: '', textContent: '', hidden: false });
    Object.assign(this, { scrollHeight: 100, clientHeight: 50, scrollTop: 0, offsetHeight: 100, offsetWidth: 100, value: '' });
  }
  get parentElement() { return new El(); }
  querySelector(sel) { if (!this.parts.has(sel)) this.parts.set(sel, new El()); return this.parts.get(sel); }
  querySelectorAll() { return []; }
  addEventListener(type, fn) { this.listeners[type] = fn; }
  getBoundingClientRect() { return { left: 0, right: 100, top: 0, bottom: 100, width: 100, height: 100, x: 0, y: 0 }; }
  getContext() { return new Proxy({}, { get: (_, k) => (k === 'measureText' ? (t) => ({ width: String(t).length * 8 }) : () => {}), set: () => true }); }
  setAttribute() {}
  append() {}
  get children() { return (this.kids ??= []); }
  get firstElementChild() { return this.children[0] || null; }
  get nextElementSibling() { return this.host?.children[this.host.children.indexOf(this) + 1] || null; }
  appendChild(el) { this.insertBefore(el, null); }
  insertBefore(el, before) {
    El.moved.push(el);
    el.remove();
    this.children.splice(before ? this.children.indexOf(before) : this.children.length, 0, el);
    el.host = this;
  }
  remove() { if (this.host) this.host.children.splice(this.host.children.indexOf(this), 1); this.host = null; }
  focus() {}
}
class Text {
  constructor(data = '') { this.data = data; }
  get length() { return this.data.length; }
  appendData(t) { this.data += t; }
  deleteData(from, n) { this.data = this.data.slice(0, from) + this.data.slice(from + n); }
}
class Stream {
  static CLOSED = 2;
  static all = [];
  constructor(url) { this.url = url; this.readyState = 1; this.handlers = {}; Stream.all.push(this); }
  addEventListener(type, fn) { this.handlers[type] = fn; }
  close() { this.readyState = 2; }
  send(type, data) { this.handlers[type]({ data: typeof data === 'string' ? data : JSON.stringify(data) }); }
}

const els = new Map();
const $ = (id) => { if (!els.has(id)) els.set(id, new El()); return els.get(id); };
const errors = [];
const intervals = [];
const asked = [];
const timeouts = [];
let projects = [{ id: 'w1', slug: 'cpp', name: 'C++ (new', learning_count: 2 }, { id: 'w2', slug: 'trail', name: 'Trail <b>', learning_count: 3 }];
let worker = null;
let graph = () => ({ nodes: projects.map((w) => ({ id: `ws:${w.id}`, type: 'workspace', label: w.name, workspaceId: w.id })), edges: [], stats: { nodeCount: 2, edgeCount: 0 } });
let hang = () => false; // true for a path the hub never answers
let hangBody = () => false; // true for a path whose answer starts but never ends
let clock = 1000; // performance.now(), moved by hand
const saved = {};
const settle = async () => { for (let i = 0; i < 30; i += 1) await new Promise((r) => setImmediate(r)); };
const stream = () => Stream.all.at(-1);
/** Fifteen seconds pass for every request still waiting. */
const giveUp = async () => { for (const t of timeouts.filter((x) => x.ms === 15_000)) { t.fn?.(); t.fn = null; } await settle(); };
const second = () => intervals.find((t) => t.ms === 1000).fn();
const ev = (id, more = {}) => ({ id, workspace_id: 'w1', workspace_slug: 'cpp', workspace_name: 'C++ (new', actor_name: 'Local AI', tool: 'ai_link', summary: `Linked ${id} in C++ (new`, node_ids: ['ws:w1'], meta: { intent: 'Linking memories' }, created_at: new Date(Date.now() - 60_000).toISOString(), ...more });

before(async () => {
  const storage = new Map([['trail_tv_project', 'all']]);
  const stubs = {
    Path2D: class {},
    ResizeObserver: class { observe() {} disconnect() {} },
    EventSource: Stream,
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
    getComputedStyle: () => ({ fontSize: '12px' }),
    localStorage: { getItem: (k) => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, v) },
    performance: { now: () => clock },
    setInterval: (fn, ms) => intervals.push({ fn, ms }),
    clearInterval: () => {},
    setTimeout: (fn, ms) => timeouts.push({ fn, ms }),
    clearTimeout: (n) => { if (timeouts[n - 1]) timeouts[n - 1].fn = null; },
    fetch: async (path, opts = {}) => {
      const never = () => new Promise((_, no) => opts.signal?.addEventListener('abort', () => no(opts.signal.reason)));
      asked.push(path);
      if (hang(path)) await never();
      const body = path.includes('/auth/status') ? { authenticated: true }
        : path.endsWith('/workspaces') ? { workspaces: projects }
        : path.includes('/graph?') ? await graph(path)
        : path.includes('/ai/status') ? { enabled: { curation: true }, totals: { improved: 1, links: 2 }, worker }
        : { repos: [] };
      return { ok: true, status: 200, json: () => (hangBody(path) ? never() : Promise.resolve(body)) };
    },
  };
  const window = new El();
  Object.assign(window, { location: { search: '', hash: '', origin: 'http://hub', pathname: '/tv' }, innerWidth: 960, innerHeight: 540, history: { replaceState() {} } });
  window.parent = window;
  stubs.window = window;
  stubs.document = Object.assign(new El(), { getElementById: $, createElement: () => new El(), createElementNS: () => new El(), createTextNode: (t) => new Text(t), documentElement: new El(), activeElement: null });
  for (const [k, v] of Object.entries(stubs)) {
    saved[k] = Object.getOwnPropertyDescriptor(globalThis, k);
    Object.defineProperty(globalThis, k, { value: v, configurable: true, writable: true });
  }
  saved.error = console.error;
  console.error = (...args) => errors.push(args);
  await import('../public/js/tv.js');
  await settle();
});

after(() => {
  console.error = saved.error;
  delete saved.error;
  for (const [k, d] of Object.entries(saved)) if (d) Object.defineProperty(globalThis, k, d); else delete globalThis[k];
});

const graphUrl = `../public/js/${/graph\.js\?v=\w+/.exec(readFileSync(new URL('../public/js/tv.js', import.meta.url), 'utf8'))[0]}`;
const connectNow = () => $('tvProjectSelect').listeners.change({ target: { value: 'trail' } });

const noErrors = () => assert.deepEqual(errors.splice(0).map((e) => String(e.at(-1)?.stack || e)), []);

describe('TV page', () => {
  it('is LIVE only once the hub has said something, and draws the status', async () => {
    assert.equal($('tvLiveText').textContent, 'CONNECTING');
    worker = { state: 'waiting', nextRunAt: new Date(Date.now() + 5 * 60_000).toISOString(), today: { autoApplied: 3, reviewed: 0, issues: 0, fixes: 0, merges: 0 }, recent: [], projects: [], queue: [{ rank: 1, slug: 'cpp', workspace: 'C++ (new', intent: 'Improving memory', why: 'x' }] };
    stream().send('hello', { connected_at: new Date().toISOString(), heartbeat_ms: 15_000, history: [ev('one'), ev('two', { workspace_name: 'Trail <b>' })], llm_active: [] });
    await settle();
    noErrors();
    assert.equal($('tvLiveText').textContent, 'LIVE');
    assert.equal(`${$('tvBannerWord').textContent} ${$('tvBannerText').textContent}`, 'Waiting: next check in 5 min');
    assert.match($('tvToday').innerHTML, /<b>3<\/b> memories improved/);
    assert.match($('tvLogLines').innerHTML, /Linked one<\/div>/); // a name full of regex characters neither breaks nor stays
    assert.doesNotMatch($('tvLogLines').innerHTML, /Trail <b>/);
  });

  it('reacts to a model call at once and keeps finished calls over a reconnect', async () => {
    const call = { id: 'c', kind: 'chat', model: 'm', host: 'h', task: 'Solving GitHub issue #12 · step 1/6', workspace_id: 'w1', workspace_slug: 'cpp', started_at: new Date().toISOString() };
    stream().send('llm_start', call);
    assert.equal($('tvBannerText').textContent, 'Solving GitHub issue #12 in C++ (new');
    stream().send('llm_delta', { id: 'c', thinking_tail: 'hm', thinking_len: 2, phase: 'thinking' });
    stream().send('llm_end', { ...call, ok: true, ms: 1200 });
    assert.match($('tvLogLines').innerHTML, /AI-vall/);
    stream().send('hello', { heartbeat_ms: 15_000, history: [], llm_active: [] });
    await settle();
    assert.match($('tvLogLines').innerHTML, /AI-vall/);
    assert.match($('tvLogLines').innerHTML, /Linked one/);
    noErrors();
  });

  it('goes on after a message it cannot read or draw', () => {
    stream().send('memory_event', '{broken');
    stream().send('memory_event', ev('odd', { meta: null, node_ids: 7, created_at: 'never', summary: null }));
    errors.length = 0; // these may complain; what counts is the next one
    stream().send('memory_event', ev('fine'));
    assert.match($('tvLogLines').innerHTML, /Linked fine/);
    noErrors();
  });

  it('does not animate events replayed after a reconnect', () => {
    $('tvCallout').hidden = true;
    stream().send('memory_event', ev('late', { replay: true }));
    assert.equal($('tvCallout').hidden, true);
    assert.match($('tvLogLines').innerHTML, /Linked late/);
    noErrors();
  });

  it('connects the stream although the graph fails, and ignores a slower answer for another project', async () => {
    const good = graph;
    graph = async () => { throw new Error('down'); };
    $('tvProjectSelect').listeners.change({ target: { value: 'trail' } });
    await settle();
    assert.match(stream().url, /workspace=trail/);
    let late;
    graph = (path) => (path.includes('=cpp') ? new Promise((r) => { late = r; }) : { ...good(), stats: { nodeCount: 77, edgeCount: 0 } });
    $('tvProjectSelect').listeners.change({ target: { value: 'cpp' } });
    $('tvProjectSelect').listeners.change({ target: { value: 'all' } });
    await settle();
    late({ ...good(), stats: { nodeCount: 5, edgeCount: 0 } });
    await settle();
    assert.match($('tvStats').textContent, /^77 nodes/);
    graph = good;
    noErrors();
  });

  it('says so and reconnects when the heartbeats stop, and leaves a project that is gone', async () => {
    $('tvProjectSelect').listeners.change({ target: { value: 'cpp' } });
    stream().send('hello', { heartbeat_ms: 15_000, history: [], llm_active: [] });
    clock += 44_000;
    second();
    assert.equal($('tvLiveText').textContent, 'LIVE');
    clock += 2000;
    const old = stream();
    second();
    assert.equal(old.readyState, Stream.CLOSED);
    assert.equal($('tvBannerWord').textContent, 'No connection to the hub');
    projects = projects.filter((w) => w.slug !== 'cpp');
    timeouts.findLast((t) => t.fn && t.ms === 3000).fn();
    await settle();
    assert.notEqual(stream(), old);
    assert.match(stream().url, /workspace=trail/);
    stream().send('hello', { history: [], llm_active: [] }); // an older hub: no heartbeats promised, none missed
    clock += 600_000;
    second();
    assert.equal($('tvLiveText').textContent, 'LIVE');
    noErrors();
  });

  it('tries again when the hub takes the reconnect question but never answers it', async () => {
    const good = (what) => (path) => path.includes(what);
    for (const [name, block] of [['no answer', (f) => { hang = f; }], ['half an answer', (f) => { hangBody = f; }]]) {
      const old = stream();
      old.readyState = Stream.CLOSED;
      old.handlers.error();
      block(good('/auth/status'));
      timeouts.findLast((t) => t.fn && t.ms >= 1000 && t.ms < 15_000).fn();
      await settle();
      assert.equal(stream(), old, name);
      block(() => false);
      const before = timeouts.length;
      await giveUp();
      const retry = timeouts.slice(before).find((t) => t.fn && t.ms < 15_000 + 45_001);
      assert.ok(retry, `${name}: another try is planned`);
      retry.fn();
      await settle();
      assert.notEqual(stream(), old, name);
      stream().send('hello', { heartbeat_ms: 15_000, history: [], llm_active: [] });
      assert.equal($('tvLiveText').textContent, 'LIVE');
    }
    noErrors();
  });

  it('keeps the time of a task while another one runs beside it, and forgets it 20 s after its last step', () => {
    const at = (s) => new Date(Date.now() - s * 1000).toISOString();
    const long = { id: 'long', kind: 'chat', task: 'Reviewing PR #7 · step 1/9', workspace_id: 'w2', workspace_slug: 'trail', started_at: at(600) };
    const other = { id: 'other', kind: 'chat', task: 'Improving memory', workspace_id: 'w2', workspace_slug: 'trail', started_at: at(5) };
    stream().send('llm_start', long);
    assert.equal($('tvBannerTime').textContent, '10 min');
    stream().send('llm_start', other);
    assert.equal($('tvBannerTime').textContent, '5 s');
    stream().send('llm_end', { ...long, ok: true, ms: 1 });
    stream().send('llm_start', { ...long, id: 'long2', task: 'Reviewing PR #7 · step 2/9', started_at: at(1) });
    assert.equal($('tvBannerTime').textContent, '10 min');
    stream().send('llm_end', { ...long, id: 'long2', ok: true, ms: 1 });
    const real = Date.now;
    Date.now = () => real() + 21_000;
    try {
      second();
      stream().send('llm_start', { ...long, id: 'long3', started_at: new Date(Date.now() - 2000).toISOString() });
      assert.equal($('tvBannerTime').textContent, '2 s');
    } finally {
      Date.now = real;
    }
    stream().send('llm_end', { ...long, id: 'long3', ok: true, ms: 1 });
    stream().send('llm_end', { ...other, ok: true, ms: 1 });
    noErrors();
  });

  it('moves a folder map only when the order changes, so the D-pad focus stays', () => {
    const work = (id, repo) => ev(id, { workspace_id: 'w2', workspace_slug: 'trail', tool: 'ai_github_scan', meta: { repo, path: 'src/a.js' }, created_at: new Date(Date.now() - 1000 + Number(id.slice(1))).toISOString() });
    stream().send('memory_event', work('r1', 'acme/one'));
    stream().send('memory_event', work('r2', 'acme/two'));
    const strips = () => [...$('tvRepoCards').children];
    const [first, last] = strips();
    El.moved.length = 0;
    stream().send('memory_event', work('r3', 'acme/two'));
    assert.deepEqual(strips(), [first, last]);
    assert.equal(El.moved.filter((el) => el === first || el === last).length, 0);
    stream().send('memory_event', work('r4', 'acme/one'));
    assert.deepEqual(strips(), [last, first]);
    noErrors();
  });

  it('uses the hub\'s clock for the age of a project, and dims what is old when the connection is gone', async () => {
    const hub = Date.now() + 5 * 3600_000; // this TV is five hours behind
    stream().send('hello', { connected_at: new Date(hub).toISOString(), heartbeat_ms: 15_000, history: [], llm_active: [] });
    await settle();
    const { MemoryGraphView } = await import(graphUrl);
    let view;
    const draw = MemoryGraphView.prototype.refreshCells;
    MemoryGraphView.prototype.refreshCells = function () { view = this; };
    intervals.filter((t) => t.ms === 15_000).forEach((t) => t.fn());
    MemoryGraphView.prototype.refreshCells = draw;
    assert.ok(Math.abs(view.now() - hub) < 5000);
    assert.equal($('tvMapScreen').classList.contains('lost'), false);
    clock += 46_000;
    second();
    clock += 6000;
    second();
    assert.equal($('tvMapScreen').classList.contains('lost'), true);
    noErrors();
  });

  it('shows no counts from yesterday once the hub\'s day has changed', async () => {
    const day = (ms) => new Date(ms).toISOString().slice(0, 10);
    const real = Date.now;
    const noon = Date.parse(`${day(real())}T12:00:00Z`);
    Date.now = () => noon;
    try {
      worker = { ...worker, today: { ...worker.today, date: day(noon) } };
      connectNow();
      await settle();
      stream().send('hello', { connected_at: new Date(noon).toISOString(), heartbeat_ms: 15_000, history: [], llm_active: [] });
      await settle();
      assert.match($('tvToday').innerHTML, /<b>3<\/b> memories improved/);
      Date.now = () => noon + 13 * 3600_000;
      second();
      assert.match($('tvToday').innerHTML, /<b>–<\/b> memories improved/);
      assert.match($('tvToday').innerHTML, /Today, all projects/); // one project is picked, the counts are not
    } finally {
      Date.now = real;
    }
    noErrors();
  });
});

describe('TV page start', () => {
  it('opens the stream although the first graph never arrives', async () => {
    hang = (path) => path.includes('/graph?');
    const before = Stream.all.length;
    await import('../public/js/tv.js?again');
    await settle();
    assert.equal(Stream.all.length, before + 1);
    hang = () => false;
    asked.length = 0;
    const planned = timeouts.length;
    await giveUp();
    timeouts.slice(planned).find((t) => t.fn).fn();
    await settle();
    assert.ok(asked.some((p) => p.includes('/graph?')));
  });
});

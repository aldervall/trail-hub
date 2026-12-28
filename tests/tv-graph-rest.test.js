import { after, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

const saved = ['Path2D', 'window', 'document', 'ResizeObserver', 'requestAnimationFrame', 'cancelAnimationFrame', 'setTimeout', 'clearTimeout'].map((k) => [k, globalThis[k]]);
let frames = [];
let timers = [];
globalThis.Path2D = class {};
const { MemoryGraphView } = await import('../public/js/graph.js');

beforeEach(() => {
  frames = [];
  timers = [];
  globalThis.window = { devicePixelRatio: 1, addEventListener() {} };
  globalThis.document = { createElement: fakeCanvas };
  globalThis.ResizeObserver = class { observe() {} disconnect() {} };
  globalThis.requestAnimationFrame = (f) => frames.push(f);
  globalThis.cancelAnimationFrame = () => {};
  globalThis.setTimeout = (f) => timers.push(f);
  globalThis.clearTimeout = () => {};
});
after(() => {
  for (const [k, v] of saved) {
    if (v === undefined) delete globalThis[k];
    else globalThis[k] = v;
  }
});

function fakeCanvas() {
  const ctx = new Proxy({}, {
    get: (t, k) => (k in t ? t[k] : k === 'measureText' ? () => ({ width: 10 }) : () => ({ addColorStop() {} })),
    set: (t, k, v) => { t[k] = v; return true; },
  });
  const size = { w: 0, h: 0, sets: 0 };
  return {
    size,
    parentElement: { getBoundingClientRect: () => ({ width: 1920, height: 1080 }) },
    getContext: () => ctx,
    addEventListener() {},
    get width() { return size.w; },
    set width(v) { size.w = v; size.sets++; },
    get height() { return size.h; },
    set height(v) { size.h = v; },
  };
}

const graph = () => ({
  nodes: ['a', 'b'].flatMap((w) => [
    { id: `ws:${w}`, type: 'workspace', label: w, workspaceId: w },
    { id: `mem:${w}`, type: 'learning', label: 'note', workspaceId: w },
  ]),
  edges: ['a', 'b'].map((w) => ({ source: `ws:${w}`, target: `mem:${w}`, type: 'contains' })),
});

function tvView() {
  const view = new MemoryGraphView(fakeCanvas());
  view.setTvDisplayMode(true);
  view.setData(graph());
  view.resize(); // as the page does after each load
  view.fitToScreen();
  return view;
}

/** Run frames until the loop stops asking for them. */
function settle(view) {
  for (let i = 0; i < 2000 && frames.length; i++) {
    view._lastDrawAt = -1000;
    for (const f of frames.splice(0)) f();
  }
}

test('a TV with nothing to draw asks the browser for no frames, and an event wakes it', () => {
  const view = tvView();
  settle(view);
  assert.equal(frames.length, 0, 'no frame is asked for while nothing changes');
  assert.equal(timers.length, 1);

  timers.splice(0)[0]();
  assert.equal(frames.length, 0, 'looking for changes asks for no frame');
  assert.equal(timers.length, 1);

  view.triggerLiveEvent({ workspace_id: 'a', tool: 'get_context', node_ids: ['mem:a'] });
  timers.splice(0)[0]();
  assert.equal(frames.length, 1, 'an event wakes the map');
  assert.equal(timers.length, 0, 'there is only one loop');
});

test('recent activity alone does not redraw a map that would look the same', () => {
  const view = tvView();
  settle(view);
  view.activity.set('a', Date.now());
  view._lastDrawAt = -10_000;
  assert.equal(view.needsTvFrame(performance.now()), false);
});

test('a graph reload keeps the canvas memory when the size is the same', () => {
  const view = tvView();
  const before = view.canvas.size.sets;
  for (let i = 0; i < 20; i++) {
    view.setData(graph());
    view.resize();
  }
  assert.equal(view.canvas.size.sets, before);
});

test('the hub page keeps its ordinary frame loop', () => {
  const view = new MemoryGraphView(fakeCanvas());
  view.setData(graph());
  for (const f of frames.splice(0)) f();
  assert.equal(frames.length, 1);
  assert.equal(timers.length, 0);
});

test('a project ages by the clock the page gives it, not by the TV\'s own', () => {
  const view = tvView();
  const hub = Date.now() + 5 * 3600_000;
  view.now = () => hub;
  view.triggerLiveEvent({ workspace_id: 'a', tool: 'get_context', node_ids: [] });
  assert.equal(view.activity.get('a'), hub);
  view.llmStart({ id: 'c', kind: 'chat', workspace_id: 'b' });
  assert.equal(view.activity.get('b'), hub);

  const words = [];
  view.ui = 16;
  view.activity.set('a', hub - 9 * 60_000);
  view.setProjectStates(new Map([['a', { state: 'waiting', label: 'Waiting', reason: '' }]]));
  view.ctx.fillText = (t) => words.push(t);
  view.drawProjectHeader(view.ctx, view.clusters.get('a'), 0, 0, 900, 200);
  assert.ok(words.includes('· active 9m ago'), words.join('|'));
});

test('a short cell gives its line to the reason, a tall one has both', () => {
  const view = tvView();
  view.ui = 16;
  view.setProjectStates(new Map([['a', { state: 'attention', label: 'Needs attention', reason: 'The AI server did not answer' }]]));
  const drawn = (h) => {
    const words = [];
    view.ctx.fillText = (t) => words.push(t);
    view.drawProjectHeader(view.ctx, view.clusters.get('a'), 0, 0, 300, h);
    return words.slice(1);
  };
  assert.deepEqual(drawn(200), ['The AI server did not answer']);
  assert.deepEqual(drawn(400), ['Needs attention', 'The AI server did not answer']);
});

test('a pulse is drawn over kept links, which are not drawn again on every frame', () => {
  const view = tvView();
  settle(view);
  let plain = 0;
  let lit = 0;
  const { drawPlainEdges, drawLiveEdges } = view;
  view.drawPlainEdges = function (...a) { plain += 1; return drawPlainEdges.apply(this, a); };
  view.drawLiveEdges = function (...a) { lit += 1; return drawLiveEdges.apply(this, a); };
  view.triggerLiveEvent({ workspace_id: 'a', tool: 'get_context', node_ids: ['mem:a'] });
  const now = performance.now();
  for (let i = 0; i < 30; i++) {
    view.stepPhysics();
    view.draw(now + i * 33);
  }
  assert.ok(view.nodePulses.size > 0);
  assert.equal(lit, 30, 'the pulse moves on every frame');
  assert.equal(plain, 1);
});

test('when movement ends, the last frame has the real links again', () => {
  const view = tvView();
  settle(view);
  const solid = [];
  const { drawPlainEdges } = view;
  view.drawPlainEdges = function (ctx, id, cheap) { solid.push(cheap); return drawPlainEdges.call(this, ctx, id, cheap); };
  view.targetCamera = { x: 90, y: -40, zoom: 1.7 };
  view.markDirty();
  frames = [];
  view.startLoop();
  settle(view);
  assert.equal(solid[0], true);
  assert.equal(solid.at(-1), false);
  assert.deepEqual(view.camera, view.targetCamera);
});

test('a model call reported before the graph has loaded still makes its project the busy one', () => {
  const view = new MemoryGraphView(fakeCanvas());
  view.setTvDisplayMode(true);
  view.llmStart({ id: 'c', kind: 'chat', workspace_id: 'b' });
  view.setData(graph());
  assert.ok(Date.now() - view.activity.get('b') < 5000);
  assert.equal(view.activity.has('a'), false);
});

test('with all projects shown, following the activity never moves a project off the screen', () => {
  const view = tvView();
  view.setAutoFollow(true);
  const whole = { ...view.targetCamera };
  view.triggerLiveEvent({ workspace_id: 'b', tool: 'ai_tool', node_ids: ['ws:b', 'mem:b'] });
  assert.deepEqual(view.targetCamera, whole);
});

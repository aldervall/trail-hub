import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

globalThis.Path2D ??= class {};
const { MemoryGraphView } = await import('../public/js/graph.js');
const saved = {};
const names = ['window', 'ResizeObserver', 'requestAnimationFrame'];
beforeEach(() => {
  for (const k of names) saved[k] = globalThis[k];
  globalThis.window = { devicePixelRatio: 2, addEventListener() {} };
  globalThis.ResizeObserver = class { observe() {} disconnect() {} };
  globalThis.requestAnimationFrame = () => 1;
});
afterEach(() => {
  for (const k of names) globalThis[k] = saved[k];
});

function tv(width, height, dpr = 2) {
  window.devicePixelRatio = dpr;
  const canvas = {
    parentElement: { getBoundingClientRect: () => ({ width, height }) },
    getContext: () => ({ setTransform() {} }),
    addEventListener() {},
  };
  const view = new MemoryGraphView(canvas);
  view.tvDisplay = true;
  view.applyPixelRatio();
  return view;
}
const size = (v) => [v.canvas.width, v.canvas.height];

test('a still TV map is drawn in full HD at every page size the TV may report', () => {
  assert.deepEqual(size(tv(1600, 900)), [1920, 1080]);
  assert.deepEqual(size(tv(960, 540)), [1920, 1080]);
  assert.deepEqual(size(tv(1920, 1080)), [1920, 1080]);
  assert.deepEqual(size(tv(2560, 1440, 1)), [2560, 1440], 'a large desktop screen keeps its own resolution');
});

test('slow movement lowers the resolution, and stillness brings it back once', () => {
  const v = tv(1600, 900);
  v.adaptRenderScale(50, 5000);
  assert.deepEqual(size(v), [1920, 1080], 'the drawn frame is not wiped');

  v.chooseRenderScale(true, 5031);
  assert.deepEqual(size(v), [1680, 945]);
  v.chooseRenderScale(false, 5500);
  assert.deepEqual(size(v), [1680, 945], 'a short pause does not switch');
  assert.equal(v.sharpenDue(5500), false);
  assert.equal(v.sharpenDue(6100), true);

  v.chooseRenderScale(false, 6100);
  assert.deepEqual(size(v), [1920, 1080]);
  assert.equal(v.sharpenDue(9000), false, 'only one sharp frame is owed');
});

test('movement that draws fast enough stays in full HD', () => {
  const v = tv(1600, 900);
  v.adaptRenderScale(20, 5000);
  v.chooseRenderScale(true, 5031);
  assert.deepEqual(size(v), [1920, 1080]);
});

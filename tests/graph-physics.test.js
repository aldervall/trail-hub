import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { retryDelay } from '../public/js/retry.js';

globalThis.Path2D ??= class {}; // graph.js draws its icons with it; only the browser has one
const { MemoryGraphView } = await import('../public/js/graph.js');

/** One project, one repo, and every memory hanging off both, as the hub draws it. */
function settle(memories) {
  const node = (id, type, i) => ({ id, type, workspaceId: 'w', radius: 10, x: Math.cos(i) * 150, y: Math.sin(i) * 150, vx: 0, vy: 0 });
  const hub = node('ws', 'workspace', 0);
  const repo = node('repo', 'repo', 1);
  const mems = Array.from({ length: memories }, (_, i) => node(`m${i}`, 'learning', i + 2));
  const link = (a, b, type) => ({ sourceNode: a, targetNode: b, type });
  const view = Object.assign(Object.create(MemoryGraphView.prototype), {
    nodes: [hub, repo, ...mems],
    edges: [link(hub, repo, 'contains'), ...mems.flatMap((m) => [link(repo, m, 'in_repo'), link(hub, m, 'contains')])],
    clusters: new Map([['w', { cx: 0, cy: 0 }]]),
    isVisible: () => true,
    camera: { x: 0, y: 0, zoom: 1 },
    targetCamera: { x: 0, y: 0, zoom: 1 },
    layout: 'constellation',
    energy: 1,
  });
  for (let i = 0; i < 400; i += 1) view.stepPhysics();
  return Math.max(...view.nodes.map((n) => Math.hypot(n.x, n.y)));
}

describe('graph physics', () => {
  it('keeps every node on screen however many memories a project has', () => {
    for (const memories of [20, 180, 400, 1000]) {
      const reach = settle(memories);
      assert.ok(Number.isFinite(reach) && reach < 5000, `${memories} memories spread to ${reach}`);
    }
  });
});

describe('TV reconnect', () => {
  it('waits longer after each failed try, up to a minute', () => {
    assert.deepEqual([1, 2, 3, 5, 6, 500].map(retryDelay), [3000, 6000, 12000, 48000, 60000, 60000]);
    assert.equal(retryDelay(undefined), 3000);
  });
});

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ROTATION, fixLimit, heldKey, issuesWaiting, rankProject, rankProjects } from '../src/ai-priority.js';

const HOUR = 3_600_000;
const now = Date.parse('2026-12-15T12:00:00Z');
const at = (msAgo) => new Date(now - msAgo).toISOString();
const repo = (over = {}) => ({
  repo: 'acme/widget',
  fix: { enabled: true, open: 0, today: 0, base: 1, ...over.fix },
  sweep: { enabled: true, lastSweepAt: at(2 * HOUR), intervalMs: HOUR, ...over.sweep },
});
const memory = (over = {}) => ({ enabled: true, changed: 0, lastRunAt: at(2 * HOUR), intervalMs: HOUR, ...over });

describe('local AI task ranking', () => {
  it('puts a repo with many open issues ahead of memory and code', () => {
    const [top] = rankProject({ now, memory: memory({ changed: 5 }), repos: [repo({ fix: { open: 6 } })] });
    assert.equal(top.task, 'fix');
    assert.equal(top.intent, 'Solving GitHub issue');
    assert.equal(top.why, '6 open issues');
  });

  it('always solves open issues first, pass after pass, even with one issue', () => {
    const signals = { now, memory: memory({ changed: 15 }), repos: [repo({ fix: { open: 1, base: 10 }, sweep: { lastSweepAt: null } })] };
    assert.equal(rankProject(signals)[0].task, 'fix');
    // Just fixed one: other tasks take turns, issues do not step aside.
    const after = rankProject({ ...signals, lastTask: 'fix' });
    assert.equal(after[0].task, 'fix');
    assert.equal(after[0].score, rankProject(signals)[0].score);
    assert.equal(issuesWaiting(rankProjects([{ signals }])), true);
    // None left, or the daily limit reached: nothing makes the worker hurry.
    assert.equal(issuesWaiting(rankProjects([{ signals: { ...signals, repos: [repo({ fix: { open: 0 } })] } }])), false);
    assert.equal(issuesWaiting(rankProjects([{ signals: { ...signals, repos: [repo({ fix: { open: 2, today: 1 } })] } }])), false);
  });

  it('looks for no new problems while a repo has more open issues than it can soon solve', () => {
    const research = { enabled: true, lastAt: null, intervalMs: 24 * HOUR };
    const of = (fix) => Object.fromEntries(rankProject({ now, repos: [{ ...repo({ fix, sweep: { lastSweepAt: null } }), research }] }).map((c) => [c.task, c]));
    const long = of({ open: 11, base: 10, today: 30 });
    assert.deepEqual([long.sweep.score, long.sweep.why, long.research.score], [0, 'solving 11 open issues first', 0]);
    assert.deepEqual([long.fix.score, long.fix.why, long.fix.stuck], [0, '11 open issues · daily limit reached', true]);
    assert.ok(of({ open: 10, base: 10 }).sweep.score > 0);
    assert.ok(of({ enabled: false, open: 50 }).sweep.score > 0, 'nobody solves them here, so it goes on looking');
  });

  it('moves on from the task it did last on a project', () => {
    const signals = { now, memory: memory({ changed: 5 }), repos: [repo()] };
    assert.equal(rankProject(signals)[0].task, 'memory');
    const after = rankProject({ ...signals, lastTask: 'memory' });
    assert.equal(after[0].task, 'sweep');
    assert.equal(after.find((c) => c.task === 'memory').score, Math.round((20 + 4 * 5) * ROTATION));
  });

  it('skips a memory check when no note changed and the last one is recent', () => {
    const mem = rankProject({ now, memory: memory({ changed: 0, lastRunAt: at(3 * HOUR) }), repos: [] })[0];
    assert.equal(mem.score, 0);
    assert.equal(mem.why, 'nothing new');
    // A day without a check is worth one even with nothing new.
    assert.ok(rankProject({ now, memory: memory({ lastRunAt: at(30 * HOUR) }), repos: [] })[0].score > 0);
    assert.equal(rankProject({ now, memory: memory({ lastRunAt: null }) })[0].why, 'never checked');
    const empty = rankProject({ now, memory: memory({ total: 0, lastRunAt: null }) })[0];
    assert.deepEqual([empty.score, empty.why], [0, 'no notes yet']);
    // Never before its interval.
    assert.equal(rankProject({ now, memory: memory({ changed: 9, lastRunAt: at(HOUR / 2) }) })[0].score, 0);
  });

  it('stops fixing at the daily limit, which rises for a busy repo', () => {
    assert.equal(fixLimit(2, 1), 1);
    assert.equal(fixLimit(5, 1), 3);
    assert.equal(fixLimit(8, 4), 4);
    assert.equal(fixLimit(20, 10), 30);
    assert.equal(fixLimit(5, 10, 20), 30, 'does not fall while a long list gets shorter');
    assert.equal(fixLimit(19, 10), 10);
    const full = rankProject({ now, repos: [repo({ fix: { open: 2, today: 1 } })] }).find((c) => c.task === 'fix');
    assert.equal(full.score, 0);
    assert.match(full.why, /daily limit/);
    const busy = rankProject({ now, repos: [repo({ fix: { open: 6, today: 1 } })] }).find((c) => c.task === 'fix');
    assert.ok(busy.score > 0);
  });

  it('keeps the raised limit of a busy repo for the day while its list gets shorter', () => {
    assert.equal(fixLimit(5, 1, 0), 3);
    assert.equal(fixLimit(4, 1, 1), 3);
    assert.equal(fixLimit(3, 1, 2), 3);
    assert.equal(fixLimit(2, 1, 1), 1, 'was never a busy repo today');
  });

  it('goes on fixing a busy repo after its first fix of the day', () => {
    const fix = rankProject({ now, repos: [repo({ fix: { open: 4, today: 1, base: 1 } })] }).find((c) => c.task === 'fix');
    assert.ok(fix.score > 0);
    assert.equal(fix.stuck, undefined);
  });

  it('does not sweep a repo again before the GitHub interval', () => {
    const sweep = rankProject({ now, repos: [repo({ sweep: { lastSweepAt: at(HOUR / 4) } })] }).find((c) => c.task === 'sweep');
    assert.equal(sweep.score, 0);
    assert.equal(rankProject({ now, repos: [repo({ sweep: { lastSweepAt: null } })] })[0].why, 'never swept');
  });

  it('researches a repo once a day, and rotates away after it', () => {
    const research = { enabled: true, lastAt: null, intervalMs: 24 * HOUR };
    const r = { repo: 'acme/widget', research };
    assert.deepEqual(rankProject({ now, repos: [r] })[0], { task: 'research', repo: 'acme/widget', intent: 'Researching improvements', score: 55, why: 'never researched' });
    assert.equal(rankProject({ now, repos: [{ ...r, research: { ...research, lastAt: at(2 * HOUR) } }] })[0].score, 0);
    const both = { now, lastTask: 'research', repos: [{ ...repo(), research }] };
    assert.equal(rankProject(both)[0].task, 'sweep');
  });

  it('orders projects by their best task', () => {
    const order = rankProjects([
      { ws: { slug: 'quiet' }, signals: { now, memory: memory(), repos: [] } },
      { ws: { slug: 'busy' }, signals: { now, repos: [repo({ fix: { open: 9 } })] } },
      { ws: { slug: 'notes' }, signals: { now, memory: memory({ changed: 3 }), repos: [] } },
    ]).map((p) => p.ws.slug);
    assert.deepEqual(order, ['busy', 'notes', 'quiet']);
  });
});

describe('a task that failed on a project', () => {
  it('steps aside until its time, and lets the next task run', () => {
    const held = { [heldKey('fix', 'acme/widget')]: now + 5 * 60_000 };
    const signals = { now, held, repos: [repo({ fix: { open: 2, base: 10 } })] };
    const ranked = rankProject(signals);
    assert.equal(ranked[0].task, 'sweep');
    const fix = ranked.find((c) => c.task === 'fix');
    assert.deepEqual([fix.score, fix.why, fix.heldUntil], [0, 'did not work · trying again in 5 min', now + 5 * 60_000]);
    assert.equal(issuesWaiting([{ ranked }]), false);
    assert.equal(rankProject({ ...signals, now: now + 6 * 60_000 })[0].task, 'fix');
  });
});

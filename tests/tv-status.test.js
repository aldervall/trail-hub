import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { bannerState, beatsMissed, duration, foldLog, mergeEvents, nextCheckText, projectState, stripProject, todayItems } from '../public/js/tv-status.js';

const NOW = Date.parse('2026-12-28T12:00:00Z');
const MIN = 60_000;
const at = (ms) => new Date(NOW + ms).toISOString();
const line = (b) => `${b.word}${b.text ? `: ${b.text}` : ''}${b.time ? `, ${b.time}` : ''}`;
const show = (worker, more = {}) => bannerState({ worker, statusAt: NOW, now: NOW, ...more });
const recent = [{ at: at(-4 * MIN), kind: 'review', workspace: 'Trail', workspaceSlug: 'trail', title: 'acme/trail#48: 2 comment(s)' }];

describe('TV status banner', () => {
  it('says what the hub works on and for how long', () => {
    const current = { workspace: 'Small Hours', workspaceSlug: 'small-hours', phase: 'sweeping', task: 'fix', intent: 'Solving GitHub issue', number: 12, since: at(-48_000) };
    const b = show({ state: 'working', current });
    assert.equal(line(b), 'Working: Solving GitHub issue #12 in Small Hours, 48 s');
    assert.equal(b.kind, 'working');
    assert.equal(line(show({ state: 'working', current: { phase: 'reviewing', since: at(-5000) } })), 'Working: Reviewing PRs in another project, 5 s');
  });

  it('lets a live model call win over an older status', () => {
    const call = { task: 'Reviewing PR #7 · step 2/6', workspace: 'Trail', since: NOW - 3000 };
    assert.equal(line(show({ state: 'waiting', nextRunAt: at(MIN) }, { call })), 'Working: Reviewing PR #7 in Trail, 3 s');
    // Between two steps nothing runs; the answer from before the last call ended must not flash "Waiting".
    const between = { lastCall: call, endedAt: NOW - 1000, statusAt: NOW - 5000 };
    assert.equal(show({ state: 'waiting' }, between).kind, 'working');
    assert.equal(show({ state: 'waiting' }, { ...between, statusAt: NOW }).kind, 'waiting');
  });

  it('warns when a pass is unusually slow', () => {
    const b = show({ state: 'working', slow: true, current: { phase: 'request', workspace: 'Trail', since: at(-25 * MIN) } });
    assert.equal(b.warn, true);
    assert.match(b.detail, /longer than usual/);
  });

  it('counts down to the next check and says what finished last', () => {
    const b = show({ state: 'waiting', nextRunAt: at(11.4 * MIN), lastSuccessAt: at(-4 * MIN), recent });
    assert.equal(line(b), 'Waiting: next check in 12 min');
    assert.equal(b.detail, 'Last finished 4 min ago: Reviewed #48: 2 comment(s) in Trail');
    const quiet = show({ state: 'waiting', nextRunAt: at(MIN), lastSuccessAt: at(-2 * MIN), recent: [{ ...recent[0], at: at(-49 * 60 * MIN) }] });
    assert.match(quiet.detail, /^Last check 2 min ago\. Last result 2 days ago: /);
  });

  it('tells paused, failing and disconnected apart', () => {
    assert.equal(line(show({ state: 'paused', chatPaused: true })), 'Paused: AI is switched off');
    assert.equal(line(show({ state: 'paused', chatPaused: false })), 'Paused: all scheduled checks are off');
    const problem = { lane: 'github', count: 3, reason: 'The AI server did not answer', since: at(-MIN) };
    const failing = show({ state: 'problem', problem, lanes: { github: { nextRunAt: at(5 * MIN) } } });
    assert.equal(line(failing), 'Problem: the last 3 GitHub checks failed');
    assert.match(failing.detail, /^The AI server did not answer\. Next check in 5 min/);
    assert.match(show({ state: 'waiting', nextRunAt: at(MIN), problem: { ...problem, count: 1 } }).detail, /^Last GitHub check failed: The AI server/);
    const lost = show({ state: 'working' }, { downMs: 6000, heardMs: 50_000 });
    assert.equal(line(lost), 'No connection to the hub');
    assert.match(lost.detail, /50 s ago/);
    assert.equal(show({ state: 'waiting' }, { downMs: 2000 }).kind, 'waiting');
  });

  it('copes with a hub that lacks the new fields, or has not answered', () => {
    assert.equal(show({ running: true, current: { phase: 'curating', workspace: 'Trail' } }).kind, 'working');
    assert.equal(show({ running: false, chatPaused: true }).kind, 'paused');
    assert.equal(line(show({ running: false, nextCurationAt: at(3 * MIN) })), 'Waiting: next check in 3 min');
    assert.equal(show({}).text, 'no check is planned');
    assert.equal(show(null, { statusAt: 0 }).kind, 'unknown');
    assert.equal(show({ state: 'problem' }).kind, 'problem');
  });

  it('admits when the status is old or a check is overdue', () => {
    assert.match(show({ state: 'waiting' }, { statusAt: NOW - 3 * MIN }).detail, /Status is 3 min old/);
    assert.equal(nextCheckText(NOW - 1000, NOW), 'next check any moment');
    assert.equal(nextCheckText(NOW - 6 * MIN, NOW), 'next check is 6 min late');
  });
});

describe('TV helpers', () => {
  it('writes durations people read at a glance', () => {
    assert.deepEqual([0, 48_000, 60_000, 65 * MIN, 120 * MIN, 24 * 60 * MIN, 50 * 60 * MIN, NaN].map(duration), ['0 s', '48 s', '1 min', '1 h 5 min', '2 h', '1 day', '2 days', '0 s']);
  });

  it('calls a connection dead after three missed heartbeats, and never on a hub without them', () => {
    assert.equal(beatsMissed(15_000, 45_000), false);
    assert.equal(beatsMissed(15_000, 45_001), true);
    assert.equal(beatsMissed(0, 9e9), false);
  });

  it('cuts the project name as text, whatever characters it holds', () => {
    assert.equal(stripProject('Linked 2 memories in C++ (new', 'C++ (new', 'cpp'), 'Linked 2 memories');
    assert.equal(stripProject('Working on trail', 'Trail Hub', 'trail'), 'Working');
    assert.equal(stripProject('Begin again', 'gain'), 'Begin again');
  });

  it('sorts events by when they happened and keeps each once', () => {
    const ev = (id, ms) => ({ id, created_at: at(ms) });
    assert.deepEqual(mergeEvents([ev('b', -2000), ev('a', -1000)], [ev('a', -1000), ev('c', -3000)]).map((e) => e.id), ['a', 'b', 'c']);
  });

  it('folds the steps of one task, but not other tasks, files or failures', () => {
    const tool = (intent) => ({ ev: { tool: 'ai_tool', workspace_slug: 'a', meta: { intent } } });
    const call = (task, ok = true) => ({ call: { ok, task, workspace_slug: 'a' } });
    const fix = 'Solving GitHub issue #1';
    const rows = foldLog([call(`${fix} · step 3/6`), tool(fix), call(`${fix} · step 2/6`), tool(fix), tool(fix), tool('Reviewing PR #2'), call(fix, false), call('Improving GitHub code · a.js'), call('Improving GitHub code · b.js')]);
    assert.deepEqual(rows.map((r) => r.count), [2, 3, 1, 1, 1, 1]);
  });

  it('gives today as counts, a dash when the hub has none', () => {
    assert.deepEqual(todayItems({ today: { files: 41, autoApplied: 1, reviewed: 0, issues: 2, fixes: 1, merges: 0 } }).map((t) => `${t.value} ${t.label}`), ['41 files checked', '1 memory improved', '0 PRs reviewed', '2 issues opened', '1 fix', '0 merges']);
    assert.equal(todayItems(null)[0].value, null);
  });

  it('says why a waiting project does not get on with its issues', () => {
    const worker = { state: 'waiting', projects: [{ slug: 'games', state: 'waiting', reason: '55 open issues · daily limit reached' }] };
    assert.deepEqual(projectState('games', { worker }), { state: 'waiting', label: 'Waiting', reason: '55 open issues · daily limit reached' });
    assert.equal(projectState('games', { worker, busy: new Set(['games']) }).reason, '');
  });

  it('shows no counts of a day that is over', () => {
    const at = (iso) => Date.parse(iso);
    const w = { today: { date: '2026-12-27', files: 7 } };
    const value = (now, asked) => todayItems(w, at(now), at(asked))[0].value;
    assert.equal(value('2026-12-27T23:59:59Z', '2026-12-27T23:59:50Z'), 7);
    assert.equal(value('2026-12-28T00:00:01Z', '2026-12-27T23:59:50Z'), null); // not asked yet today
    assert.equal(value('2026-12-28T00:00:20Z', '2026-12-28T00:00:10Z'), 0); // asked today: the hub has counted nothing since
    assert.equal(todayItems({ today: { date: '', files: 7 } }, at('2026-12-28T00:00:00Z'))[0].value, 7);
  });

  it('names each project state in words', () => {
    const worker = { state: 'waiting', projects: [{ slug: 'a', state: 'attention', reason: 'GitHub did not answer' }, { slug: 'b', state: 'waiting' }] };
    assert.deepEqual(projectState('a', { worker }), { state: 'attention', label: 'Needs attention', reason: 'GitHub did not answer' });
    assert.equal(projectState('b', { worker }).label, 'Waiting');
    assert.equal(projectState('b', { worker, busy: new Set(['b']) }).label, 'Working');
    assert.equal(projectState('a', { worker, lost: true }).label, 'No contact');
    assert.equal(projectState('x', { worker: { current: { workspaceSlug: 'x' } } }).label, 'Working');
  });
});

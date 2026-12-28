import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { REASON, explainError, workerProblem, workerState, workerView } from '../src/ai-status.js';

const lane = (over = {}) => ({ enabled: true, failures: 0, reason: null, since: null, lastRunAt: null, lastSuccessAt: null, nextRunAt: null, ...over });

describe('AI worker status for people', () => {
  it('turns raw errors into one of a few plain reasons', () => {
    const all = 'All local chat endpoints failed — ';
    for (const [text, reason, down] of [
      [`${all}http://10.0.0.1/v1 (m): fetch failed`, REASON.server, true],
      [`issue #3: ${all}http://10.0.0.1/v1 (m): timeout after 120000ms`, REASON.server, true],
      [`${all}http://a (m): fetch failed; http://b (m): Local model did not return a JSON object (finish: stop, 9 chars, ends "x")`, REASON.answer, false],
      [`${all}http://a (m): engine crashed`, REASON.server, false],
      ['No AI endpoint is configured for github', REASON.server, true],
      ['src/a.js: Tool agent ran out of steps', REASON.answer, false],
      ['GitHub GET /repos/a/b/pulls → 502: Bad gateway', REASON.github, true],
      ['merge #3: GitHub PUT /repos/a/b/pulls/3/merge → 403: Resource not accessible', REASON.refused, false],
      ['GitHub GET /repos/a/b: did not answer (ECONNRESET)', REASON.github, true],
      ['GitHub GET /repos/a/b: rate limited until 2026-12-28T10:00:00.000Z', REASON.refused, true],
      ["Cannot read properties of undefined (reading 'x')", REASON.other, false],
    ]) assert.deepEqual(explainError(text, 'github'), { reason, down }, text);
    assert.equal(explainError('fetch failed', 'embeddings').reason, REASON.server);
  });

  it('ranks the states: working, paused, problem, waiting', () => {
    const lanes = { embeddings: lane(), memory: lane({ failures: 2, reason: REASON.server, since: 't1' }), github: lane({ failures: 1 }) };
    assert.equal(workerState({ working: true, paused: true, lanes }), 'working');
    assert.equal(workerState({ paused: true, lanes }), 'paused');
    assert.equal(workerState({ lanes }), 'problem');
    assert.equal(workerState({ lanes: { github: lane({ failures: 1 }) } }), 'waiting');
    assert.deepEqual(workerProblem(lanes), { lane: 'memory', count: 2, reason: REASON.server, since: 't1' });
    assert.equal(workerProblem({ memory: lane({ failures: 3, enabled: false }) }), null);
  });

  it('never shows a viewer another team\'s projects, titles or raw errors', () => {
    const work = (id, slug) => ({ workspace: slug, workspaceSlug: slug, workspaceId: id, phase: 'curating', task: 'memory', intent: 'Improving memory', repo: '', number: null, since: 't' });
    const status = {
      lanes: { memory: lane() },
      last: { errors: ['secret-project: boom'] },
      lastError: 'secret-project: boom',
      works: [work('1', 'mine'), work('2', 'secret-project')],
      current: work('2', 'secret-project'),
      recent: [
        { at: 't', kind: 'link', workspaceId: '2', workspace: 'S', workspaceSlug: 'secret-project', title: 'x' },
        { at: 't', kind: 'link', workspaceId: '1', workspace: 'Mine', workspaceSlug: 'mine', title: 'y' },
        { at: 't', kind: 'link', workspaceId: 'deleted', workspace: 'Old', workspaceSlug: 'mine', title: 'secret-project old title' },
      ],
      queue: [
        { workspaceId: '1', slug: 'mine', workspace: 'Mine' },
        { workspaceId: '2', slug: 'secret-project' },
        { workspaceId: 'deleted', slug: 'mine', workspace: 'secret-project before' },
      ],
      projects: [{ slug: 'mine' }, { slug: 'secret-project' }],
    };
    const mine = workerView(status, [{ id: '1', slug: 'mine' }]);
    assert.ok(!JSON.stringify(mine).includes('secret-project'), JSON.stringify(mine));
    assert.equal(mine.current.workspaceSlug, 'mine');
    assert.deepEqual(mine.recent, [{ at: 't', kind: 'link', workspace: 'Mine', workspaceSlug: 'mine', title: 'y' }]);
    assert.deepEqual(mine.queue, [{ slug: 'mine', workspace: 'Mine' }]);
    const stranger = workerView(status, []);
    assert.deepEqual(stranger.current, { phase: 'curating', since: 't' });
    assert.equal(workerView(null, []), null);
  });
});

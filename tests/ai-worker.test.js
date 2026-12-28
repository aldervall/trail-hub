import { afterEach, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../src/db.js';
import { createImprovementWorker } from '../src/curation.js';
import { createLearning } from '../src/memory.js';
import { indexLearnings } from '../src/embeddings.js';
import { setTargetEnabled } from '../src/local-llm.js';

const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (check, what, ms = 4000) => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(5)) if (await check()) return;
  assert.fail(`timed out: ${what}`);
};
const answer = (content) => json({ choices: [{ message: { content: typeof content === 'string' ? content : JSON.stringify(content) } }] });
const EMPTY = { suggestions: [], findings: [], learning: null };
const HAND_OFF = { summary: 's', can_fix: false, confidence: 0.2, handoff_reason: 'no', patches: [] };
const MINUTE = 60_000;

const workers = [];
afterEach(() => {
  for (const w of workers.splice(0)) w.stop();
});

/** A worker on an in-memory hub with projects One (repo a/one) and Two (repo a/two). */
function lab({ repos = ['one'], embed = false, sweep = true, chat = () => answer(EMPTY), embedder, client = {}, peers = [], db = openDatabase(':memory:'), liveHub = null } = {}) {
  const now = new Date().toISOString();
  if (!db.prepare('SELECT 1 FROM teams').get()) {
    db.prepare("INSERT INTO teams (id, slug, name, created_at) VALUES ('t', 't', 'T', ?)").run(now);
    for (const slug of ['one', 'two']) {
      db.prepare("INSERT INTO workspaces (id, team_id, slug, name, created_at, updated_at) VALUES (?, 't', ?, ?, ?, ?)").run(`w-${slug}`, slug, slug === 'one' ? 'One' : 'Two', now, now);
    }
    for (const slug of repos) {
      db.prepare(
        "INSERT INTO github_repos (workspace_id, installation_id, full_name, default_branch, enabled, review_prs, sweep, auto_fix, created_at) VALUES (?, '1', ?, 'main', 1, 1, ?, 1, ?)",
      ).run(`w-${slug}`, `a/${slug}`, sweep ? 1 : 0, now);
    }
  }
  const chats = [];
  const config = {
    github: { enabled: repos.length > 0, sweepFilesPerPass: 2, sweepIntervalMs: 60 * MINUTE, maxFixesPerDay: 10, publicUrl: 'http://hub.test' },
    web: {},
    ai: {
      localChat: { primary: { baseUrl: 'http://chat.test/v1', model: 'm' }, peers, timeoutMs: 2000, stream: false },
      embeddings: { enabled: embed, baseUrl: 'http://embed.test/v1', model: 'e', batchSize: 2, intervalMs: 5 * MINUTE, timeoutMs: 1000 },
      curation: { enabled: true, intervalMs: 60 * MINUTE, retryMs: 5 * MINUTE, continueMs: 1000 },
    },
  };
  const fetchImpl = async (url, init = {}) => {
    if (String(url).includes('embed.test')) {
      const { input } = JSON.parse(init.body);
      return embedder ? embedder(input) : json({ data: input.map((_, index) => ({ index, embedding: [1, 0] })) });
    }
    if (String(url).includes('chat.test')) {
      chats.push(init.body);
      return chat(init.body, config);
    }
    throw new Error(`unexpected ${url}`);
  };
  const github = new Proxy(client, {
    get: (t, k) => (k in t ? t[k] : k === 'then' ? undefined : async () => (/^(list|getTree|getPullFiles)/.test(String(k)) ? [] : null)),
  });
  const worker = createImprovementWorker(db, config, { fetchImpl, githubClient: github, liveHub });
  workers.push(worker);
  const note = (slug, title) => createLearning(db, `w-${slug}`, { id: null, display_name: 't' }, { title, body: `All about ${title}, long enough to be a real note`, status: 'active', scope: 'team' });
  const ws = (slug) => db.prepare('SELECT id, slug, name FROM workspaces WHERE slug = ?').get(slug);
  const minutesTo = (iso) => (Date.parse(iso) - Date.now()) / MINUTE;
  return { db, config, chats, worker, note, ws, fetchImpl, minutesTo };
}

const issue = (repo, number = 7) => ({ number, title: `Bug in ${repo}`, body: 'broken', state: 'open', labels: [{ name: 'trail-local-ai' }] });
const withIssues = (...names) => ({ listIssues: async (i, repo, { state } = {}) => (state !== 'all' && names.includes(repo) ? [7, 8, 9, 10, 11].slice(0, repo === 'a/one' ? 1 : 5).map((n) => issue(repo, n)) : []), getIssue: async (i, repo, n) => issue(repo, n) });
const down = () => json({ error: { message: 'HTTP 503 Service Unavailable' } }, 503);

describe('AI worker: failures per kind of work', () => {
  it('an embeddings success does not hide that memory checks fail', async () => {
    const x = lab({ repos: [], embed: true, chat: down });
    x.note('one', 'alpha');
    await x.worker.runOnce({ ranked: true });
    let s = x.worker.status();
    assert.equal(s.lanes.memory.failures, 1);
    assert.equal(s.lanes.memory.reason, 'The AI server did not answer');
    assert.equal(s.lanes.embeddings.failures, 0);
    assert.ok(s.lanes.embeddings.lastSuccessAt);
    assert.equal(s.lanes.memory.lastSuccessAt, null);
    await x.worker.runOnce({ curation: false, github: false, ranked: true });
    s = x.worker.status();
    assert.equal(s.lanes.memory.failures, 1);
    assert.equal(s.consecutiveFailures, 1);
    assert.equal(s.problem.lane, 'memory');
    assert.equal(s.state, 'waiting');
    await x.worker.runOnce({ embeddings: false, ranked: true });
    s = x.worker.status();
    assert.equal(s.lanes.memory.failures, 2, 'a check the server never answered is tried again when the lane is due');
    assert.equal(s.state, 'problem');
  });

  it('a pass while the AI is off is neither a success nor a failure', async () => {
    const x = lab({ sweep: false, chat: down });
    x.note('one', 'alpha');
    await x.worker.runOnce({ ranked: true });
    const before = x.worker.status().lanes;
    setTargetEnabled(x.config, 'all', false);
    await x.worker.runOnce({ ranked: true });
    const s = x.worker.status();
    assert.equal(before.memory.failures, 1);
    assert.equal(s.lanes.memory.failures, 1);
    assert.equal(s.lanes.memory.lastRunAt, before.memory.lastRunAt);
    assert.equal(s.lastSuccessAt, null);
    assert.equal(s.state, 'paused');
    assert.equal(s.lanes.memory.enabled, false);
  });

  it('a lane backs off alone when the AI server is down', async () => {
    const x = lab({ repos: [], embed: true, chat: down });
    x.note('one', 'alpha');
    x.worker.start();
    await until(() => x.worker.status().lanes.memory.nextRunAt, 'first pass');
    const { lanes } = x.worker.status();
    assert.ok(x.minutesTo(lanes.memory.nextRunAt) > 64, 'interval plus backoff');
    assert.ok(x.minutesTo(lanes.embeddings.nextRunAt) < 5.1, 'embeddings keep their own time');
  });

  it('switching the AI off in the middle of a task is not a failure', async () => {
    const x = lab({
      repos: [],
      chat: (body, config) => {
        setTargetEnabled(config, 'all', false);
        throw Object.assign(new Error('aborted'), { name: 'AbortError' });
      },
    });
    x.note('one', 'alpha');
    x.note('two', 'beta');
    const r = await x.worker.runOnce({ ranked: true });
    assert.deepEqual(r.errors, []);
    assert.equal(x.chats.length, 1);
    assert.equal(x.worker.status().lanes.memory.failures, 0);
    assert.equal(x.worker.status().lanes.memory.lastSuccessAt, null);
  });
});

describe('AI worker: one failing project', () => {
  const picky = (body) => (body.includes('Bug in a/one') ? answer('sorry, no idea') : answer(body.includes('Bug in') ? HAND_OFF : EMPTY));

  it('is skipped for a while, gets its next task, and does not hold the others back', async () => {
    const x = lab({ repos: ['one', 'two'], chat: picky, client: withIssues('a/one', 'a/two') });
    const first = await x.worker.runOnce({ embeddings: false, ranked: true });
    assert.equal(first.errors.length, 1);
    assert.equal(first.ranked.issuesLeft, true, 'the other project still has issues');
    let s = x.worker.status();
    assert.equal(s.lanes.github.failures, 0, 'the other project worked, so GitHub work is fine');
    assert.deepEqual(s.projects.map((p) => [p.slug, p.state]).sort(), [['one', 'attention'], ['two', 'waiting']]);
    assert.equal(s.projects.find((p) => p.slug === 'one').reason, 'The AI gave an answer that could not be used');
    const row = s.queue.find((q) => q.slug === 'one');
    assert.equal(row.task, 'sweep');
    assert.match(row.next.find((n) => n.task === 'fix').why, /^did not work · trying again in \d+ min$/);

    x.chats.length = 0;
    const second = await x.worker.runOnce({ embeddings: false, ranked: true });
    assert.ok(!x.chats.some((b) => b.includes('Bug in a/one')), 'the failing fix is not tried again at once');
    assert.ok(second.ranked.ran.some((r) => r.workspace === 'one' && r.task === 'sweep'));
    assert.ok(second.ranked.ran.some((r) => r.workspace === 'two' && r.task === 'fix'));
  });

  it('keeps the quick follow-up on open issues for the others', async () => {
    const x = lab({ repos: ['one', 'two'], chat: picky, client: withIssues('a/one', 'a/two') });
    x.worker.start();
    await until(() => x.worker.status().schedules.github.nextRunAt, 'first pass');
    assert.ok(x.minutesTo(x.worker.status().schedules.github.nextRunAt) < 0.1);
  });

  it('comes back to a failed fix when its wait is over, not after the whole interval and not at once', async () => {
    const x = lab({ chat: picky, client: withIssues('a/one') });
    x.worker.start();
    await until(() => x.worker.status().schedules.github.nextRunAt, 'first pass');
    const wait = x.minutesTo(x.worker.status().schedules.github.nextRunAt);
    assert.ok(wait > 4 && wait < 5.1, `${wait} min`);
  });

  const pull = (n) => ({ number: n, state: 'open', title: 'PRMARK', head: { sha: `h${n}`, ref: 'f' }, base: { ref: 'main' } });
  const withPulls = (names) => ({
    listOpenPulls: async (i, repo) => (names.includes(repo) ? [pull(1)] : []),
    getPull: async (i, repo, n) => pull(n),
    getPullFiles: async () => [{ filename: 'a.js', status: 'modified', patch: '@@ -1 +1 @@\n-a\n+b' }],
  });
  const timeout = () => {
    throw Object.assign(new Error('aborted'), { name: 'AbortError' });
  };

  it('solves issues although every review times out', async () => {
    const x = lab({
      repos: ['one', 'two'],
      sweep: false,
      chat: (b) => (b.includes('PRMARK') ? timeout() : answer(HAND_OFF)),
      client: { ...withIssues('a/one', 'a/two'), ...withPulls(['a/one', 'a/two']) },
    });
    const r = await x.worker.runOnce({ embeddings: false, curation: false, ranked: true });
    assert.deepEqual(r.ranked.ran.map((t) => t.workspace).sort(), ['one', 'two']);
    const s = x.worker.status();
    assert.equal(s.lanes.github.failures, 0);
    assert.ok(s.projects.every((p) => p.state === 'attention'));
  });

  it('gives the project after two that always time out its turn in the next pass', async () => {
    const x = lab({ repos: [], chat: (b) => (/alpha|beta/.test(b) ? timeout() : answer(EMPTY)) });
    x.db.prepare("INSERT INTO workspaces (id, team_id, slug, name, created_at, updated_at) VALUES ('w-three', 't', 'three', 'Three', '', '')").run();
    for (const t of ['alpha lynx', 'alpha zebra']) x.note('one', t);
    for (const t of ['beta coffee', 'beta harbor']) x.note('two', t);
    x.note('three', 'gamma');
    await x.worker.runOnce({ embeddings: false, ranked: true });
    assert.equal(x.chats.length, 2, 'a server that is gone is not asked once per project');
    assert.equal(x.worker.status().lanes.memory.failures, 1);
    const second = await x.worker.runOnce({ embeddings: false, ranked: true });
    assert.equal(second.ranked.ran[0]?.workspace, 'three');
    assert.equal(x.worker.status().lanes.memory.failures, 0);
  });

  it('knows whether the AI server answered another call in this pass', async () => {
    const seen = [];
    const x = lab({ sweep: false, chat: (b) => (b.includes('PRMARK') ? timeout() : answer(HAND_OFF)), client: { ...withIssues('a/one'), ...withPulls(['a/one']) } });
    const { runTask, runWorkspace } = x.worker.reviewer;
    x.worker.reviewer.runWorkspace = async (...args) => {
      const r = await runWorkspace(...args);
      seen.push(x.worker.serverAnswered());
      return r;
    };
    x.worker.reviewer.runTask = async (...args) => {
      const r = await runTask(...args);
      seen.push(x.worker.serverAnswered());
      return r;
    };
    await x.worker.runOnce({ embeddings: false, curation: false, ranked: true });
    assert.deepEqual(seen.slice(0, 2), [false, true]);
    assert.equal(x.worker.serverAnswered(), false, 'only inside a pass');
  });

  it('backs the lane off when the server is down for everyone, without blaming the projects', async () => {
    const x = lab({ repos: ['one', 'two'], chat: down, client: withIssues('a/one', 'a/two') });
    x.worker.start();
    await until(() => x.worker.status().schedules.github.nextRunAt, 'first pass');
    const s = x.worker.status();
    assert.ok(x.minutesTo(s.schedules.github.nextRunAt) > 64);
    assert.equal(s.lanes.github.failures, 1);
    assert.ok(s.projects.every((p) => p.state === 'waiting'));
  });
});

describe('AI worker: waking up', () => {
  it('starts waiting work soon when the AI is switched on again', async () => {
    const x = lab();
    x.note('one', 'alpha');
    setTargetEnabled(x.config, 'all', false);
    x.worker.start();
    await until(() => x.worker.status().nextRunAt, 'first pass');
    assert.equal(x.worker.status().schedules.memory.lastRunAt, null, 'a pass that did nothing is not a run');
    assert.equal(x.chats.length, 0);
    await x.worker.summon({ repo: 'a/one', number: 3, request: 'please', by: 'n' });
    setTargetEnabled(x.config, 'all', true);
    x.worker.wake();
    await until(() => x.chats.length > 0, 'work after switching on');
  });

  it('goes on with GitHub work after a webhook review that ended because the AI was switched off', async () => {
    let first = true;
    const x = lab({
      sweep: false,
      chat: (b, config) => {
        first = false;
        setTargetEnabled(config, 'all', false);
        throw Object.assign(new Error('aborted'), { name: 'AbortError' });
      },
      client: {
        getPull: async (i, r, n) => ({ number: n, state: 'open', title: 'PR', head: { sha: 'h', ref: 'f' }, base: { ref: 'main' } }),
        getPullFiles: async () => [{ filename: 'a.js', status: 'modified', patch: '@@ -1 +1 @@\n-a\n+b' }],
      },
    });
    x.worker.start();
    await until(() => x.worker.status().schedules.github.nextRunAt, 'first pass');
    x.worker.enqueuePull('a/one', 1);
    await until(() => !first && x.worker.status().state !== 'working', 'review ended');
    setTargetEnabled(x.config, 'all', true);
    x.worker.wake();
    assert.ok(x.minutesTo(x.worker.status().schedules.github.nextRunAt) < 0.1);
  });

  it('switching a model on does not postpone the next check', async () => {
    const x = lab({ client: withIssues('a/one'), chat: (b) => answer(b.includes('Bug in') ? HAND_OFF : EMPTY) });
    x.worker.start();
    await until(() => x.worker.status().schedules.github.nextRunAt, 'first pass');
    const next = x.worker.status().schedules.github.nextRunAt;
    x.worker.wake();
    assert.ok(x.worker.status().schedules.github.nextRunAt <= next);
  });

  it('holds a GitHub check asked for while one is running', async () => {
    const x = lab({ client: { listOpenPulls: async () => (await sleep(150), []) } });
    x.worker.start();
    await until(() => x.worker.status().state === 'working', 'pass started');
    assert.equal(x.worker.githubSoon(), true);
    await until(() => x.worker.status().state !== 'working' && x.worker.status().nextRunAt, 'pass ended');
    assert.ok(x.minutesTo(x.worker.status().schedules.github.nextRunAt) < 0.1);
  });

  it('reviews a pull request that arrives during a review-only pass, without looping', async () => {
    const seen = [];
    let listed = 0;
    const x = lab({ sweep: false, client: { listOpenPulls: async () => (listed++, []), getPull: async (i, r, n) => (seen.push(n), await sleep(80), { state: 'closed' }) } });
    x.worker.start();
    await until(() => x.worker.status().nextRunAt, 'first pass');
    x.worker.enqueuePull('a/one', 1);
    await until(() => seen.includes(1), 'first review');
    x.worker.enqueuePull('a/one', 2);
    await until(() => seen.includes(2), 'second review', 1500);
    await sleep(150);
    const calls = listed;
    await sleep(150);
    assert.equal(listed, calls, 'no pass keeps running');
  });

  it('does not loop on a pull request it cannot reach', async () => {
    let tries = 0;
    const x = lab({ sweep: false, client: { listOpenPulls: async () => { tries += 1; throw new Error('GitHub GET /pulls → 500: oops'); } } });
    x.worker.start();
    await until(() => x.worker.status().nextRunAt, 'first pass');
    x.worker.enqueuePull('a/one', 1);
    await sleep(300);
    assert.ok(tries <= 4, `${tries} tries`);
  });
});

describe('AI worker: @AI-vall requests', () => {
  it('does requests that arrive during a request run, and keeps a follow-up as its own', async () => {
    const x = lab({ sweep: false, client: { getIssue: async (i, r, n) => ({ number: n, title: `t${n}`, body: 'b', labels: [] }) }, chat: async () => (await sleep(80), answer(HAND_OFF)) });
    const rows = () => x.db.prepare('SELECT number, status, request FROM ai_requests ORDER BY rowid').all().map((r) => ({ ...r }));
    x.worker.start();
    await until(() => x.worker.status().nextRunAt, 'first pass');
    await x.worker.summon({ repo: 'a/one', number: 1, request: 'first', by: 'n' });
    await until(() => rows()[0].status === 'working', 'first request started');
    await x.worker.summon({ repo: 'a/one', number: 2, request: 'second', by: 'n' });
    await x.worker.summon({ repo: 'a/one', number: 1, request: 'FOLLOW-UP', by: 'n' });
    assert.deepEqual(rows().map((r) => [r.number, r.request]), [[1, 'first'], [2, 'second'], [1, 'FOLLOW-UP']]);
    await until(() => rows().every((r) => r.status === 'handed_off'), 'all three done');
    assert.ok(x.chats.some((b) => b.includes('FOLLOW-UP')));
  });

  it('leaves requests waiting, without looping, while the AI for GitHub is off', async () => {
    const x = lab({ sweep: false });
    x.worker.start();
    await until(() => x.worker.status().nextRunAt, 'first pass');
    setTargetEnabled(x.config, 'all', false);
    await x.worker.summon({ repo: 'a/one', number: 1, request: 'first', by: 'n' });
    const { runs } = x.worker.status();
    await sleep(100);
    assert.ok(x.worker.status().runs - runs <= 1);
    assert.equal(x.db.prepare('SELECT status FROM ai_requests').get().status, 'queued');
  });
});

describe('AI worker: what the screens show', () => {
  it('"Up next" keeps both kinds of work after a pass of one kind', async () => {
    const x = lab();
    x.note('one', 'alpha');
    x.note('two', 'beta');
    const tasks = () => Object.fromEntries(x.worker.status().queue.map((q) => [q.slug, [q.task, ...q.next.map((n) => n.task)].sort()]));
    await x.worker.runOnce({ ranked: true });
    const all = tasks();
    assert.ok(all.one.includes('memory') && all.one.includes('sweep') && all.two.includes('memory'));
    await x.worker.runOnce({ embeddings: false, curation: false, ranked: true });
    assert.deepEqual(tasks(), all);
    await x.worker.runOnce({ embeddings: false, github: false, ranked: true });
    assert.deepEqual(tasks(), all);
  });

  it('says what it is doing in every phase, with the repo and number where known', async () => {
    const seen = [];
    const look = () => seen.push(x.worker.status().current);
    const x = lab({
      embed: true,
      embedder: (input) => (look(), json({ data: input.map((_, index) => ({ index, embedding: [1, 0] })) })),
      chat: (b) => (look(), answer(b.includes('Bug in') ? HAND_OFF : EMPTY)),
      client: { ...withIssues('a/one'), listOpenPulls: async () => (look(), []), getPull: async () => (look(), null), listIssues: async (i, repo, { state } = {}) => (look(), state === 'all' ? [] : [issue(repo)]) },
    });
    x.note('two', 'beta');
    x.db.prepare("INSERT INTO github_findings (id, workspace_id, repo, kind, ref, status, github_url, source_hash, created_at, updated_at) VALUES ('f', 'w-one', 'a/one', 'issue_fix', 'issue#1', 'posted', 'https://github.com/a/one/pull/9', 'h', '2020', '2020')").run();
    await x.worker.runOnce({ ranked: true });
    assert.ok(seen.every((c) => c?.phase && c.intent && c.task && c.since), JSON.stringify(seen.find((c) => !c?.intent)));
    const phases = new Set(seen.map((c) => c.phase));
    for (const phase of ['embedding', 'reviewing', 'ranking', 'sweeping', 'curating', 'merging']) assert.ok(phases.has(phase), `${phase} in ${[...phases]}`);
    const fix = seen.find((c) => c.task === 'fix' && c.number);
    assert.deepEqual([fix.repo, fix.number, fix.workspaceSlug, fix.intent], ['a/one', 7, 'one', 'Solving GitHub issue']);
    assert.equal(x.worker.status().current, null);
  });

  it('shares one run between two clicks, and with a pass on the same project', async () => {
    const x = lab({ repos: [], chat: async () => (await sleep(60), answer(EMPTY)) });
    x.note('one', 'alpha');
    const [a, b] = await Promise.all([x.worker.runWorkspace(x.ws('one')), x.worker.runWorkspace(x.ws('one'))]);
    assert.equal(x.chats.length, 1);
    assert.equal(a.curation.inspected, b.curation.inspected);
    x.chats.length = 0;
    await Promise.all([x.worker.runWorkspace(x.ws('one')), x.worker.runOnce({ embeddings: false })]);
    assert.equal(x.chats.length, 1);
  });

  it('a "Run now" that ends does not wipe what the running pass is doing', async () => {
    const x = lab({ repos: [], chat: async (b) => (await sleep(b.includes('alpha') ? 40 : 200), answer(EMPTY)) });
    x.note('one', 'alpha');
    x.note('two', 'beta');
    x.db.prepare("INSERT INTO project_ai_tasks (workspace_id, task, last_run_at) VALUES ('w-one', 'memory', ?)").run(new Date().toISOString());
    const pass = x.worker.runOnce({ ranked: true });
    await until(() => x.chats.length === 1, 'pass at work on Two');
    await x.worker.runWorkspace(x.ws('one'));
    assert.equal(x.worker.status().current?.workspaceSlug, 'two');
    await pass;
    assert.equal(x.worker.status().current, null);
  });

  it('warns when a pass makes no progress for longer than a model call may take', async () => {
    let done;
    const x = lab({ repos: [], chat: () => new Promise((r) => (done = () => r(answer(EMPTY)))) });
    x.note('one', 'alpha');
    const pass = x.worker.runOnce({ ranked: true });
    await until(() => done, 'the model is asked');
    assert.equal(x.worker.status().slow, false);
    mock.timers.enable({ apis: ['Date'], now: Date.now() + 18 * MINUTE });
    try {
      assert.equal(x.worker.status().slow, true);
      assert.equal(x.worker.status().state, 'working');
    } finally {
      mock.timers.reset();
    }
    done();
    await pass;
    assert.equal(x.worker.status().slow, false);
  });

  it("keeps today's numbers and the recent list over a restart", async () => {
    const chat = (b) => {
      const id = b.match(/id=([0-9a-f-]{36})/)?.[1];
      return answer({ suggestions: [{ kind: 'sharpen', learning_id: id, title: 'Alpha, clear', body: 'Clearer body text', rationale: 'r', confidence: 0.9 }] });
    };
    const x = lab({ repos: [], chat });
    x.note('one', 'alpha');
    await x.worker.runOnce({ ranked: true });
    const again = lab({ repos: [], db: x.db }).worker.status();
    assert.equal(again.today.autoApplied, 1);
    assert.equal(again.today.inspected, 1);
    assert.deepEqual(again.recent.map((r) => [r.kind, r.workspaceSlug, r.title]), [['sharpen', 'one', 'Alpha, clear']]);
    // Yesterday's numbers do not count as today's.
    const saved = x.db.prepare("SELECT value_json FROM ai_worker_state WHERE id = 'today'").get();
    x.db.prepare("UPDATE ai_worker_state SET value_json = ? WHERE id = 'today'").run(JSON.stringify({ ...JSON.parse(saved.value_json), date: '2020-01-01' }));
    assert.equal(lab({ repos: [], db: x.db }).worker.status().today.autoApplied, 0);
  });
});

describe('indexing notes the embedder rejects', () => {
  const ok = (input) => json({ data: input.map((_, index) => ({ index, embedding: [1, 0] })) });

  it('indexes the rest and returns true counts', async () => {
    const x = lab({ repos: [], embed: true, embedder: (input) => (input.some((t) => t.includes('POISON')) ? json({ error: { message: 'bad input' } }, 400) : ok(input)) });
    for (const t of ['a1', 'a2', 'a3', 'POISON', 'b1', 'b2', 'b3', 'b4']) x.note('one', t);
    const r = await indexLearnings(x.db, x.config, { workspaceId: 'w-one', fetchImpl: x.fetchImpl });
    assert.equal(r.indexed, 7);
    assert.equal(r.ids.length, 7);
    assert.equal(r.failed, 1);
    assert.match(r.error, /bad input/);
    assert.equal(x.db.prepare('SELECT COUNT(*) AS c FROM learning_embeddings').get().c, 7);
    // One bad note is the project's problem, not the server's.
    await x.worker.runOnce({ curation: false, github: false });
    const s = x.worker.status();
    assert.equal(s.lanes.embeddings.failures, 0);
    assert.equal(s.projects.find((p) => p.slug === 'one').state, 'attention');
  });

  it('stops early when the server is gone, and keeps what was done', async () => {
    let calls = 0;
    const x = lab({ repos: [], embed: true, embedder: (input) => { calls += 1; if (calls > 1) throw new TypeError('fetch failed'); return ok(input); } });
    for (const t of ['lynx', 'zebra', 'coffee', 'harbor', 'violin', 'glacier', 'pepper', 'saddle']) x.note('one', t);
    const r = await indexLearnings(x.db, x.config, { workspaceId: 'w-one', fetchImpl: x.fetchImpl });
    assert.equal(calls, 2);
    assert.equal(r.indexed, 2);
    assert.equal(r.unreachable, true);
    await x.worker.runOnce({ curation: false, github: false });
    assert.equal(x.worker.status().lanes.embeddings.failures, 1);
    assert.equal(x.worker.status().lanes.embeddings.reason, 'The AI server did not answer');
  });
});

describe('AI worker: issues that must wait', () => {
  it('says on the project that its issues wait for the daily limit', async () => {
    const x = lab({ sweep: false, client: withIssues('a/one'), chat: () => answer(HAND_OFF) });
    x.config.github.maxFixesPerDay = 1;
    const now = new Date().toISOString();
    x.db.prepare("INSERT INTO github_findings (id, workspace_id, repo, kind, ref, title, body, status, source_hash, created_at, updated_at) VALUES ('f', 'w-one', 'a/one', 'issue_fix', 'issue#1', 't', 'b', 'posted', 'h', ?, ?)").run(now, now);
    await x.worker.runOnce({ curation: false, ranked: true });
    const project = x.worker.status().projects.find((p) => p.slug === 'one');
    assert.deepEqual([project.state, project.reason], ['waiting', '1 open issue · daily limit reached']);
  });
});

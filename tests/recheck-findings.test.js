import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../src/db.js';
import { loadConfig } from '../src/config.js';
import { createGitHubReviewer, needsPerson } from '../src/github-review.js';
import { createApp } from '../src/server.js';
import { rankProject } from '../src/ai-priority.js';

const ws = { id: 'w1', slug: 'w', name: 'W' };

describe('checking uncertain findings again', () => {
  let dir;
  let db;
  let config;
  let issues;
  let pulls;
  let files;
  let answer; // what the model says, or an Error
  let prompts;
  let reviewer;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'trail-recheck-'));
    db = openDatabase(join(dir, 'hub.sqlite'));
    const ts = new Date().toISOString();
    db.prepare("INSERT INTO teams (id, slug, name, created_at) VALUES ('t1', 't', 'T', ?)").run(ts);
    db.prepare("INSERT INTO workspaces (id, team_id, slug, name, created_at, updated_at) VALUES ('w1', 't1', 'w', 'W', ?, ?)").run(ts, ts);
    db.prepare(
      `INSERT INTO github_repos (workspace_id, full_name, installation_id, default_branch, enabled, review_prs, sweep, created_at)
       VALUES ('w1', 'acme/w', '1', 'main', 1, 0, 1, ?)`,
    ).run(ts);
    issues = [];
    pulls = {};
    prompts = [];
    files = { 'a.js': Array.from({ length: 400 }, (_, i) => `const line${i + 1} = ${i + 1};`).join('\n') };
    const client = {
      listIssues: async (i, r, { state }) => issues.filter((x) => state === 'all' || x.state === state),
      createIssue: async (i, r, f) => {
        const issue = { number: issues.length + 1, state: 'open', html_url: `https://github.test/acme/w/issues/${issues.length + 1}`, ...f };
        issues.push(issue);
        return issue;
      },
      changedSince: async () => false,
      getPull: async (i, r, number) => pulls[number],
      getFile: async (i, r, path) => (files[path] ? { path, text: files[path] } : null),
    };
    config = loadConfig({ DATA_DIR: dir, LOCAL_LLM_PRIMARY_URL: 'http://llm.test/v1', LOCAL_LLM_PRIMARY_MODEL: 'm', LOCAL_LLM_STREAM: '0' });
    const fetchImpl = async (url, init = {}) => {
      if (!String(url).includes('/chat/completions')) return new Response('{}', { status: 404 });
      prompts.push(JSON.parse(init.body).messages.map((m) => m.content).join('\n'));
      if (answer instanceof Error) throw answer;
      const content = typeof answer === 'string' ? answer : JSON.stringify({ checks: answer });
      return new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content } }] }), { status: 200, headers: { 'content-type': 'application/json' } });
    };
    reviewer = createGitHubReviewer(db, config, { client, fetchImpl });
  });
  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const add = (id, { kind = 'sweep', ref = 'main', severity = 'low', confidence = 0.6, path = 'a.js', line = 200, extra = {} } = {}) =>
    db
      .prepare(
        `INSERT INTO github_findings (id, workspace_id, repo, kind, ref, path, line, severity, title, body, confidence, status, source_hash, extra_json, created_at, updated_at)
         VALUES (?, 'w1', 'acme/w', ?, ?, ?, ?, ?, ?, 'why', ?, 'pending', ?, ?, ?, '')`,
      )
      .run(id, kind, ref, path, line, severity, id, confidence, `h-${id}`, JSON.stringify(extra), new Date().toISOString());
  const row = (id) => db.prepare('SELECT * FROM github_findings WHERE id = ?').get(id);
  const repoRow = () => db.prepare('SELECT * FROM github_repos').get();
  const recheck = () => reviewer.runTask(ws, 'recheck', 'acme/w');
  const merge = () => reviewer.runTask(ws, 'merge', 'acme/w');
  const waiting = async () => (await reviewer.signals(ws))[0].recheck.waiting;

  it('opens an issue for a real one and sets a wrong one aside, in one model call per file', async () => {
    add('real one');
    add('wrong one', { line: 300, confidence: 0.5 });
    answer = [
      { id: 1, verdict: 'real', line: 210, reason: 'fails on null', confidence: 0.9 },
      { id: 2, verdict: 'wrong', reason: 'handled above', confidence: 0.95 },
    ];
    assert.equal(await waiting(), 2);
    assert.deepEqual((await recheck()).errors, []);
    assert.equal(prompts.length, 1);
    assert.match(prompts[0], /200: const line200/, 'shows the code around the finding, not the top of the file');
    assert.equal(await waiting(), 0);
    assert.equal(row('wrong one').status, 'rejected');
    assert.equal(JSON.parse(row('wrong one').extra_json).reason, 'handled above');
    assert.equal(row('real one').line, 210);
    assert.deepEqual((await merge()).errors, []);
    assert.deepEqual(issues.map((i) => i.title), ['[local AI] real one']);
  });

  it('leaves only a serious one it cannot settle to a person, and never opens it by itself', async () => {
    add('grave', { severity: 'high', confidence: 0.7 });
    add('small', { line: 300 });
    answer = [
      { id: 1, verdict: 'real', reason: 'maybe', confidence: 0.6 },
      { id: 2, verdict: 'unsure', reason: 'cannot tell', confidence: 0.9 },
    ];
    await recheck();
    await merge();
    assert.equal(issues.length, 0);
    assert.equal(row('small').status, 'rejected');
    assert.equal(row('grave').status, 'pending');
    assert.equal(needsPerson(config.github, repoRow(), row('grave')), true);
    assert.equal(await waiting(), 0, 'not asked again');
  });

  it('waits for an open PR, drops a finding whose PR was never merged, and checks a merged one', async () => {
    pulls = { 1: { state: 'open' }, 2: { state: 'closed', merged: false }, 3: { state: 'closed', merged: true } };
    for (const n of [1, 2, 3]) add(`pr ${n}`, { kind: 'pr_review', ref: `pr#${n}@abc`, confidence: 0.85, line: n * 100 });
    answer = [{ id: 1, verdict: 'real', reason: 'still there', confidence: 0.9 }];
    await recheck();
    assert.equal(row('pr 1').status, 'pending');
    assert.equal(row('pr 2').status, 'outdated');
    assert.equal(await waiting(), 0, 'the open PR is not looked at again at once');
    await merge();
    assert.deepEqual(issues.map((i) => i.title), ['[local AI] pr 3']);
  });

  it('drops findings on a file that is gone and improvements without a source, without asking the model', async () => {
    add('gone', { path: 'gone.js' });
    add('no source', { kind: 'research', confidence: 0.9 });
    await recheck();
    assert.equal(row('gone').status, 'outdated');
    assert.equal(row('no source').status, 'outdated');
    assert.equal(prompts.length, 0);
  });

  it('gives up on one the model never answers for, but not because the model is down', async () => {
    add('mute');
    answer = [];
    await recheck();
    await recheck();
    assert.equal(row('mute').status, 'pending');
    await recheck();
    assert.equal(row('mute').status, 'rejected');

    add('later');
    answer = new Error('connect refused');
    for (let i = 0; i < 4; i += 1) assert.equal((await recheck()).errors.length, 1);
    assert.equal(row('later').status, 'pending');
    assert.equal(JSON.parse(row('later').extra_json).tries, undefined);
  });

  it('leaves everything to a person when sweeps are off', async () => {
    add('x');
    db.prepare('UPDATE github_repos SET sweep = 0').run();
    assert.equal(await waiting(), 0);
    await recheck();
    assert.equal(prompts.length, 0);
    assert.equal(needsPerson(config.github, repoRow(), row('x')), true);
  });

  it('ranks below solving issues and above the next sweep, taking turns', () => {
    const repos = [{ repo: 'acme/w', recheck: { enabled: true, waiting: 3 }, sweep: { enabled: true, lastSweepAt: null, intervalMs: 1 }, fix: { enabled: true, open: 1, today: 0, base: 1 } }];
    assert.deepEqual(rankProject({ repos }).map((c) => c.task), ['fix', 'recheck', 'sweep']);
    repos[0].fix.open = 0;
    assert.equal(rankProject({ repos, lastTask: 'recheck' })[0].task, 'sweep');
  });
});

describe('the findings list', () => {
  it('splits what needs a person from what the AI will get to, and can open one the AI set aside', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'trail-findings-'));
    const app = createApp({ ...loadConfig({ DATA_DIR: dir }), port: 0, host: '127.0.0.1', cookieSecure: false, sessionSecret: 'test-secret' });
    try {
      await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
      const base = `http://127.0.0.1:${app.server.address().port}/api/v1`;
      const setup = await fetch(`${base}/auth/setup`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: 'niklas', password: 'supersecretpassword', workspace_name: 'Widget' }),
      });
      const headers = { cookie: setup.headers.get('set-cookie').split(';')[0] };
      const { workspace } = await setup.json();
      app.db
        .prepare("INSERT INTO github_repos (workspace_id, full_name, installation_id, default_branch, enabled, review_prs, sweep, created_at) VALUES (?, 'acme/w', '1', 'main', 1, 0, 1, '')")
        .run(workspace.id);
      const add = (id, status, extra) =>
        app.db
          .prepare(
            `INSERT INTO github_findings (id, workspace_id, repo, kind, ref, path, severity, title, body, confidence, status, source_hash, extra_json, created_at, updated_at)
             VALUES (?, ?, 'acme/w', 'sweep', 'main', 'a.js', 'high', ?, 'why', 0.6, ?, ?, ?, '', '')`,
          )
          .run(id, workspace.id, id, status, id, JSON.stringify(extra));
      add('new', 'pending', {});
      add('unclear', 'pending', { verdict: 'unsure', reason: 'cannot tell' });
      add('aside', 'rejected', { verdict: 'wrong' });
      const list = async (status) => (await (await fetch(`${base}/workspaces/${workspace.slug}/github/findings?status=${status}`, { headers })).json()).findings;
      const person = await list('person');
      assert.deepEqual(person.map((f) => [f.id, f.reason]), [['unclear', 'cannot tell']]);
      assert.deepEqual((await list('queue')).map((f) => f.id), ['new']);
      assert.deepEqual((await list('rejected')).map((f) => f.id), ['aside']);
      const post = await fetch(`${base}/workspaces/${workspace.slug}/github/findings/aside/post`, { method: 'POST', headers });
      assert.equal(post.status, 409, 'found, but GitHub is not connected in this test');
      app.db.prepare('UPDATE github_repos SET sweep = 0').run();
      assert.equal((await list('person')).length, 2, 'without sweeps all of them wait for a person');
    } finally {
      await app.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

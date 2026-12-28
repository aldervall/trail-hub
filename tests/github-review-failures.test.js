import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../src/db.js';
import { loadConfig } from '../src/config.js';
import { createGitHubClient } from '../src/github.js';
import { createGitHubReviewer } from '../src/github-review.js';
import { setTargetEnabled } from '../src/local-llm.js';

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const ws = { id: 'w1', slug: 'w', name: 'W' };
const R = '/repos/acme/w';
const json = (data, status = 200) => Response.json(data, { status });
const lost = () => {
  throw new TypeError('fetch failed');
};
const fileAnswer = (path, text) => json({ type: 'file', path, size: text.length, sha: `sha-${path}`, content: Buffer.from(text).toString('base64') });
const pull = (number, more = {}) => ({ number, state: 'open', title: `PR ${number}`, html_url: `https://github.test/acme/w/pull/${number}`, head: { sha: `h${number}`, ref: `f${number}` }, base: { ref: 'main' }, ...more });
const issue = { number: 5, title: 'Bug', body: 'b', state: 'open', labels: [{ name: 'trail-local-ai' }], assignees: [] };

describe('the GitHub reviewer when something fails', () => {
  let dir;
  let db;
  let config;
  let answer; // (request body) => object, text or a Response
  let github; // (method, path, body) => Response, or undefined for a 404
  let asked; // model calls
  let calls; // GitHub calls
  let progress;
  let serverAnswered; // what the worker says: another call to the AI server worked in this pass
  let reviewer;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'trail-review-fail-'));
    db = openDatabase(join(dir, 'hub.sqlite'));
    const ts = new Date().toISOString();
    db.prepare("INSERT INTO teams (id, slug, name, created_at) VALUES ('t1', 't', 'T', ?)").run(ts);
    db.prepare("INSERT INTO workspaces (id, team_id, slug, name, created_at, updated_at) VALUES ('w1', 't1', 'w', 'W', ?, ?)").run(ts, ts);
    db.prepare(
      `INSERT INTO github_repos (workspace_id, full_name, installation_id, default_branch, enabled, review_prs, sweep, auto_fix, created_at)
       VALUES ('w1', 'acme/w', '1', 'main', 1, 1, 1, 1, ?)`,
    ).run(ts);
    config = loadConfig({ DATA_DIR: dir, LOCAL_LLM_PRIMARY_URL: 'http://llm.test/v1', LOCAL_LLM_PRIMARY_MODEL: 'm', LOCAL_LLM_STREAM: '0' });
    Object.assign(config.github, { enabled: true, appId: '1', privateKey, apiUrl: 'https://gh.test' });
    config.semgrep.enabled = false;
    asked = 0;
    calls = [];
    progress = [];
    serverAnswered = () => false;
    const fetchImpl = async (input, init = {}) => {
      const url = String(input);
      if (url.includes('/chat/completions')) {
        asked += 1;
        const a = answer(JSON.parse(init.body));
        return a instanceof Response ? a : json({ choices: [{ message: { content: typeof a === 'string' ? a : JSON.stringify(a) } }] });
      }
      if (!url.startsWith('https://gh.test')) return json({}, 404);
      const path = url.slice('https://gh.test'.length);
      if (path.includes('access_tokens')) return json({ token: 't', expires_at: new Date(Date.now() + 3_600_000).toISOString() });
      const method = init.method || 'GET';
      calls.push(`${method} ${path}`);
      return github(method, path, init.body ? JSON.parse(init.body) : null) || json({ message: 'Not Found' }, 404);
    };
    reviewer = createGitHubReviewer(db, config, { client: createGitHubClient(config.github, { fetchImpl }), fetchImpl, onProgress: (w, at) => progress.push([w.id, at]), serverAnswered: () => serverAnswered() });
  });
  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const reviews = async () => (await reviewer.runWorkspace(ws, { phase: 'reviews' }))[0];
  const task = (name) => reviewer.runTask(ws, name, 'acme/w');
  const rows = (kind) => db.prepare('SELECT * FROM github_findings WHERE kind = ? ORDER BY ref').all(kind);
  const add = (id, { kind = 'sweep', ref = 'main', path = 'a.js', status = 'pending', at = new Date().toISOString(), severity = 'low', confidence = 0.6 } = {}) =>
    db
      .prepare(
        `INSERT INTO github_findings (id, workspace_id, repo, kind, ref, path, line, severity, title, body, confidence, status, source_hash, created_at, updated_at)
         VALUES (?, 'w1', 'acme/w', ?, ?, ?, 2, ?, ?, 'why', ?, ?, ?, ?, '')`,
      )
      .run(id, kind, ref, path, severity, id, confidence, status, `h-${id}`, at);
  const count = (start) => calls.filter((c) => c.startsWith(start)).length;

  /** The read side of GitHub for open PRs; `more` answers first. */
  const withPulls = (list, more = () => undefined, patch = '@@ -1 +1 @@\n-a\n+b') => (method, path, body) => {
    const own = more(method, path, body);
    if (own) return own;
    if (method === 'GET' && path.startsWith(`${R}/pulls?`)) return json(list);
    const m = /\/pulls\/(\d+)(\/files)?(\?|$)/.exec(path);
    if (method === 'GET' && m) return m[2] ? json([{ filename: 'a.js', status: 'modified', patch }]) : json(list.find((p) => p.number === Number(m[1])));
    if (method === 'POST' && path.endsWith('/reviews')) return json({ html_url: 'r' });
    return undefined;
  };

  it('reviews every open PR in turn, past drafts, reviewed ones and ones with no readable diff', async () => {
    answer = () => ({ summary: 's', findings: [] });
    const list = [pull(1, { draft: true }), pull(2, { draft: true }), pull(3, { draft: true }), ...[4, 5, 6, 7, 8].map((n) => pull(n))];
    const lockOnly = (method, path) => (/\/pulls\/[45]\/files/.test(path) ? json([{ filename: 'package-lock.json', patch: '@@ -1 +1 @@\n-a\n+b' }]) : undefined);
    github = withPulls(list, lockOnly);
    config.github.maxPRsPerPass = 2;
    assert.deepEqual(await reviews(), { repo: 'acme/w', reviewed: 2, swept: 0, errors: [] });
    assert.equal((await reviews()).reviewed, 1);
    assert.deepEqual(rows('pr_summary').map((r) => r.ref), ['pr#6@h6', 'pr#7@h7', 'pr#8@h8']);
    calls.length = 0;
    await reviews();
    assert.deepEqual(calls, [`GET ${R}/pulls?state=open&per_page=100&sort=updated&direction=desc`], 'nothing new: only the list is read');
  });

  for (const [name, setup] of [
    ['GitHub refuses it', () => (method) => (method === 'POST' ? json({ message: 'Resource not accessible by integration' }, 403) : undefined)],
    ['the model gives no usable answer', () => ((answer = () => 'I cannot'), undefined)],
  ]) {
    it(`stops reviewing a commit after three tries when ${name}`, async () => {
      answer = () => ({ summary: 's', findings: [] });
      const list = [pull(1)];
      github = withPulls(list, setup());
      for (let i = 0; i < 3; i += 1) assert.equal((await reviews()).errors.length, 1);
      const before = asked;
      assert.deepEqual((await reviews()).errors, []);
      assert.equal(asked, before);
      list[0].head.sha = 'new';
      assert.equal((await reviews()).errors.length, 1, 'a new commit is tried again');
    });
  }

  it('does not count an outage as a try', async () => {
    let up = false;
    answer = () => (up ? { summary: 's', findings: [] } : json({ error: { message: 'gateway down' } }, 503));
    github = withPulls([pull(1)]);
    for (let i = 0; i < 5; i += 1) assert.equal((await reviews()).errors.length, 1);
    up = true;
    assert.equal((await reviews()).reviewed, 1);
  });

  it('gives up on a review that always times out, but only while the AI server answers others', async () => {
    config.ai.localChat.timeoutMs = 5;
    answer = () => {
      throw Object.assign(new Error('aborted'), { name: 'AbortError' });
    };
    github = withPulls([pull(1)]);
    for (let i = 0; i < 5; i += 1) await reviews();
    assert.equal((await reviews()).errors.length, 1, 'an outage: still trying');

    // Reviews come first in a pass, so the answer to something else often comes after them.
    let answered = false;
    serverAnswered = () => answered;
    for (let i = 0; i < 3; i += 1) {
      answered = false;
      reviewer.startPass();
      assert.equal((await reviews()).errors.length, 1);
      answered = true;
      await task('merge');
      await task('merge');
    }
    assert.deepEqual((await reviews()).errors, []);
  });

  it('does not blame a timeout on a pass that came before', async () => {
    answer = () => {
      throw Object.assign(new Error('aborted'), { name: 'AbortError' });
    };
    github = withPulls([pull(1)]);
    for (let i = 0; i < 4; i += 1) {
      serverAnswered = () => false;
      await reviews(); // the server is out
      reviewer.startPass();
      serverAnswered = () => true;
      await task('merge'); // and back in the next pass, which has not come to the review
    }
    serverAnswered = () => false;
    assert.equal((await reviews()).errors.length, 1);
  });

  it('does not count GitHub being out as a try, whatever the AI server does', async () => {
    serverAnswered = () => true;
    answer = () => ({ summary: 's', findings: [] });
    github = withPulls([pull(1)], (method, path) => (path.includes('/files') ? json({ message: 'bad gateway' }, 502) : undefined));
    for (let i = 0; i < 5; i += 1) assert.equal((await reviews()).errors.length, 1);
  });

  it('keeps a PR from a webhook when every model is switched off mid-review', async () => {
    let off = true;
    answer = () => {
      if (!off) return { summary: 's', findings: [] };
      setTargetEnabled(config, 'all', false);
      throw Object.assign(new Error('aborted'), { name: 'AbortError' });
    };
    const one = pull(1);
    github = withPulls([one], (method, path) => (path.startsWith(`${R}/pulls?`) ? json([]) : undefined));
    reviewer.enqueue('acme/w', 1);
    await assert.rejects(reviews(), { name: 'LocalAiOffError' });
    assert.equal(reviewer.pending(), 1);
    off = false;
    setTargetEnabled(config, 'all', true);
    assert.equal((await reviews()).reviewed, 1);
    assert.equal(reviewer.pending(), 0);
  });

  it('forgets a queued PR when its repo or reviews are switched off', () => {
    for (const column of ['enabled', 'review_prs']) {
      reviewer.enqueue('acme/w', 1);
      assert.equal(reviewer.pending(), 1);
      db.exec(`UPDATE github_repos SET ${column} = 0`);
      assert.equal(reviewer.pending(), 0);
      db.exec(`UPDATE github_repos SET ${column} = 1`);
      assert.equal(reviewer.pending(), 0, 'dropped, not hidden');
    }
  });

  it('finds its review again after a lost answer, instead of posting a second one', async () => {
    answer = () => ({ summary: 's', findings: [] });
    const posted = [];
    const reach = { read: true };
    const lose = (method, path, body) => {
      if (method === 'POST' && path.endsWith('/reviews')) {
        posted.push({ commit_id: body.commit_id, body: body.body, html_url: 'mine' });
        lost();
      }
      if (method === 'GET' && path.includes('/reviews')) return reach.read ? json([{ commit_id: 'h1', body: 'a person', html_url: 'x' }, ...posted]) : lost();
      return undefined;
    };
    github = withPulls([pull(1)], lose);
    assert.equal((await reviews()).reviewed, 1);
    assert.equal(posted.length, 1);
    assert.equal(rows('pr_summary')[0].github_url, 'mine');

    // GitHub stays away for the look-up too: the next pass finishes the job without the model.
    db.exec('DELETE FROM github_findings');
    posted.length = 0;
    reach.read = false;
    assert.equal((await reviews()).errors.length, 1);
    reach.read = true;
    const before = asked;
    assert.equal((await reviews()).reviewed, 1);
    assert.deepEqual([posted.length, asked - before, rows('pr_summary').length], [1, 0, 1]);
  });

  it('keeps the lesson of a merged PR through an outage, and is not held up by an open one', async () => {
    let reply = 'down';
    const open = pull(9);
    const byNumber = { 7: pull(7, { state: 'closed', merged: true }), 8: pull(8, { state: 'closed', merged: true }), 9: open };
    github = withPulls([open], (method, path) => {
      const m = /\/pulls\/(\d+)$/.exec(path);
      return m ? json(byNumber[m[1]]) : undefined;
    });
    for (const c of 'abcd') add(`open-${c}`, { kind: 'pr_summary', ref: `pr#9@${c}`, status: 'posted', at: '2026-03-01' });
    add('m7', { kind: 'pr_summary', ref: 'pr#7@h7', status: 'posted', at: '2026-01-01' });
    add('m7-old', { kind: 'pr_summary', ref: 'pr#7@old', status: 'posted', at: '2025-12-31' });
    const status = (id) => db.prepare('SELECT status FROM github_findings WHERE id = ?').get(id).status;
    answer = (body) => (/You review pull requests/.test(body.messages[0].content) ? { summary: 's', findings: [] } : reply === 'down' ? json({ error: { message: 'gateway down' } }, 503) : reply);
    await reviews();
    assert.equal(status('m7'), 'posted', 'nothing was learned yet');
    reply = { learning: null };
    const before = asked;
    await reviews();
    assert.deepEqual([status('m7'), status('m7-old'), asked - before], ['learned', 'learned', 1]);
    assert.equal(status('open-a'), 'posted');

    add('m8', { kind: 'pr_summary', ref: 'pr#8@h8', status: 'posted', at: '2026-01-02' });
    reply = 'I cannot';
    await reviews();
    assert.equal(status('m8'), 'learned', 'an answer it cannot use is not asked for again');
  });

  it('moves the sweep past empty files', async () => {
    const paths = ['a', 'b', 'c', 'd', 'e'].map((d) => `${d}/__init__.py`).concat('z.js');
    answer = () => ({ summary: '', findings: [] });
    github = (method, path) => {
      if (path.includes('/git/trees')) return json({ tree: paths.map((p) => ({ path: p, type: 'blob', size: 1 })) });
      if (path.includes('/contents/')) return path.includes('z.js') ? fileAnswer('z.js', 'x') : fileAnswer('e', '');
      return path.includes('/issues') ? json([]) : undefined;
    };
    await task('sweep');
    assert.equal(db.prepare('SELECT last_sweep_path AS p FROM github_repos').get().p, 'e/__init__.py');
    await task('sweep');
    assert.equal(asked, 1);
  });

  it('sets a finding aside when its file is gone, and still checks the others', async () => {
    add('gone', { path: 'gone.js', severity: 'high', confidence: 0.7 });
    add('here');
    add('ready', { path: 'gone.js', confidence: 0.95 });
    answer = () => ({ checks: [{ id: 1, verdict: 'wrong', reason: 'r', confidence: 0.9 }] });
    github = (method, path) => (path.includes('/contents/a.js') ? fileAnswer('a.js', 'x\ny\nz') : /\/(issues|commits)\?/.test(path) ? json([]) : undefined);
    assert.deepEqual((await task('recheck')).errors, []);
    assert.deepEqual((await task('merge')).errors, []);
    assert.deepEqual(rows('sweep').map((r) => [r.id, r.status]).sort(), [['gone', 'outdated'], ['here', 'rejected'], ['ready', 'outdated']]);
    assert.equal(count('POST'), 0);
  });

  /** A repo with one issue to fix. `createPull` answers the POST. */
  const withIssue = (createPull) => {
    const state = { branches: new Set(['main']), files: [], pulls: [], comments: [] };
    github = (method, path, body) => {
      const branch = decodeURIComponent(path.split('/heads/')[1] || '');
      if (method === 'DELETE') return state.branches.delete(branch) ? json({}) : undefined;
      if (method === 'GET' && branch) return state.branches.has(branch) ? json({ object: { sha: 'abcdef1234' } }) : undefined;
      if (method === 'POST' && path.endsWith('/git/refs')) return state.branches.add(body.ref.slice(11)) && json({});
      if (method === 'POST' && path.endsWith('/pulls')) return createPull(state, body);
      if (path.startsWith(`${R}/pulls?`)) return state.unreachable ? lost() : json(state.pulls);
      if (path.startsWith(`${R}/issues?`)) return json([issue]);
      if (path.endsWith('/issues/5')) return json(issue);
      if (method === 'POST' && path.endsWith('/comments')) return state.comments.push(body.body) && json({ html_url: 'c' });
      if (method === 'PUT') return state.files.push([path.split('/contents/')[1], body.sha]) && json({});
      if (path.includes('/contents/a.js')) return fileAnswer('a.js', 'let a = 1;\n');
      return undefined;
    };
    answer = () => ({ summary: 's', can_fix: true, confidence: 0.95, patches: [{ path: 'a.js', edits: [{ find: 'a = 1', replace: 'a = 2' }] }] });
    return state;
  };
  const made = (state, body) => {
    const pr = pull(6, { head: { ref: body.head, sha: 'x' } });
    state.pulls.push(pr);
    return pr;
  };

  it('can add a new file in a fix', async () => {
    const state = withIssue((s, body) => json(made(s, body)));
    answer = () => ({ summary: 's', can_fix: true, confidence: 0.95, patches: [{ path: 'new.js', content: 'export {};\n' }] });
    assert.deepEqual(await task('fix').then((r) => [r.prs, r.errors]), [1, []]);
    assert.deepEqual(state.files, [['new.js', undefined]]);
  });

  it('does not take an edit to a missing file, or a missing branch, for a new file', async () => {
    const state = withIssue((s, body) => json(made(s, body)));
    answer = () => ({ summary: 's', can_fix: true, confidence: 0.95, patches: [{ path: 'new.js', edits: [{ find: 'x', replace: 'y' }] }] });
    await task('fix');
    assert.match(state.comments[0], /new\.js does not exist/);
    assert.deepEqual(state.files, []);
  });

  it('removes the fix branch when GitHub refuses the pull request', async () => {
    const state = withIssue(() => json({ message: 'Resource not accessible by integration' }, 403));
    await task('fix');
    assert.deepEqual([...state.branches], ['main']);
    assert.match(state.comments[0], /could not safely solve/);
  });

  it('tries again after the answer to making the branch was lost', async () => {
    const state = withIssue((s, body) => json(made(s, body)));
    const normal = github;
    github = (method, path, body) => {
      const done = normal(method, path, body);
      return method === 'POST' && path.endsWith('/git/refs') ? lost() : done;
    };
    assert.equal((await task('fix')).errors.length, 1);
    assert.deepEqual([count('DELETE'), state.comments.length], [0, 0], 'not certain that it made the branch');
    github = normal;
    assert.equal((await task('fix')).prs, 1, 'uses the branch, which still has nothing on it');
  });

  it('makes the pull request again after a gateway error, once GitHub says there is none', async () => {
    let refuse = 1;
    const state = withIssue((s, body) => (refuse-- > 0 ? json({ message: 'bad gateway' }, 502) : json(made(s, body))));
    assert.equal((await task('fix')).prs, 1);
    assert.equal(state.pulls.length, 1);
    db.exec('DELETE FROM github_findings');
    Object.assign(state, { pulls: [], branches: new Set(['main']) });
    refuse = 9;
    await task('fix');
    assert.deepEqual([...state.branches], ['main'], 'it really failed, so nothing is left behind');
  });

  it('never deletes a branch it did not make', async () => {
    const state = withIssue((s, body) => json(made(s, body)));
    state.branches.add('trail-local-ai/issue-5-abcdef1');
    const normal = github;
    for (const look of [502, 403, 'lost']) {
      github = (method, path, body) => {
        if (method === 'GET' && path.includes('/heads/trail-local-ai')) return look === 'lost' ? lost() : json({ message: 'x' }, look);
        if (method === 'POST' && path.endsWith('/git/refs')) return json({ message: 'bad gateway' }, 502);
        return normal(method, path, body);
      };
      await task('fix');
    }
    assert.equal(count('DELETE'), 0);
    assert.equal(count(`POST ${R}/git/refs`), 0, 'not knowing is not the same as "none"');
    assert.equal(state.branches.size, 2);
  });

  it('starts over when the pull request it was unsure of was never made', async () => {
    let mode = 'lost';
    const state = withIssue((s, body) => {
      if (!s.branches.has(body.head)) return json({ message: 'head invalid' }, 422);
      return mode === 'lost' ? lost() : mode === '502' ? json({ message: 'bad gateway' }, 502) : json(made(s, body));
    });
    await task('fix');
    mode = '502';
    await task('fix');
    assert.deepEqual([...state.branches], ['main']);
    mode = 'fine';
    const before = asked;
    assert.equal((await task('fix')).prs, 1);
    assert.equal(asked - before, 1);
  });

  it('finds its pull request again after a lost answer', async () => {
    const state = withIssue((s, body) => {
      made(s, body);
      return lost();
    });
    assert.equal((await task('fix')).prs, 1);
    assert.equal(state.pulls.length, 1);
    assert.equal(rows('issue_fix')[0].github_url, 'https://github.test/acme/w/pull/6');
  });

  it('waits when it cannot tell whether the pull request was made, and picks it up on the next pass', async () => {
    const state = withIssue((s, body) => {
      made(s, body);
      s.unreachable = true;
      return lost();
    });
    assert.equal((await task('fix')).errors.length, 1);
    assert.equal(state.branches.size, 2, 'the branch may have a pull request');
    assert.deepEqual([state.comments.length, rows('issue_fix').length], [0, 0], 'not handed to a person yet');
    state.unreachable = false;
    const before = asked;
    assert.equal((await task('fix')).prs, 1);
    assert.deepEqual([asked - before, state.pulls.length, count(`POST ${R}/pulls`)], [0, 1, 1]);
  });

  it('says so when every model is switched off, instead of reporting an error', async () => {
    github = withPulls([pull(1)], (method, path) => (path.includes('/git/trees') ? json({ tree: [{ path: 'a.js', type: 'blob', size: 5 }] }) : path.includes('/contents/') ? fileAnswer('a.js', 'x') : path.includes('/issues') ? json([]) : undefined));
    add('open');
    setTargetEnabled(config, 'all', false);
    for (const run of [reviews, () => task('sweep'), () => task('recheck'), () => reviewer.runWorkspace(ws, { phase: 'work' })]) await assert.rejects(run(), { name: 'LocalAiOffError' });
  });

  it('tells what it works on, and does not mind a broken listener', async () => {
    withIssue((s, body) => json(made(s, body)));
    await task('fix');
    assert.deepEqual(progress[0], ['w1', { repo: 'acme/w', number: 5, intent: 'Solving GitHub issue' }]);
    answer = () => ({ summary: 's', findings: [] });
    github = withPulls([pull(1)]);
    progress.push = () => {
      throw new Error('listener');
    };
    assert.deepEqual((await reviews()).errors, []);
  });
});

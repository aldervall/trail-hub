import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../src/db.js';
import { loadConfig } from '../src/config.js';
import { createGitHubReviewer } from '../src/github-review.js';
import { latestTag, releaseNotes, releaseTag } from '../src/release.js';

const ws = { id: 'w1', slug: 'w', name: 'W' };
const REPO = 'acme/w';
const link = (kind, n) => `https://github.test/${REPO}/${kind}/${n}`;
const bot = (message = 'Fix') => ({ author: { type: 'Bot' }, commit: { message } });
const error = (status, message) => Object.assign(new Error(message), { status });

describe('fixes that got stuck, settled issues and releases', () => {
  let dir;
  let db;
  let gh;
  let answers;
  let prompts;
  let reviewer;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'trail-redo-'));
    db = openDatabase(join(dir, 'hub.sqlite'));
    const ts = new Date().toISOString();
    db.prepare("INSERT INTO teams (id, slug, name, created_at) VALUES ('t1', 't', 'T', ?)").run(ts);
    db.prepare("INSERT INTO workspaces (id, team_id, slug, name, created_at, updated_at) VALUES ('w1', 't1', 'w', 'W', ?, ?)").run(ts, ts);
    db.prepare(
      `INSERT INTO github_repos (workspace_id, full_name, installation_id, default_branch, enabled, review_prs, auto_merge, auto_fix, sweep, created_at)
       VALUES ('w1', ?, '1', 'main', 1, 0, 1, 1, 0, ?)`,
    ).run(REPO, ts);
    gh = { pulls: new Map(), issues: [], ci: {}, commits: {}, behind: 0, updates: [], created: [], refs: [], deleted: [], comments: [], closed: [], merges: [], open: [], tags: [], log: [], releases: [], files: { 'a.js': 'let a = 1;\n' }, next: 50 };
    answers = [];
    prompts = [];
    const client = {
      listIssues: async (i, r, { labels }) => (labels ? gh.issues : []),
      getIssue: async (i, r, n) => gh.issues.find((x) => x.number === n),
      listOpenPulls: async () => gh.open,
      getPull: async (i, r, n) => gh.pulls.get(n),
      getPullFiles: async () => [{ filename: 'a.js', patch: '-old\n+earlier try' }],
      getPullCommits: async (i, r, n) => gh.commits[n] || [bot()],
      getCheckRuns: async (i, r, sha) => ({ check_runs: [{ name: 'test', status: gh.ci[sha] === 'pending' ? 'in_progress' : 'completed', conclusion: gh.ci[sha] || 'success' }] }),
      getCombinedStatus: async () => ({ statuses: [] }),
      compare: async () => {
        if (gh.compareFails) throw gh.compareFails;
        return { behind_by: gh.behind, commits: gh.log, total_commits: gh.log.length };
      },
      updateBranch: async (i, r, n, sha) => {
        if (gh.updateFails) throw gh.updateFails;
        gh.updates.push([n, sha]);
        gh.pulls.get(n).head.sha = `${sha}+`;
      },
      getTree: async () => Object.keys(gh.files).map((path) => ({ path, type: 'blob' })),
      getFile: async (i, r, path) => (path in gh.files ? { path, sha: 's', text: gh.files[path] } : null),
      getRef: async (i, r, ref) => {
        if (ref === 'main') return { object: { sha: 'mainsha1' } };
        throw error(404, 'Not Found');
      },
      createRef: async (i, r, ref) => gh.refs.push(ref.branch),
      putFile: async () => ({ commit: { sha: 'x' } }),
      createPull: async (i, r, p) => {
        const n = gh.next++;
        gh.created.push(p);
        add(n, null, { ref: p.head });
        return gh.pulls.get(n);
      },
      updatePull: async (i, r, n, fields) => Object.assign(gh.pulls.get(n), fields),
      mergePull: async (i, r, n) => gh.merges.push(n),
      deleteBranch: async (i, r, b) => gh.deleted.push(b),
      createIssueComment: async (i, r, n, body) => (gh.comments.push([n, body]), { html_url: `${link('issues', n)}#c` }),
      addAssignee: async () => {},
      closeIssue: async (i, r, n, reason) => gh.closed.push([n, reason]),
      listTags: async () => gh.tags.map((name) => ({ name })),
      createRelease: async (i, r, release) => (gh.releases.push(release), { html_url: 'rel' }),
      findRelease: async () => null,
    };
    const config = loadConfig({ DATA_DIR: dir, GITHUB_MAX_FIXES_PER_DAY: '50' });
    config.ai.localChat = { peers: [], primary: { baseUrl: 'http://primary.test/v1', model: 'm' }, timeoutMs: 2000 };
    config.github = { ...config.github, enabled: true, webUrl: 'https://github.test' };
    reviewer = createGitHubReviewer(db, config, {
      client,
      fetchImpl: async (url, init) => {
        if (String(url).includes('/embeddings')) throw new Error('no embeddings');
        prompts.push(JSON.parse(init.body).messages.map((m) => m.content || '').join('\n'));
        return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(answers.shift()) } }] }), { status: 200, headers: { 'content-type': 'application/json' } });
      },
    });
  });
  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  /** An open fix PR; with `issue`, also the finding that made it. */
  function add(n, issue, { ref = `trail-local-ai/issue-${issue}-old`, status = 'posted', ...pr } = {}) {
    gh.pulls.set(n, { number: n, state: 'open', title: `Fix ${n}`, html_url: link('pull', n), mergeable: true, created_at: new Date(Date.now() - 86_400_000).toISOString(), head: { ref, sha: `s${n}` }, ...pr });
    if (issue) save(issue, { status, url: link('pull', n) });
  }
  let made = 0;
  function save(issue, { status, url, body = 'why', confidence = 0.9, extra = {}, at = '2026-12-01T00:00:00.000Z', kind = 'issue_fix' }) {
    db.prepare(
      `INSERT INTO github_findings (id, workspace_id, repo, kind, ref, title, body, confidence, status, github_url, source_hash, extra_json, created_at, updated_at)
       VALUES (?, 'w1', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(`${kind}${issue}`, REPO, kind, `issue#${issue}`, `Problem ${issue}`, body, confidence, status, url, `h${(made += 1)}`, JSON.stringify(extra), at, at);
  }
  const row = (issue) => {
    const r = db.prepare("SELECT * FROM github_findings WHERE kind = 'issue_fix' AND ref = ?").get(`issue#${issue}`);
    return { ...r, extra: JSON.parse(r.extra_json) };
  };
  const pass = async () => assert.deepEqual((await reviewer.runTask(ws, 'merge', REPO)).errors, []);
  const fix = async () => assert.deepEqual((await reviewer.runTask(ws, 'fix', REPO)).errors, []);
  /** An issue the AI opened, with the finding it came from. */
  const openIssue = (number) => {
    gh.issues.push({ number, title: `Problem ${number}`, body: 'b', state: 'open', labels: [] });
    save(number, { kind: 'sweep', status: 'posted', url: link('issues', number) });
  };
  const patch = { summary: 'Fixed.', can_fix: true, confidence: 0.95, patches: [{ path: 'a.js', edits: [{ find: 'let a', replace: 'const a' }] }] };

  it('fixes an issue again when its PR conflicts, also one already left to a person', async () => {
    openIssue(5);
    answers = [patch];
    await fix();
    const first = gh.created[0].head;
    db.prepare("UPDATE github_findings SET status = 'merge_conflict' WHERE kind = 'issue_fix'").run();
    gh.pulls.get(50).mergeable = false;
    await pass();
    assert.equal(gh.pulls.get(50).state, 'closed');
    assert.deepEqual(gh.deleted, [first]);
    assert.equal(row(5).status, 'retry');
    assert.match(gh.comments.at(-1)[1], /conflicts with main\. I am closing this pull request and will fix #5 again/);

    answers = [patch];
    await fix();
    assert.match(prompts.at(-1), /earlier fix in #50 was not merged: It conflicts with main[\s\S]*earlier try/);
    assert.equal(gh.created[1].head, `${first}-r1`);
    assert.deepEqual([row(5).status, row(5).github_url, row(5).extra], ['posted', link('pull', 51), { tries: 1, v: 2 }]);
  });

  it('leaves it to a person after two new tries, and says so once', async () => {
    add(6, 5, { mergeable: false });
    db.prepare("UPDATE github_findings SET extra_json = '{\"tries\":2}'").run();
    await pass();
    await pass();
    assert.equal(gh.pulls.get(6).state, 'open');
    assert.equal(row(5).status, 'merge_conflict');
    assert.equal(gh.comments.length, 1);
    gh.pulls.get(6).mergeable = true;
    gh.pulls.get(6).head.sha = 'fixed-by-hand';
    await pass();
    assert.deepEqual(gh.merges, [6], 'someone repaired it, so it goes in');
  });

  it('never throws away what a person pushed or asked for', async () => {
    add(6, 5, { mergeable: false });
    add(7, 6, { mergeable: false });
    gh.commits = { 6: [bot(), { author: { type: 'User' }, commit: { message: 'mine' } }], 7: [bot(), bot('Requested by @anna: rename')] };
    await pass();
    assert.deepEqual([6, 7].map((n) => gh.pulls.get(n).state), ['open', 'open']);
    assert.deepEqual(gh.deleted, []);
  });

  it('runs failed CI once more on the newest code, then fixes the issue again knowing what failed', async () => {
    add(6, 5);
    gh.ci = { s6: 'failure', 's6+': 'failure' };
    gh.behind = 3;
    await pass();
    assert.deepEqual(gh.updates, [[6, 's6']]);
    assert.equal(gh.pulls.get(6).state, 'open');
    await pass();
    assert.equal(gh.updates.length, 1);
    assert.equal(gh.pulls.get(6).state, 'closed');
    assert.match(row(5).extra.note, /Failed checks: test/);
  });

  it('waits when the branch only moved under it', async () => {
    add(6, 5);
    gh.ci = { s6: 'failure' };
    gh.behind = 1;
    gh.updateFails = error(422, "expected head sha didn't match current head ref.");
    await pass();
    assert.equal(gh.pulls.get(6).state, 'open');
    assert.equal(row(5).status, 'posted');
  });

  it('gives the issues of a failed combined PR their own fixes again', async () => {
    add(6, 5, { ref: 'trail-local-ai/combined-x', mergeable: false });
    save(8, { status: 'posted', url: link('pull', 6), extra: { tries: 2 } });
    await pass();
    assert.deepEqual([row(5).status, row(8).status], ['retry', 'handoff']);
    assert.ok(gh.comments.some(([n, body]) => n === 8 && /tried this 3 times/.test(body)));
  });

  it('closes its own issue when a second check agrees there is nothing to fix', async () => {
    openIssue(5);
    const claim = { summary: 's', can_fix: false, confidence: 0.9, no_change_needed: 'fixed', handoff_reason: 'done on line 1' };
    answers = [claim, { checks: [{ id: 1, verdict: 'wrong', reason: '`let a = 1` handles it.', confidence: 0.95 }] }];
    await fix();
    assert.deepEqual(gh.closed, [[5, 'completed']]);
    assert.equal(row(5).status, 'resolved');
    assert.match(gh.comments[0][1], /checked this twice[\s\S]*`let a = 1` handles it\./);
    assert.doesNotMatch(prompts[1], /done on line 1/, 'the second check is not told the first answer');

    openIssue(6);
    answers = [claim, { checks: [{ id: 1, verdict: 'unsure', reason: '?', confidence: 0.95 }] }];
    await fix();
    gh.issues.push({ number: 7, title: 'By a person', body: 'b', state: 'open', labels: [] });
    answers = [claim];
    await fix();
    assert.equal(gh.closed.length, 1, 'not without agreement, and never an issue it did not open');
    assert.deepEqual([row(6).status, row(7).status], ['handoff', 'handoff']);
  });

  it('looks once more at old handoffs that were settled or got no confidence', async () => {
    for (const n of [1, 2, 3, 4]) openIssue(n);
    const url = `${link('issues', 1)}#issuecomment-1`;
    save(1, { status: 'handoff', url, confidence: 0 });
    save(2, { status: 'handoff', url, body: 'Already fixed on main, so there is nothing to patch.' });
    save(3, { status: 'handoff', url, body: 'Touches three files.' });
    save(4, { status: 'handoff', url, confidence: 0 });
    save(9, { status: 'handoff', url, confidence: 0 }); // a person's issue
    gh.open = [{ number: 70, title: 'By a person', body: 'Fixes #4.', head: { ref: 'mine' } }];
    await pass();
    assert.deepEqual([1, 2, 3, 4, 9].map((n) => row(n).status), ['retry', 'retry', 'handoff', 'handoff', 'handoff']);
    db.prepare("UPDATE github_findings SET status = 'handoff' WHERE kind = 'issue_fix'").run();
    await pass();
    assert.equal(row(1).status, 'handoff', 'only once');
  });

  it('hands over a fix it could only make in part, instead of leaving a file out', async () => {
    openIssue(5);
    openIssue(6);
    openIssue(7);
    const more = (...paths) => ({ ...patch, patches: [...patch.patches, ...paths.map((path) => ({ path, content: 'x' }))] });
    answers = [more('.env.example'), more('b.js', 'c.js'), more('README.md')];
    await fix();
    assert.deepEqual([5, 6, 7].map((n) => row(n).status), ['handoff', 'handoff', 'posted']);
    assert.match(gh.comments[0][1], /needs a change to \.env\.example/);
    assert.match(gh.comments[1][1], /needs 3 files \(a\.js, b\.js, c\.js\)/);
    assert.match(gh.created[0].body, /I leave docs to a person: `README\.md`/);
  });

  describe('releases', () => {
    const merged = (issue, hoursAgo) => save(issue, { status: 'merged', url: link('pull', issue + 100), at: new Date(Date.now() - hoursAgo * 3_600_000).toISOString() });
    const commit = (message, parents = [1]) => ({ commit: { message }, parents });
    beforeEach(() => {
      db.prepare('UPDATE github_repos SET make_releases = 1').run();
      gh.files['pyproject.toml'] = '[project]\nname = "w"\nversion = "1.2.9"\n';
      gh.tags = ['v1.2.0', 'v1.10.0-rc.1', 'v1.1.9', 'nightly'];
    });

    it('waits for ten fixes or a day, then says what changed since the last tag, once', async () => {
      merged(1, 2);
      await pass();
      assert.equal(gh.releases.length, 0);
      merged(2, 30);
      merged(3, 40);
      gh.log = [commit('Fix 1 (#101)\n\nbody'), commit('[Trail AI] Fix 2 (#102)'), commit('Add export, thanks @anna (#77)'), commit('Merge branch x', [1, 2])];
      await pass();
      assert.equal(gh.releases.length, 1);
      const [release] = gh.releases;
      assert.deepEqual([release.tag, release.sha], ['v1.2.9', 'mainsha1']);
      assert.match(release.body, /## Fixed\n\n- \*\*Problem 2\*\* \(#2, in #102\)/);
      assert.doesNotMatch(release.body, /Problem 3|Merge branch|@anna/, 'fix 3 was in an earlier tag');
      assert.match(release.body, /## Other changes\n\n- Add export[^\n]*\(#77\)\n\n\*\*All changes:\*\* \S+\/acme\/w\/compare\/v1\.2\.0\.\.\.v1\.2\.9/);
      await pass();
      assert.equal(gh.releases.length, 1);
    });

    it('publishes only from green code, and only where the repo asks for it', async () => {
      merged(1, 30);
      gh.log = [commit('Fix (#101)')];
      gh.ci.mainsha1 = 'pending';
      await pass();
      assert.equal(gh.releases.length, 0);
      delete gh.ci.mainsha1;
      db.prepare('UPDATE github_repos SET make_releases = 0').run();
      await pass();
      assert.equal(gh.releases.length, 0);
      db.prepare('UPDATE github_repos SET make_releases = 1').run();
      await pass();
      assert.equal(gh.releases.length, 1);
    });

    it('finds a fix that a person merged with a merge commit', async () => {
      merged(1, 30);
      gh.log = [commit('Fix it'), commit('Merge pull request #101 from acme/x', [1, 2])];
      await pass();
      assert.match(gh.releases[0].body, /Problem 1/);
    });

    it('releases when the last tag is from before the history was rewritten', async () => {
      merged(1, 30);
      gh.compareFails = Object.assign(error(404, 'x'), { reason: 'No common ancestor between v1.2.0 and mainsha1.' });
      await pass();
      assert.equal(gh.releases[0].tag, 'v1.2.9');
      assert.match(gh.releases[0].body, /Problem 1/);
      assert.doesNotMatch(gh.releases[0].body, /All changes/, 'GitHub cannot show that comparison');
    });

    it('does not release when the comparison fails for another reason', async () => {
      merged(1, 30);
      gh.compareFails = Object.assign(error(404, 'gone'), { reason: 'Not Found' });
      assert.deepEqual((await reviewer.runTask(ws, 'merge', REPO)).errors, ['release: gone']);
      assert.equal(gh.releases.length, 0);
    });

    it('says what changed, not that the issue was right', () => {
      const line = (body) => releaseNotes({ repo: REPO, web: 'w', last: '', tag: 'v1.0.0', fixes: [{ ref: 'issue#1', title: 'T', body, github_url: link('pull', 2) }] }).split('\n')[3];
      assert.equal(line('The issue is correct. The parser now skips empty rows. More.'), '  The parser now skips empty rows.');
      assert.equal(line('Confirmed: the menu stayed open. It now closes.'), '  The menu stayed open.');
      assert.equal(line('Confirmed: the issue is correct. The parser now skips empty rows.'), '  The parser now skips empty rows.');
      assert.equal(line('Also matches compounds (e.g. "x-key") now. More.'), '  Also matches compounds (e.g. "x-key") now.');
      assert.equal(line('src/db.js 1.2 now closes the file.'), '  src/db.js 1.2 now closes the file.');
      assert.equal(line('The issue is valid and the parser now skips empty rows.'), '  The issue is valid and the parser now skips empty rows.');
      assert.equal(line('The issue is real and reproducible. The parser now skips empty rows.'), '  The parser now skips empty rows.');
      assert.equal(line('The issue is correct.'), '', 'better nothing than that');
      assert.equal(line('Fixed. The parser now skips empty rows. More.'), '  Fixed. The parser now skips empty rows.', 'a short opener is not the whole note');
      assert.equal(line('1. The parser now skips empty rows.'), '  1. The parser now skips empty rows.');
      assert.equal(line('Confirmed: it broke. The parser now skips empty rows.'), '  It broke. The parser now skips empty rows.');
      assert.equal(line('Fixed.'), '  Fixed.');
    });

    it('picks the tag', () => {
      assert.equal(latestTag(['v0.9.0', 'v0.10.0', 'x']), 'v0.10.0');
      assert.equal(releaseTag(['0.51.11'], 'v0.47.0'), 'v0.51.11');
      assert.equal(releaseTag(['1.0.0'], '1.0.0'), '1.0.1');
      assert.equal(releaseTag([], ''), 'v0.1.0');
      assert.ok(releaseNotes({ repo: REPO, web: 'w', last: '', tag: 'v1.0.0', fixes: [], commits: [] }).length < 100);
    });
  });
});

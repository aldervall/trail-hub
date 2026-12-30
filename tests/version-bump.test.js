import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../src/db.js';
import { loadConfig } from '../src/config.js';
import { createGitHubReviewer } from '../src/github-review.js';
import { isNewer, nextPatch, planVersionBumps, readVersion, writeVersion } from '../src/version-bump.js';

const pkg = (version, extra = '') => `{\n  "name": "w",${extra}\n  "version": "${version}"\n}\n`;
const plan = (files, changed, base = files) => {
  const from = (set) => async (path) => (path in set ? { text: set[path], sha: `sha:${path}` } : null);
  return planVersionBumps({ changed, paths: Object.keys(files), read: from(files), readBase: from(base) });
};
const raised = ({ files }) => files.map((f) => [f.path, f.to]);

describe('raising the version', () => {
  it('raises the patch number of a plain version only', () => {
    assert.equal(nextPatch('1.2.9'), '1.2.10');
    assert.equal(nextPatch('v0.1.0'), 'v0.1.1');
    for (const v of ['1.2.3-beta.1', '1.2', '', 'workspace:*']) assert.equal(nextPatch(v), '');
    assert.ok(isNewer('1.2.10', '1.2.9'));
    assert.ok(!isNewer('1.2.9', '1.2.9'));
  });

  it('changes only the package\'s own version', () => {
    const nested = pkg('1.0.0', '\n  "tool": { "version": "1.0.0" },');
    assert.equal(writeVersion('package.json', nested, '1.0.1'), pkg('1.0.1', '\n  "tool": { "version": "1.0.0" },'));
    const toml = '[build]\nversion = "9.9.9"\n\n[project]\nname = "My_App"\nversion = "0.4.0" # keep\n\n[tool.x]\nversion = "0.4.0"\n';
    assert.equal(readVersion('pyproject.toml', toml), '0.4.0');
    assert.equal(writeVersion('pyproject.toml', toml, '0.4.1'), toml.replace('"0.4.0" # keep', '"0.4.1" # keep'));
    assert.equal(writeVersion('VERSION', '2.0.0\n', '2.0.1'), '2.0.1\n');
  });

  it('raises the root version, or the nearest package when the root has none, with its lock entry', async () => {
    const lock = JSON.stringify({ name: 'root', version: '1.0.0', packages: { '': { version: '1.0.0' }, 'node_modules/x': { version: '1.0.0' }, 'packages/a': { version: '1.0.0' } } }, null, 2);
    const files = { 'package.json': '{"private":true}', 'package-lock.json': lock, 'packages/a/package.json': pkg('1.0.0'), 'packages/a/src/i.js': '' };
    const a = await plan(files, ['packages/a/src/i.js']);
    assert.deepEqual(raised(a), [['packages/a/package.json', '1.0.1'], ['package-lock.json', '1.0.1']]);
    const locked = JSON.parse(a.files[1].content);
    assert.deepEqual([locked.version, locked.packages[''].version, locked.packages['node_modules/x'].version, locked.packages['packages/a'].version], ['1.0.0', '1.0.0', '1.0.0', '1.0.1']);

    const versioned = await plan({ ...files, 'package.json': pkg('1.0.0') }, ['packages/a/src/i.js']);
    assert.deepEqual(raised(versioned), [['package.json', '1.0.1'], ['package-lock.json', '1.0.1']]);
    const root = JSON.parse(versioned.files[1].content);
    assert.deepEqual([root.version, root.packages[''].version, root.packages['node_modules/x'].version, root.packages['packages/a'].version], ['1.0.1', '1.0.1', '1.0.0', '1.0.0']);
  });

  it('keeps Cargo.lock and uv.lock in step, so locked builds still pass', async () => {
    const cargo = await plan(
      { 'Cargo.toml': '[package]\nname = "app"\nversion = "0.1.0"\n', 'Cargo.lock': '[[package]]\nname = "dep"\nversion = "0.1.0"\n\n[[package]]\nname = "app"\nversion = "0.1.0"\n' },
      ['src/main.rs'],
    );
    assert.equal(cargo.files[1].content, '[[package]]\nname = "dep"\nversion = "0.1.0"\n\n[[package]]\nname = "app"\nversion = "0.1.1"\n');
    const uv = await plan({ 'pyproject.toml': '[project]\nname = "My_App"\nversion = "0.1.0"\n', 'uv.lock': '[[package]]\nname = "my-app"\nversion = "0.1.0"\n' }, ['a.py']);
    assert.match(uv.files[1].content, /version = "0\.1\.1"/);
  });

  it('leaves an already raised version alone, and says when there is none', async () => {
    assert.deepEqual(await plan({ 'package.json': pkg('1.0.1') }, ['a.js'], { 'package.json': pkg('1.0.0') }), { files: [], found: true });
    assert.deepEqual(await plan({ 'package.json': '{"name":"x"}' }, ['a.js']), { files: [], found: false });
  });
});

describe('the AI raises the version in its own PRs', () => {
  const dir = mkdtempSync(join(tmpdir(), 'trail-bump-'));
  let db;
  let config;
  const ws = { id: 'w1', slug: 'w', name: 'W' };
  const row = { full_name: 'acme/w', installation_id: '1', default_branch: 'main', auto_fix: 1, auto_merge: 1, review_prs: 0, bump_version: 1 };
  const branch = 'trail-local-ai/issue-5-base';

  before(() => {
    config = loadConfig({ DATA_DIR: dir, LOCAL_LLM_PRIMARY_URL: 'http://llm.test/v1', LOCAL_LLM_PRIMARY_MODEL: 'm' });
    db = openDatabase(join(dir, 'hub.sqlite'));
    const ts = new Date().toISOString();
    db.prepare("INSERT INTO teams (id, slug, name, created_at) VALUES ('t1', 't', 'T', ?)").run(ts);
    db.prepare("INSERT INTO workspaces (id, team_id, slug, name, created_at, updated_at) VALUES (?, 't1', ?, ?, ?, ?)").run(ws.id, ws.slug, ws.name, ts, ts);
  });
  after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  /** A tiny GitHub: `refs` maps a ref to its files; writes land on the branch. */
  function setup({ refs, behind = 0, ci = 'success', conflict = false }) {
    const calls = { writes: [], pulls: [], comments: [], merges: [], updates: [] };
    const issue = { number: 5, title: 'Bug', body: 'b', state: 'open', assignees: [], labels: [] };
    const pr = { number: 6, state: 'open', title: 'Fix', html_url: 'https://github.test/acme/w/pull/6', mergeable: true, created_at: new Date().toISOString(), head: { ref: branch, sha: 'headsha' }, base: { ref: 'main' } };
    const client = {
      getIssue: async () => issue,
      getTree: async (i, r, ref) => Object.keys(refs[ref]).map((path) => ({ path, type: 'blob' })),
      getFile: async (i, r, path, ref) => {
        if (!(path in refs[ref])) throw Object.assign(new Error('Not Found'), { status: 404 });
        return { path, sha: `${ref}:${path}`, text: refs[ref][path] };
      },
      getRef: async (i, r, ref) => (ref === 'main' ? { object: { sha: 'basesha' } } : null),
      createRef: async () => ({}),
      putFile: async (i, r, f) => (calls.writes.push(f), { commit: { sha: `w${calls.writes.length}` } }),
      createPull: async (i, r, p) => (calls.pulls.push(p), pr),
      getPull: async () => pr,
      getPullFiles: async () => [{ filename: 'a.js' }, { filename: 'package.json' }],
      getCheckRuns: async () => ({ check_runs: [{ status: 'completed', conclusion: ci }] }),
      getCombinedStatus: async () => ({ statuses: [] }),
      compare: async () => ({ behind_by: behind, merge_base_commit: { sha: 'basesha' } }),
      updateBranch: async (i, r, number, sha) => {
        if (conflict) throw Object.assign(new Error('merge conflict'), { status: 422 });
        calls.updates.push([number, sha]);
      },
      mergePull: async (i, r, number) => calls.merges.push(number),
      deleteBranch: async () => {},
      getPullCommits: async () => [{ author: { type: 'User' }, commit: { message: 'x' } }],
      createIssueComment: async (i, r, n, body) => (calls.comments.push(body), { html_url: 'c' }),
      addAssignee: async () => {},
    };
    const answer = { summary: 'Fixed.', can_fix: true, confidence: 0.95, patches: [{ path: 'a.js', edits: [{ find: 'let a = 1;', replace: 'const a = 1;' }] }] };
    const reviewer = createGitHubReviewer(db, config, {
      client,
      fetchImpl: async (url) => {
        if (String(url).includes('/embeddings')) throw new Error('no embeddings');
        return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(answer) } }] }), { status: 200, headers: { 'content-type': 'application/json' } });
      },
    });
    return { reviewer, calls, issue };
  }
  const at = (version) => ({ 'a.js': 'let a = 1;\n', 'package.json': pkg(version) });
  const versionWrites = (calls) => calls.writes.filter((w) => w.path === 'package.json').map((w) => [w.branch, JSON.parse(w.content).version]);

  it('in a fix PR, only where the repo asks for it', async () => {
    const refs = { main: at('1.0.0'), basesha: at('1.0.0') };
    const on = setup({ refs });
    assert.ok((await on.reviewer.solveIssue(ws, row, on.issue, { force: true })).pr);
    assert.deepEqual(versionWrites(on.calls), [[branch.replace('base', 'basesha'), '1.0.1']]);
    assert.match(on.calls.pulls[0].body, /Version raised: `package\.json` 1\.0\.0 → 1\.0\.1\./);

    const off = setup({ refs });
    assert.ok((await off.reviewer.solveIssue(ws, { ...row, bump_version: 0 }, off.issue, { force: true })).pr);
    assert.deepEqual(off.calls.writes.map((w) => w.path), ['a.js']);
  });

  it('once per PR when @AI-vall pushes another change to it', async () => {
    const fresh = setup({ refs: { [branch]: at('1.0.0'), headsha: at('1.0.0'), basesha: at('1.0.0') } });
    assert.ok((await fresh.reviewer.changePull(ws, row, 6, { request: 'x' })).pushed);
    assert.deepEqual(versionWrites(fresh.calls), [[branch, '1.0.1']]);
    const already = setup({ refs: { [branch]: at('1.0.1'), headsha: at('1.0.1'), basesha: at('1.0.0') } });
    assert.ok((await already.reviewer.changePull(ws, row, 6, { request: 'x' })).pushed);
    assert.deepEqual(already.calls.writes.map((w) => w.path), ['a.js']);
  });

  it('again before merging when another PR took the number', async () => {
    const ts = new Date().toISOString();
    db.prepare(
      `INSERT INTO github_findings (id, workspace_id, repo, kind, ref, severity, title, status, github_url, source_hash, created_at, updated_at)
       VALUES ('f1', 'w1', 'acme/w', 'issue_fix', 'issue#5', 'low', 't', 'posted', 'https://github.test/acme/w/pull/6', 'h', ?, ?)`,
    ).run(ts, ts);
    db.prepare(
      `INSERT INTO github_repos (workspace_id, full_name, installation_id, default_branch, enabled, review_prs, auto_merge, bump_version, created_at)
       VALUES ('w1', 'acme/w', '1', 'main', 1, 0, 1, 1, ?)`,
    ).run(ts);
    const merge = async (reviewer) => assert.deepEqual((await reviewer.runTask(ws, 'merge', 'acme/w')).errors, []);
    const behind = setup({ refs: { headsha: at('1.0.1'), main: at('1.0.1') }, behind: 2 });
    await merge(behind.reviewer);
    assert.deepEqual(behind.calls.merges, []);
    assert.deepEqual(behind.calls.updates, [[6, 'headsha']], 'main is merged in first');
    assert.deepEqual(behind.calls.writes, []);

    const level = setup({ refs: { headsha: at('1.0.1'), main: at('1.0.1') } });
    await merge(level.reviewer);
    assert.deepEqual(level.calls.merges, []);
    assert.deepEqual(versionWrites(level.calls), [[branch, '1.0.2']]);

    const moved = setup({ refs: { headsha: at('1.0.1'), main: at('1.2.0') }, behind: 5, ci: 'failure' });
    await merge(moved.reviewer);
    assert.deepEqual(versionWrites(moved.calls), [[branch, '1.2.0']], 'the same version on both sides cannot conflict');
    assert.deepEqual(moved.calls.updates, [[6, 'w1']]);
    assert.deepEqual(moved.calls.comments, [], 'a failed version check is not left to a person');

    const ready = setup({ refs: { headsha: at('1.0.2'), main: at('1.0.1') } });
    await merge(ready.reviewer);
    assert.deepEqual(ready.calls.merges, [6]);

    db.prepare("UPDATE github_findings SET status = 'posted' WHERE id = 'f1'").run();
    const stuck = setup({ refs: { headsha: at('1.0.1'), main: at('1.2.0') }, behind: 5, conflict: true });
    await merge(stuck.reviewer);
    assert.match(stuck.calls.comments[0], /could not bring it up to date/);
  });
});

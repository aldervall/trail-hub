import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../src/db.js';
import { loadConfig } from '../src/config.js';
import { createGitHubReviewer } from '../src/github-review.js';

const ws = { id: 'w1', slug: 'w', name: 'W' };
const url = (n) => `https://github.test/acme/w/pull/${n}`;

describe('combining the AI\'s own PRs', () => {
  let dir;
  let db;
  let gh;
  let reviewer;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'trail-combine-'));
    db = openDatabase(join(dir, 'hub.sqlite'));
    const ts = new Date().toISOString();
    db.prepare("INSERT INTO teams (id, slug, name, created_at) VALUES ('t1', 't', 'T', ?)").run(ts);
    db.prepare("INSERT INTO workspaces (id, team_id, slug, name, created_at, updated_at) VALUES ('w1', 't1', 'w', 'W', ?, ?)").run(ts, ts);
    db.prepare(
      `INSERT INTO github_repos (workspace_id, full_name, installation_id, default_branch, enabled, review_prs, auto_merge, created_at)
       VALUES ('w1', 'acme/w', '1', 'main', 1, 0, 1, ?)`,
    ).run(ts);
    gh = { pulls: new Map(), ci: {}, conflicts: new Set(), merges: [], comments: [], created: [], refs: [], deleted: [], joins: 0, next: 50 };
    const client = {
      getPull: async (i, r, n) => gh.pulls.get(n),
      getCheckRuns: async (i, r, sha) => ({ check_runs: gh.ci[sha] === 'none' ? [] : [{ status: 'completed', conclusion: gh.ci[sha] || 'success' }] }),
      getCombinedStatus: async () => ({ statuses: [] }),
      getRef: async () => ({ object: { sha: 'mainsha' } }),
      createRef: async (i, r, ref) => {
        if (gh.refuseRef) throw Object.assign(new Error('Reference already exists'), { status: 422 });
        gh.refs.push(ref);
      },
      mergeInto: async (i, r, { head }) => (gh.joins++, !gh.conflicts.has(head)),
      createPull: async (i, r, p) => {
        const number = gh.next++;
        gh.created.push(p);
        const pr = { number, state: 'open', title: p.title, body: p.body, html_url: url(number), mergeable: true, created_at: new Date().toISOString(), head: { ref: p.head, sha: `s${number}` } };
        gh.pulls.set(number, pr);
        return pr;
      },
      updatePull: async (i, r, n, fields) => Object.assign(gh.pulls.get(n), fields),
      mergePull: async (i, r, n) => gh.merges.push(n),
      deleteBranch: async (i, r, b) => gh.deleted.push(b),
      createIssueComment: async (i, r, n, body) => gh.comments.push([n, body]),
    };
    reviewer = createGitHubReviewer(db, loadConfig({ DATA_DIR: dir }), { client });
  });
  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const add = (n, { ci, conflict } = {}) => {
    const old = new Date(Date.now() - 3_600_000 + n).toISOString();
    gh.pulls.set(n, { number: n, state: 'open', title: `Fix ${n}`, html_url: url(n), mergeable: true, created_at: old, head: { ref: `trail-local-ai/issue-${n}-a`, sha: `s${n}` } });
    if (ci) gh.ci[`s${n}`] = ci;
    if (conflict) gh.conflicts.add(`s${n}`);
    db.prepare(
      `INSERT INTO github_findings (id, workspace_id, repo, kind, ref, title, body, status, github_url, source_hash, created_at, updated_at)
       VALUES (?, 'w1', 'acme/w', 'issue_fix', ?, ?, 'why', 'posted', ?, ?, ?, 'untouched')`,
    ).run(`f${n}`, `issue#${n}`, `Problem ${n}`, url(n), `h${n}`, old);
  };
  const pass = async () => assert.deepEqual((await reviewer.runTask(ws, 'merge', 'acme/w')).errors, []);
  const rows = () => Object.fromEntries(db.prepare("SELECT id, status, github_url AS u FROM github_findings ORDER BY id").all().map((r) => [r.id, [r.status, Number(r.u.split('/').at(-1))]]));

  it('puts the ready ones in one PR, closes the originals, and merges it on a later pass', async () => {
    add(1);
    add(2);
    add(3, { ci: 'failure' });
    await pass();
    assert.deepEqual(gh.merges, [], 'the combined PR needs its own CI run first');
    assert.equal(gh.created.length, 1);
    assert.match(gh.created[0].head, /^trail-local-ai\/combined-/);
    assert.equal(gh.created[0].title, '[Trail AI] 2 fixes: #1, #2');
    assert.match(gh.created[0].body, /Fixes #1: Problem 1\nwhy\n\nFixes #2: Problem 2/);
    assert.deepEqual([1, 2, 3].map((n) => gh.pulls.get(n).state), ['closed', 'closed', 'open']);
    assert.ok(gh.comments.some(([n, body]) => n === 1 && /Combined into #50/.test(body)));
    assert.deepEqual(rows(), { f1: ['posted', 50], f2: ['posted', 50], f3: ['checks_failed', 3] });
    assert.equal(db.prepare("SELECT updated_at AS u FROM github_findings WHERE id = 'f1'").get().u, 'untouched', 'does not use up today\'s fix limit again');

    await pass();
    assert.deepEqual(gh.merges, [50]);
    assert.deepEqual(rows().f2, ['merged', 50]);
  });

  it('adds later fixes to the open combined PR, also when a person does the merging', async () => {
    db.prepare('UPDATE github_repos SET auto_merge = 0').run();
    add(1);
    add(2);
    await pass();
    add(4);
    await pass();
    assert.equal(gh.created.length, 1);
    assert.equal(gh.pulls.get(50).title, '[Trail AI] 3 fixes: #1, #2, #4');
    assert.equal(gh.pulls.get(4).state, 'closed');
    await pass();
    assert.deepEqual(gh.merges, []);
  });

  it('merges a finished combined PR before taking in newer fixes, so a steady stream cannot hold it back', async () => {
    add(1);
    add(2);
    await pass();
    add(4);
    add(5);
    await pass();
    assert.deepEqual(gh.merges, [50]);
    assert.equal(gh.pulls.get(50).title, '[Trail AI] 2 fixes: #1, #2');
    assert.deepEqual([rows().f1, rows().f4, rows().f5], [['merged', 50], ['posted', 4], ['posted', 5]]);
    await pass();
    assert.deepEqual(rows().f5, ['posted', 51], 'the newer ones make the next combined PR');
  });

  it('leaves PRs that conflict on their own, and does not keep trying', async () => {
    db.prepare('UPDATE github_repos SET auto_merge = 0').run();
    add(1);
    add(2, { conflict: true });
    await pass();
    await pass();
    assert.equal(gh.joins, 2, 'tried once');
    assert.equal(gh.created.length, 0);
    assert.deepEqual(gh.deleted, [gh.refs[0].branch], 'the unused branch is removed');
    assert.deepEqual([1, 2].map((n) => gh.pulls.get(n).state), ['open', 'open']);
  });

  it('picks up a PR it already handed to a person, without repeating itself', async () => {
    add(1, { ci: 'none' });
    await pass();
    await pass();
    assert.deepEqual(rows().f1, ['needs_merge', 1]);
    assert.equal(gh.comments.length, 1);
    add(2, { ci: 'none' });
    await pass();
    assert.deepEqual(rows(), { f1: ['needs_merge', 50], f2: ['posted', 50] });
  });

  it('does not delete a combined branch it could not make', async () => {
    add(1);
    add(2);
    gh.refuseRef = true;
    assert.equal((await reviewer.runTask(ws, 'merge', 'acme/w')).errors.length, 1);
    assert.deepEqual(gh.deleted, []);
  });

  it('combines without CI too, but never merges that by itself', async () => {
    add(1, { ci: 'none' });
    add(2, { ci: 'none' });
    gh.ci.s50 = 'none';
    await pass();
    assert.equal(gh.created.length, 1);
    gh.pulls.get(50).created_at = new Date(0).toISOString();
    await pass();
    assert.deepEqual(gh.merges, []);
  });
});

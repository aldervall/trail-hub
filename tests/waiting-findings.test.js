import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../src/db.js';
import { loadConfig } from '../src/config.js';
import { createGitHubReviewer } from '../src/github-review.js';

const ws = { id: 'w1', slug: 'w', name: 'W' };

describe('opening issues for waiting findings', () => {
  let dir;
  let db;
  let issues;
  let changed;
  let make;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'trail-waiting-'));
    db = openDatabase(join(dir, 'hub.sqlite'));
    const ts = new Date().toISOString();
    db.prepare("INSERT INTO teams (id, slug, name, created_at) VALUES ('t1', 't', 'T', ?)").run(ts);
    db.prepare("INSERT INTO workspaces (id, team_id, slug, name, created_at, updated_at) VALUES ('w1', 't1', 'w', 'W', ?, ?)").run(ts, ts);
    db.prepare(
      `INSERT INTO github_repos (workspace_id, full_name, installation_id, default_branch, enabled, review_prs, sweep, created_at)
       VALUES ('w1', 'acme/w', '1', 'main', 1, 0, 1, ?)`,
    ).run(ts);
    issues = [];
    changed = new Set();
    const client = {
      listIssues: async (i, r, { state }) => issues.filter((x) => state === 'all' || x.state === state),
      createIssue: async (i, r, f) => {
        const issue = { number: issues.length + 1, state: 'open', html_url: `https://github.test/acme/w/issues/${issues.length + 1}`, ...f };
        issues.push(issue);
        return issue;
      },
      changedSince: async (i, r, { path }) => changed.has(path),
      getFile: async (i, r, path) => ({ path, text: 'one\ntwo\nthree\n' }),
    };
    make = (env = {}) => createGitHubReviewer(db, loadConfig({ DATA_DIR: dir, ...env }), { client });
  });
  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  let n = 0;
  const add = (title, { kind = 'sweep', severity = 'low', confidence = 0.85, path = `${title}.js`, line = null, extra = {} } = {}) =>
    db
      .prepare(
        `INSERT INTO github_findings (id, workspace_id, repo, kind, ref, path, line, severity, title, body, confidence, status, source_hash, extra_json, created_at, updated_at)
         VALUES (?, 'w1', 'acme/w', ?, 'main', ?, ?, ?, ?, 'why', ?, 'pending', ?, ?, ?, ?)`,
      )
      .run(title, kind, path, line, severity, title, confidence, `h${(n += 1)}`, JSON.stringify(extra), new Date().toISOString(), '');
  const status = (id) => db.prepare('SELECT status FROM github_findings WHERE id = ?').get(id).status;
  const pass = async (reviewer = make()) => assert.deepEqual((await reviewer.runTask(ws, 'merge', 'acme/w')).errors, []);
  const opened = () => issues.map((i) => i.title.replace('[Trail AI] ', ''));

  it('opens them most serious first, and tops up only as issues get solved', async () => {
    add('small');
    add('unsure', { severity: 'high', confidence: 0.7 });
    add('medium', { severity: 'medium' });
    add('grave', { severity: 'high' });
    const reviewer = make({ GITHUB_MAX_OPEN_ISSUES: '2' });
    await pass(reviewer);
    assert.deepEqual(opened(), ['grave', 'medium']);
    await pass(reviewer);
    assert.equal(issues.length, 2, 'full: nothing new');
    issues[0].state = 'closed';
    await pass(reviewer);
    assert.deepEqual(opened(), ['grave', 'medium', 'small']);
    assert.equal(status('unsure'), 'pending', 'left for a person');
    assert.equal(status('small'), 'posted');
  });

  it('sets aside a finding whose file changed, so a sweep can report it anew', async () => {
    add('old');
    const hash = () => db.prepare("SELECT source_hash AS h FROM github_findings WHERE id = 'old'").get().h;
    const before = hash();
    changed.add('old.js');
    await pass();
    assert.equal(issues.length, 0);
    assert.equal(status('old'), 'outdated');
    assert.notEqual(hash(), before);
  });

  it('opens one issue for the same place reported in different words', async () => {
    add('first wording', { path: 'a.js', line: 2, confidence: 0.95 });
    add('second wording', { path: 'a.js', line: 2 });
    await pass();
    assert.deepEqual(opened(), ['first wording']);
    assert.equal(status('second wording'), 'duplicate');
  });

  it('keeps the labels and sources the finding had', async () => {
    add('wide', { kind: 'cleanup', confidence: 0.95, extra: { scope: 'wide' } });
    add('better', { kind: 'research', extra: { sources: ['https://nodejs.org/api'] } });
    add('no source', { kind: 'research', confidence: 0.99 });
    await pass();
    assert.deepEqual(issues.map((i) => i.labels), [['trail-local-ai', 'cleanup', 'needs-human'], ['trail-local-ai', 'improvement']]);
    assert.match(issues[1].body, /https:\/\/nodejs\.org\/api/);
    assert.equal(status('no source'), 'pending');
  });

  it('stays off when sweeps or automatic issues are off', async () => {
    add('x');
    await pass(make({ GITHUB_AUTO_ISSUE: '0' }));
    await pass(make({ GITHUB_MAX_OPEN_ISSUES: '0' }));
    db.prepare('UPDATE github_repos SET sweep = 0').run();
    await pass();
    assert.equal(issues.length, 0);
  });
});

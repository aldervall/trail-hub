import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../src/db.js';
import { createUserWithStarterWorkspace } from '../src/auth.js';
import { listLearnings } from '../src/memory.js';
import {
  discoverTrailRepos,
  importIntoDatabase,
  importViaHttp,
  parseTrailMarkdown,
} from '../scripts/import-trail.js';

describe('Trail markdown importer', () => {
  it('parses frontmatter, touches, tags, and always_follow', () => {
    const md = `---
title: "Keep engine immutable"
author: Niklas
branch: feature/cards
scope: repo
always_follow: true
touches:
  - src/engine.js
  - tests/engine.test.js
---

## Decided
Always return new state objects.`;

    const parsed = parseTrailMarkdown(md, '2026-11-08-keep-engine.md');
    assert.equal(parsed.title, 'Keep engine immutable');
    assert.equal(parsed.author, 'Niklas');
    assert.equal(parsed.kind, 'rule');
    assert.equal(parsed.always_follow, true);
    assert.deepEqual(parsed.files, ['src/engine.js', 'tests/engine.test.js']);
    assert.ok(parsed.tags.includes('feature'));
    assert.ok(parsed.body.includes('Always return new state objects.'));
  });

  it('parses frontmatter when the closing --- has no trailing newline', () => {
    const parsed = parseTrailMarkdown(
      '---\ntitle: "Only front matter"\nalways_follow: true\ntouches:\n  - src/a.js\n---',
      '2026-11-08-fallback.md',
    );
    assert.equal(parsed.title, 'Only front matter');
    assert.equal(parsed.kind, 'rule');
    assert.deepEqual(parsed.files, ['src/a.js']);
    assert.equal(parsed.body, 'Only front matter');
  });

  it('discovers .trail/learnings across multiple repos and imports idempotently', () => {
    const root = mkdtempSync(join(tmpdir(), 'trail-import-test-'));
    try {
      const repoA = join(root, 'alpha-app', '.trail', 'learnings');
      const repoB = join(root, 'beta-api', '.trail', 'learnings');
      mkdirSync(repoA, { recursive: true });
      mkdirSync(repoB, { recursive: true });
      writeFileSync(
        join(repoA, '2026-11-01-first.md'),
        '---\ntitle: "Alpha decision"\ntouches:\n  - src/a.js\n---\n\nDetails for alpha.',
      );
      writeFileSync(
        join(repoB, '2026-11-02-second.md'),
        '---\ntitle: "Beta guardrail"\nalways_follow: true\n---\n\nDetails for beta.',
      );

      const found = discoverTrailRepos([root]);
      assert.equal(found.length, 2);

      const db = openDatabase(':memory:');
      createUserWithStarterWorkspace(db, {
        username: 'nial',
        password: 'password123',
        displayName: 'Niklas',
      });

      const firstRun = importIntoDatabase(db, found);
      assert.equal(firstRun.workspacesCreated, 2);
      assert.equal(firstRun.imported, 2);
      assert.equal(firstRun.skipped, 0);

      // Second run must skip duplicates cleanly
      const secondRun = importIntoDatabase(db, found);
      assert.equal(secondRun.workspacesCreated, 0);
      assert.equal(secondRun.imported, 0);
      assert.equal(secondRun.skipped, 2);

      const alphaWs = db.prepare("SELECT id FROM workspaces WHERE slug = 'alpha-app'").get();
      const alphaItems = listLearnings(db, alphaWs.id);
      assert.equal(alphaItems.length, 1);
      assert.deepEqual(alphaItems[0].files, ['src/a.js']);
      db.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('keeps the superseded or archived status of imported learnings', () => {
    const root = mkdtempSync(join(tmpdir(), 'trail-import-test-'));
    try {
      const dir = join(root, 'delta-app', '.trail', 'learnings');
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(dir, '2026-11-01-retired.md'),
        '---\ntitle: "Deploy through FTP"\nstatus: superseded\nalways_follow: true\n---\n\nUpload the build folder by hand.',
      );
      writeFileSync(
        join(dir, '2026-11-02-shelved.md'),
        '---\ntitle: "Weekly newsletter wording"\nstatus: archived\n---\n\nGreet subscribers by first name.',
      );
      writeFileSync(
        join(dir, '2026-11-03-current.md'),
        '---\ntitle: "Cache database queries"\n---\n\nStore results for one minute.',
      );
      const found = discoverTrailRepos([root]);
      const db = openDatabase(':memory:');
      createUserWithStarterWorkspace(db, { username: 'nial', password: 'password123', displayName: 'Niklas' });

      const firstRun = importIntoDatabase(db, found);
      assert.equal(firstRun.imported, 3);

      const ws = db.prepare("SELECT id FROM workspaces WHERE slug = 'delta-app'").get();
      const all = listLearnings(db, ws.id, { status: 'all' });
      const statusOf = (title) => all.find((l) => l.title === title)?.status;
      assert.equal(statusOf('Deploy through FTP'), 'superseded');
      assert.equal(statusOf('Weekly newsletter wording'), 'archived');
      assert.equal(statusOf('Cache database queries'), 'active');
      assert.deepEqual(
        listLearnings(db, ws.id).map((l) => l.title),
        ['Cache database queries'],
      );

      const secondRun = importIntoDatabase(db, found);
      assert.equal(secondRun.imported, 0);
      assert.equal(secondRun.skipped, 3);
      db.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('records a learning rejected by the save gate and imports the rest', () => {
    const root = mkdtempSync(join(tmpdir(), 'trail-import-test-'));
    try {
      const dir = join(root, 'epsilon-app', '.trail', 'learnings');
      mkdirSync(dir, { recursive: true });
      // Built at runtime so no token-like text is stored in the repo.
      const fakeToken = `ghp_${'a1B2c3D4e5F6'.repeat(3)}`;
      writeFileSync(
        join(dir, '2026-11-01-first.md'),
        '---\ntitle: "Cache database queries"\n---\n\nStore results for one minute.',
      );
      writeFileSync(
        join(dir, '2026-11-02-rejected.md'),
        `---\ntitle: "Deploy access"\n---\n\nSign in with ${fakeToken} before deploying.`,
      );
      writeFileSync(
        join(dir, '2026-11-03-last.md'),
        '---\ntitle: "Weekly newsletter wording"\n---\n\nGreet subscribers by first name.',
      );
      const db = openDatabase(':memory:');
      createUserWithStarterWorkspace(db, { username: 'nial', password: 'password123', displayName: 'Niklas' });

      const run = importIntoDatabase(db, discoverTrailRepos([root]));
      assert.equal(run.imported, 2);
      assert.equal(run.failed.length, 1);
      assert.match(run.failed[0].file, /2026-11-02-rejected\.md$/);
      assert.ok(run.failed[0].error);

      const ws = db.prepare("SELECT id FROM workspaces WHERE slug = 'epsilon-app'").get();
      assert.deepEqual(
        listLearnings(db, ws.id, { status: 'all' }).map((l) => l.title).sort(),
        ['Cache database queries', 'Weekly newsletter wording'],
      );
      db.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('continues the HTTP import after one learning is rejected by the server', async () => {
    const root = mkdtempSync(join(tmpdir(), 'trail-import-test-'));
    const realFetch = globalThis.fetch;
    try {
      const dir = join(root, 'zeta-app', '.trail', 'learnings');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, '2026-11-01-first.md'), '---\ntitle: "First"\n---\n\nOne.');
      writeFileSync(join(dir, '2026-11-02-rejected.md'), '---\ntitle: "Rejected"\n---\n\nTwo.');
      writeFileSync(join(dir, '2026-11-03-last.md'), '---\ntitle: "Last"\n---\n\nThree.');

      const posted = [];
      const reply = (status, data) => ({ ok: status < 400, status, json: async () => data });
      globalThis.fetch = async (url, { method, body }) => {
        if (method === 'POST') {
          const { title } = JSON.parse(body);
          posted.push(title);
          return title === 'Rejected' ? reply(400, { error: 'Not saved' }) : reply(201, {});
        }
        return String(url).endsWith('/api/v1/workspaces')
          ? reply(200, { workspaces: [{ slug: 'zeta-app' }] })
          : reply(200, { learnings: [] });
      };

      const run = await importViaHttp('http://trail.test', 'test-token', discoverTrailRepos([root]));
      assert.deepEqual(posted, ['First', 'Rejected', 'Last']);
      assert.equal(run.imported, 2);
      assert.equal(run.failed.length, 1);
      assert.match(run.failed[0].file, /2026-11-02-rejected\.md$/);
      assert.match(run.failed[0].error, /Not saved/);
    } finally {
      globalThis.fetch = realFetch;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('skips a learning file that cannot be read instead of aborting the import', () => {
    const root = mkdtempSync(join(tmpdir(), 'trail-import-test-'));
    try {
      const dir = join(root, 'gamma-app', '.trail', 'learnings');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, '2026-11-01-ok.md'), '---\ntitle: "Readable"\n---\n\nFine.');
      writeFileSync(join(dir, '2026-11-02-gone.md'), '---\ntitle: "Vanishes"\n---\n\nGone.');
      const found = discoverTrailRepos([root]);
      unlinkSync(join(dir, '2026-11-02-gone.md')); // discovered, then unreadable
      const db = openDatabase(':memory:');
      createUserWithStarterWorkspace(db, { username: 'nial', password: 'password123', displayName: 'Niklas' });
      const run = importIntoDatabase(db, found);
      assert.equal(run.imported, 1);
      assert.equal(run.failed.length, 1);
      assert.match(run.failed[0].file, /2026-11-02-gone\.md$/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

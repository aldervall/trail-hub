import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/server.js';
import {
  checkDiffAgainstMemories,
  normTerm,
  parseUnifiedDiff,
  secretReason,
  splitIdentifier,
  trailTerms,
} from '../src/memory-guard.js';
import { openDatabase } from '../src/db.js';
import { createUserWithStarterWorkspace } from '../src/auth.js';
import { createLearning, listLearnings } from '../src/memory.js';
import { indexLearnings, rankLearningsSemantic } from '../src/embeddings.js';

describe('semantic recall', () => {
  it('only ranks with vectors stored by the configured model', async () => {
    const db = openDatabase(':memory:');
    const { workspace, user } = createUserWithStarterWorkspace(db, {
      username: 'a',
      password: 'passw0rd-long-enough',
      displayName: 'A',
    });
    const author = { id: user.id, display_name: 'A' };
    createLearning(db, workspace.id, author, {
      title: 'Cache entries expire after one hour',
      body: 'Stale prices confused customers, so old entries are dropped hourly.',
      status: 'active',
    });
    createLearning(db, workspace.id, author, {
      title: 'Image thumbnails use a separate cache',
      body: 'Large pictures pushed other data out, so thumbnails live in their own store.',
      status: 'active',
    });
    const items = listLearnings(db, workspace.id, { status: 'active', excludePersonal: true });
    const fetchImpl = async () =>
      new Response(JSON.stringify({ data: [{ index: 0, embedding: [1, 0] }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    const rank = async (enabled) => {
      const config = { ai: { embeddings: { enabled, baseUrl: 'http://embed.test/v1', model: 'new-model' } } };
      const ranked = await rankLearningsSemantic(items, 'cache', { db, config, workspaceId: workspace.id, fetchImpl });
      return ranked.map((item) => item.id);
    };
    const lexical = await rank(false);
    assert.ok(lexical.length >= 2);
    const lastId = lexical.at(-1);
    const storeVector = (id, model, vector) =>
      db
        .prepare(
          `INSERT OR REPLACE INTO learning_embeddings (learning_id, workspace_id, model, content_hash, dim, vector_json, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(id, workspace.id, model, 'hash', 2, JSON.stringify(vector), new Date().toISOString());

    // A perfect match from another model must not move the learning
    storeVector(lastId, 'old-model', [1, 0]);
    assert.deepEqual(await rank(true), lexical);

    // The same vector from the configured model lifts it above an unrelated note
    storeVector(lexical[0], 'new-model', [0, 1]);
    storeVector(lastId, 'new-model', [1, 0]);
    assert.equal((await rank(true))[0], lastId);
  });

  it('keeps the lexical place of a personal note that has no vector', async () => {
    const db = openDatabase(':memory:');
    const { workspace, user } = createUserWithStarterWorkspace(db, {
      username: 'a',
      password: 'passw0rd-long-enough',
      displayName: 'A',
    });
    const author = { id: user.id, display_name: 'A' };
    const personalTitle = 'Cache entries expire after one hour';
    const teamTitle = 'Image thumbnails use a separate cache';
    createLearning(db, workspace.id, author, {
      title: personalTitle,
      body: 'Stale prices confused customers, so old entries are dropped hourly.',
      scope: 'personal',
      status: 'active',
    });
    createLearning(db, workspace.id, author, {
      title: teamTitle,
      body: 'Large pictures pushed other data out, so thumbnails live in their own store.',
      status: 'active',
    });
    const query = 'cache entries';
    const sent = [];
    const fetchImpl = async (_url, opts) => {
      const { input } = JSON.parse(opts.body);
      sent.push(...input);
      const data = input.map((text, index) => ({ index, embedding: text === query ? [1, 0] : [0.6, 0.8] }));
      return new Response(JSON.stringify({ data }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };
    const config = { ai: { embeddings: { enabled: true, baseUrl: 'http://embed.test/v1', model: 'personal-test-model' } } };
    const items = listLearnings(db, workspace.id, { status: 'active', viewerUserId: user.id });
    const rank = async () => {
      const ranked = await rankLearningsSemantic(items, query, { db, config, workspaceId: workspace.id, fetchImpl });
      return ranked.map((item) => item.title);
    };

    // No stored vectors at all: lexical order
    assert.deepEqual(await rank(), [personalTitle, teamTitle]);

    // Only the team note is sent to the embedder and gets a vector
    const result = await indexLearnings(db, config, { workspaceId: workspace.id, fetchImpl });
    assert.equal(result.indexed, 1);
    assert.ok(sent.some((text) => text.includes(teamTitle)));
    assert.ok(!sent.some((text) => text.includes(personalTitle)));

    // The indexed note's average similarity must not lift it above the personal note
    assert.deepEqual(await rank(), [personalTitle, teamTitle]);
  });
});

describe('deleted files in a diff', () => {
  const diff = [
    'diff --git a/src/app.js b/src/app.js',
    '--- a/src/app.js',
    '+++ b/src/app.js',
    '@@ -1,1 +1,1 @@',
    '-old app line',
    '+new app line',
    'diff --git a/src/auth.js b/src/auth.js',
    'deleted file mode 100644',
    '--- a/src/auth.js',
    '+++ /dev/null',
    '@@ -1,2 +0,0 @@',
    '-first auth line',
    '-second auth line',
  ].join('\n');

  it('lists a deleted file under its old path with its removed lines', () => {
    assert.deepEqual(parseUnifiedDiff(diff), [
      { path: 'src/app.js', added: [{ line: 1, text: 'new app line' }], removed: [{ text: 'old app line' }] },
      { path: 'src/auth.js', added: [], removed: [{ text: 'first auth line' }, { text: 'second auth line' }] },
    ]);
  });

  it('reports a conflict when a file named by an always_follow learning is deleted', () => {
    const result = checkDiffAgainstMemories({
      diff,
      learnings: [
        {
          id: 'keep-auth',
          kind: 'rule',
          status: 'active',
          always_follow: true,
          title: 'Sign-in stays in one module',
          body: 'Every login goes through the same module.',
          files: ['src/auth.js'],
        },
      ],
    });
    assert.equal(result.passed, false);
    assert.deepEqual(result.changed_files, ['src/app.js', 'src/auth.js']);
    assert.equal(result.conflicts.length, 1);
    assert.equal(result.conflicts[0].learning_id, 'keep-auth');
    assert.deepEqual(result.conflicts[0].matched_files, ['src/auth.js']);
  });
});

describe('Trail-Code parity memory logic', () => {
  let app;
  let baseUrl;
  let tempDir;
  let adminCookie;
  let memberCookie;
  let adminToken;
  let wsSlug;

  before(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'trail-memlogic-test-'));
    app = createApp({
      dataDir: tempDir,
      uploadsDir: join(tempDir, 'uploads'),
      dbPath: join(tempDir, 'trail.db'),
      port: 0,
      host: '127.0.0.1',
      publicUrl: 'https://trail.aldervall.se',
      cookieSecure: false,
    });
    await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${app.server.address().port}`;

    const setup = await fetch(`${baseUrl}/api/v1/auth/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'niklas',
        password: 'password123',
        team_name: 'Core Team',
        workspace_name: 'Incident Hub',
      }),
    });
    adminCookie = setup.headers.get('set-cookie').split(';')[0];
    const sData = await setup.json();
    wsSlug = sData.workspace.slug;

    // Create a teammate on the SAME team to test personal-scope privacy
    await fetch(`${baseUrl}/api/v1/users`, {
      method: 'POST',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'teammate',
        display_name: 'Teammate Dev',
        password: 'password123',
        team_id: sData.team.id,
      }),
    });
    const login = await fetch(`${baseUrl}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'teammate', password: 'password123' }),
    });
    memberCookie = login.headers.get('set-cookie').split(';')[0];

    const tok = await fetch(`${baseUrl}/api/v1/tokens`, {
      method: 'POST',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Laptop', workspace: wsSlug }),
    });
    adminToken = (await tok.json()).token;
  });

  after(async () => {
    await app.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('allows env-var references but not literal fallbacks after them', () => {
    for (const text of [
      'API_KEY: process.env.API_KEY',
      'const API_KEY = process.env.API_KEY;',
      'API_KEY = import.meta.env.VITE_API_KEY',
      'GITHUB_TOKEN = os.environ["GITHUB_TOKEN"]',
      'GITHUB_TOKEN = os.environ.get("GITHUB_TOKEN")',
      'GITHUB_TOKEN = os.getenv("GITHUB_TOKEN")',
      'GITHUB_TOKEN: ${{secrets.GITHUB_TOKEN}}',
      'GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}',
    ]) {
      assert.equal(secretReason(text), null, text);
    }
    for (const text of [
      'API_KEY = process.env.API_KEY || "real_secret_value_123456"',
      'DB_PASSWORD = os.environ.get("DB_PASSWORD", "real_secret_value_123456")',
      'API_KEY: process.env.API_KEY\nMY_TOKEN="real_secret_value_123456"',
    ]) {
      assert.ok(secretReason(text), text);
    }
  });

  it('detects secrets under quoted keys but allows placeholders there', () => {
    for (const text of [
      '{"DB_PASSWORD": "real_secret_value_123456"}',
      "'api_key': 'real_secret_value_123456'",
    ]) {
      assert.ok(secretReason(text), text);
    }
    for (const text of [
      '{"API_KEY": "${API_KEY}"}',
      '{"API_KEY": "<your-key>"}',
      '{"API_KEY": process.env.API_KEY}',
    ]) {
      assert.equal(secretReason(text), null, text);
    }
  });

  it('detects real secrets while allowing placeholders and git SHAs', () => {
    assert.ok(secretReason('Use sk-ant-api03-abcdefghijklmnopqrstuvwx in prod'));
    assert.ok(secretReason('Token: trl_HUVA81VT4XoLSaU8W5wUWmTT4bNNeNVB'));
    assert.ok(secretReason('https://admin:supersecretpass@db.internal/app'));
    assert.ok(secretReason('MY_API_KEY="real_secret_value_123456"'));
    assert.equal(secretReason('Set OPENAI_API_KEY=$OPENAI_API_KEY or <token>'), null);
    assert.equal(secretReason('Commit 418d9a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f fixed retries'), null);
  });

  it('detects OpenAI keys but allows hyphenated words starting with sk-', () => {
    for (const text of [
      'Use sk-aB3dE6gH9jK2mN5pQ8sT1vW4 in prod',
      'Use sk-proj-aB3dE6gH9jK2mN5pQ8sT1vW4 in prod',
      'Use sk-proj-abcdefghijklmnopqrstuvwx in prod',
    ]) {
      assert.ok(secretReason(text), text);
    }
    for (const text of [
      'See sk-learn-pipeline-with-custom-transformers for the setup',
      'sk-learn how to deploy the memory sync service',
    ]) {
      assert.equal(secretReason(text), null, text);
    }
  });

  it('detects a real secret that follows a placeholder or git SHA', () => {
    assert.ok(secretReason('Set OPENAI_API_KEY=$OPENAI_API_KEY and DB_PASSWORD=hunter2hunter2'));
    assert.ok(secretReason('API_KEY=your_api_key_here\nDB_PASSWORD=real_secret_value_123456'));
    assert.ok(
      secretReason('TOKEN=418d9a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f\nDB_PASSWORD=real_secret_value_123456'),
    );
    assert.ok(
      secretReason('Authorization: Bearer your_access_token_here\nAuthorization: Bearer real_secret_value_123456'),
    );
    assert.equal(secretReason('API_KEY=your_api_key_here\nDB_PASSWORD=<your-password>'), null);
  });

  it('detects passwords in database URLs but allows URLs without credentials', () => {
    for (const text of [
      'DATABASE_URL=postgres://app:Zk49vQp7LmX2@db.internal:5432/app',
      'postgresql://app:Zk49vQp7LmX2@db.internal/app',
      'mysql://app:Zk49vQp7LmX2@db.internal:3306/app',
      'mongodb+srv://app:Zk49vQp7LmX2@cluster0.internal/app',
      'redis://:Zk49vQp7LmX2@cache.internal:6379/0',
      'amqps://app:Zk49vQp7LmX2@queue.internal/jobs',
    ]) {
      assert.ok(secretReason(text), text);
    }
    for (const text of ['postgres://localhost:5432/app', 'redis://cache.internal:6379/0']) {
      assert.equal(secretReason(text), null, text);
    }
  });

  it('allows placeholder passwords in URLs but still detects real ones', () => {
    for (const text of [
      'postgres://app:${DB_PASSWORD}@db:5432/app',
      'DATABASE_URL=postgres://app:${DB_PASSWORD}@db:5432/app',
      'postgres://app:<your-password>@db/app',
    ]) {
      assert.equal(secretReason(text), null, text);
    }
    for (const text of [
      'postgres://app:${DB_PASSWORD}@db,postgres://app:Zk49vQp7LmX2@db.internal/app',
      'https://app:418d9a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f@git.internal/app',
    ]) {
      assert.ok(secretReason(text), text);
    }
  });

  it('splits camelCase/snake_case identifiers and folds plurals/verbs', () => {
    assert.deepEqual(splitIdentifier('NormalizeBox'), ['Normalize', 'Box']);
    assert.deepEqual(splitIdentifier('max_retries'), ['max', 'retries']);
    assert.equal(normTerm('retries'), 'retry');
    assert.equal(normTerm('caching'), 'cach');
  });

  it('ignores punctuation around words when building terms', () => {
    assert.deepEqual(trailTerms('Cache retries.'), trailTerms('Cache retries'));
    assert.deepEqual(trailTerms('Cache -- retries.'), ['cache', 'retry']);
  });

  it('drops stop words that end in s', () => {
    assert.deepEqual(trailTerms('this always does'), []);
    assert.deepEqual(trailTerms('This Always retries'), ['retry']);
  });

  it('does not report a conflict when a diff shares only stop words with a rule', () => {
    const rule = {
      id: 'rule-1',
      status: 'active',
      kind: 'rule',
      always_follow: true,
      title: 'Never skip this step',
      body: 'Always ask first.',
      files: [],
    };
    const check = (comment) =>
      checkDiffAgainstMemories({
        diff: [
          'diff --git a/src/worker.js b/src/worker.js',
          '--- a/src/worker.js',
          '+++ b/src/worker.js',
          '@@ -1,1 +1,2 @@',
          ' const a = 1;',
          `+// ${comment}`,
        ].join('\n'),
        learnings: [rule],
      });

    const unrelated = check('this is always set');
    assert.equal(unrelated.passed, true);
    assert.deepEqual(unrelated.conflicts, []);

    // Real shared terms still conflict
    assert.equal(check('skip this step').passed, false);
  });

  it('refuses secrets, status logs, and duplicates on save_learning unless superseded', async () => {
    // Secret refused (HTTP 422)
    const sec = await fetch(`${baseUrl}/api/v1/workspaces/${wsSlug}/learnings`, {
      method: 'POST',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'API setup',
        body: 'Export ANTHROPIC_API_KEY=sk-ant-1234567890abcdefghijklmnop',
      }),
    });
    assert.equal(sec.status, 422);

    // Status diary refused
    const diary = await fetch(`${baseUrl}/api/v1/workspaces/${wsSlug}/learnings`, {
      method: 'POST',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'Finishing PR #42',
        body: 'PR #42 is open and not merged yet.',
      }),
    });
    assert.equal(diary.status, 422);

    // Valid durable learning succeeds
    const ok = await fetch(`${baseUrl}/api/v1/workspaces/${wsSlug}/learnings`, {
      method: 'POST',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'Retry backoff must never exceed 30 seconds',
        body: 'Because upstream HTTP timeouts drop at 35s, clamp RetryBackoff to 30s.',
        kind: 'rule',
        always_follow: true,
        repo: 'incident-hub',
        files: ['src/worker/retry_backoff.js'],
      }),
    });
    assert.equal(ok.status, 201);
    const first = (await ok.json()).learning;

    // Duplicate refused without replaces_id
    const dup = await fetch(`${baseUrl}/api/v1/workspaces/${wsSlug}/learnings`, {
      method: 'POST',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'Retry backoff must never exceed 30 seconds',
        body: 'Clamp retry backoff to 30s because upstream times out.',
        files: ['src/worker/retry_backoff.js'],
      }),
    });
    assert.equal(dup.status, 422);

    // Superseding with replaces_id succeeds and marks old superseded
    const rep = await fetch(`${baseUrl}/api/v1/workspaces/${wsSlug}/learnings`, {
      method: 'POST',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'Retry backoff must never exceed 25 seconds',
        body: 'Lowered cap to 25s because load balancer times out at 30s.',
        kind: 'rule',
        always_follow: true,
        repo: 'incident-hub',
        files: ['src/worker/retry_backoff.js'],
        replaces_id: first.id,
      }),
    });
    assert.equal(rep.status, 201);
  });

  it('keeps personal-scope learnings private to their author even within the same team', async () => {
    const res = await fetch(`${baseUrl}/api/v1/workspaces/${wsSlug}/learnings`, {
      method: 'POST',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'Use local GPUStack endpoint on my ZBook',
        body: 'My personal laptop reaches GPUStack on 10.10.0.21 directly.',
        scope: 'personal',
      }),
    });
    assert.equal(res.status, 201);

    const adminList = await (
      await fetch(`${baseUrl}/api/v1/workspaces/${wsSlug}/learnings`, {
        headers: { Cookie: adminCookie },
      })
    ).json();
    assert.ok(adminList.learnings.some((l) => l.scope === 'personal'));

    const teammateList = await (
      await fetch(`${baseUrl}/api/v1/workspaces/${wsSlug}/learnings`, {
        headers: { Cookie: memberCookie },
      })
    ).json();
    assert.ok(!teammateList.learnings.some((l) => l.scope === 'personal'));
  });

  it('checks unified git diffs against live guardrails and exposes check_diff & team_overview over MCP', async () => {
    const diff = `diff --git a/src/worker/retry_backoff.js b/src/worker/retry_backoff.js
+++ b/src/worker/retry_backoff.js
@@ -10,2 +10,3 @@
-const MAX_RETRY_BACKOFF = 25_000;
+const MAX_RETRY_BACKOFF = 60_000;
`;

    // Via REST
    const restCheck = await (
      await fetch(`${baseUrl}/api/v1/workspaces/${wsSlug}/check`, {
        method: 'POST',
        headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ diff, repo: 'incident-hub' }),
      })
    ).json();
    assert.equal(restCheck.passed, false);
    assert.equal(restCheck.conflicts.length, 1);
    assert.ok(restCheck.conflicts[0].title.includes('25 seconds'));

    // Via MCP check_diff & team_overview
    const mcpCheck = await (
      await fetch(`${baseUrl}/mcp?workspace=${wsSlug}`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${adminToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'check_diff', arguments: { diff, repo: 'incident-hub' } },
        }),
      })
    ).json();
    const parsedCheck = JSON.parse(mcpCheck.result.content[0].text);
    assert.equal(parsedCheck.passed, false);
    assert.equal(parsedCheck.conflicts.length, 1);

    const mcpTeam = await (
      await fetch(`${baseUrl}/mcp?workspace=${wsSlug}`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${adminToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'team_overview', arguments: {} },
        }),
      })
    ).json();
    const parsedTeam = JSON.parse(mcpTeam.result.content[0].text);
    assert.ok(parsedTeam.total_active >= 2);
    assert.ok(parsedTeam.always_follow_count >= 1);
  });

  it("lets a personal note replace only the author's own personal note", async () => {
    const save = (cookie, payload) =>
      fetch(`${baseUrl}/api/v1/workspaces/${wsSlug}/learnings`, {
        method: 'POST',
        headers: { Cookie: cookie, 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
    const activeIds = async () => {
      const list = await (
        await fetch(`${baseUrl}/api/v1/workspaces/${wsSlug}/learnings`, {
          headers: { Cookie: adminCookie },
        })
      ).json();
      return list.learnings.filter((l) => l.status === 'active').map((l) => l.id);
    };

    const teamRes = await save(adminCookie, {
      title: 'Invoice exports use semicolon separators',
      body: 'Swedish Excel reads commas as decimals, so invoice exports must use semicolons.',
      scope: 'team',
    });
    assert.equal(teamRes.status, 201);
    const teamNote = (await teamRes.json()).learning;

    const ownRes = await save(adminCookie, {
      title: 'Prefer the dark terminal palette at night',
      body: 'The bright palette causes glare on my monitor, so my shell profile selects dark colours.',
      scope: 'personal',
    });
    assert.equal(ownRes.status, 201);
    const ownNote = (await ownRes.json()).learning;

    // A personal note cannot hide a team note
    const overTeam = await save(adminCookie, {
      title: 'My spreadsheet opens tab separated files',
      body: 'LibreOffice on my laptop detects tabs automatically, so I choose that format locally.',
      scope: 'personal',
      replaces_id: teamNote.id,
    });
    assert.equal(overTeam.status, 422);
    assert.ok((await activeIds()).includes(teamNote.id));

    // Nobody can replace another person's personal note, whatever the new scope is
    for (const scope of ['personal', 'team']) {
      const overOther = await save(memberCookie, {
        title: 'Choose a light editor theme outdoors',
        body: 'Sunlight washes out low contrast themes, so a light theme is easier to read.',
        scope,
        replaces_id: ownNote.id,
      });
      assert.notEqual(overOther.status, 201);
      assert.ok((await activeIds()).includes(ownNote.id));
    }

    // Replacing your own personal note still works
    const overOwn = await save(adminCookie, {
      title: 'Prefer the dim terminal palette at night',
      body: 'The dark palette causes eye strain on my new monitor, so my shell profile selects dim colours.',
      scope: 'personal',
      replaces_id: ownNote.id,
    });
    assert.equal(overOwn.status, 201);
    const newNote = (await overOwn.json()).learning;
    const active = await activeIds();
    assert.ok(active.includes(newNote.id));
    assert.ok(!active.includes(ownNote.id));
  });
});

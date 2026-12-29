import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/server.js';
import {
  checkDiffAgainstMemories,
  normTerm,
  secretReason,
  splitIdentifier,
  trailTerms,
} from '../src/memory-guard.js';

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
});

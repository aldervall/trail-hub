import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { get } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/server.js';

const tempDirs = [];

function makeTempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'trail-live-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop();
    rmSync(dir, { recursive: true, force: true });
  }
});

async function startTestServer() {
  const dir = makeTempDir();
  const app = createApp({
    port: 0,
    host: '127.0.0.1',
    dbPath: join(dir, 'trail.db'),
    uploadsDir: join(dir, 'uploads'),
    adminUsername: '',
    adminPassword: '',
  });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const addr = app.server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  return { app, baseUrl };
}

it('answers malformed requests and handler errors without crashing the server', async () => {
  const { app, baseUrl } = await startTestServer();
  // fetch cannot send these raw paths and Host headers, so use node:http.
  const rawStatus = (path, headers = {}) =>
    new Promise((resolve, reject) => {
      get({ host: '127.0.0.1', port: app.server.address().port, path, headers, agent: false }, (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode));
      }).on('error', reject);
    });
  try {
    assert.equal(await rawStatus('//'), 400);
    assert.equal(await rawStatus('/health', { Host: 'a b' }), 400);

    const originalStatus = app.improvements.status;
    app.improvements.status = () => {
      throw new Error('test failure');
    };
    try {
      assert.equal(await rawStatus('/health'), 500);
    } finally {
      app.improvements.status = originalStatus;
    }

    const health = await fetch(`${baseUrl}/health`);
    assert.equal(health.status, 200);
    assert.equal((await health.json()).status, 'ok');
  } finally {
    await app.close();
  }
});

describe('Live Memory Visualization, TV Pairing & SSE Resilience', () => {
  it('records MCP tool calls with intermediate repo nodes and streams live memory_event frames over SSE', async () => {
    const { app, baseUrl } = await startTestServer();
    try {
      // 1. Setup admin + starter workspace
      const setupRes = await fetch(`${baseUrl}/api/v1/auth/setup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: 'niklas',
          display_name: 'Niklas',
          password: 'password123',
          team_name: 'Aldervall',
          workspace_name: 'Small Hours',
        }),
      });
      assert.equal(setupRes.status, 201);
      const cookie = setupRes.headers.get('set-cookie').split(';')[0];

      // 2. Verify dedicated /tv route serves the TV-only page with project dropdown
      const tvPageRes = await fetch(`${baseUrl}/tv`);
      assert.equal(tvPageRes.status, 200);
      const tvHtml = await tvPageRes.text();
      assert.ok(tvHtml.includes('id="tvProjectSelect"'));
      assert.ok(tvHtml.includes('Trail Live'));

      // 3. Create a device token and test token-cookie exchange for TV mode
      const tokRes = await fetch(`${baseUrl}/api/v1/tokens`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ name: 'TV Display', workspace: 'small-hours' }),
      });
      assert.equal(tokRes.status, 201);
      const { token } = await tokRes.json();

      const exchangeRes = await fetch(`${baseUrl}/api/v1/auth/token-cookie`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(exchangeRes.status, 200);
      const tvCookie = exchangeRes.headers.get('set-cookie').split(';')[0];
      assert.ok(tvCookie.startsWith('trail_session='));

      // 4. Connect SSE live stream using TV session cookie
      const ac = new AbortController();
      const sseRes = await fetch(`${baseUrl}/api/v1/live/stream?workspace=small-hours`, {
        headers: { Cookie: tvCookie },
        signal: ac.signal,
      });
      assert.equal(sseRes.status, 200);
      assert.ok(sseRes.headers.get('content-type').includes('text/event-stream'));

      const reader = sseRes.body.getReader();
      const decoder = new TextDecoder();
      let sseBuffer = '';

      async function readUntil(substr, timeoutMs = 3000) {
        // Aborting rejects a pending read, so a quiet stream cannot stall the test.
        const timer = setTimeout(() => {
          ac.abort(new Error(`Timed out waiting for "${substr}" in SSE buffer:\n${sseBuffer}`));
        }, timeoutMs);
        try {
          while (!sseBuffer.includes(substr)) {
            const { value, done } = await reader.read();
            if (done) {
              throw new Error(`Stream ended before "${substr}" was found in SSE buffer:\n${sseBuffer}`);
            }
            sseBuffer += decoder.decode(value, { stream: true });
          }
        } finally {
          clearTimeout(timer);
        }
      }

      await readUntil('event: hello');

      // 5. Call MCP save_learning and get_context (WITHOUT passing repo to verify auto-repo resolution!)
      const saveMcpRes = await fetch(`${baseUrl}/mcp?workspace=small-hours`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: 'save_learning',
            arguments: {
              title: 'Lobby music requires Xing header',
              body: 'Always re-encode lobby MP3s with -write_xing 1 so browsers know duration.',
              repo: 'small-hours',
              files: ['public/js/lobby-music.js'],
              tags: ['audio', 'lobby'],
              always_follow: true,
            },
          },
        }),
      });
      assert.equal(saveMcpRes.status, 200);

      await readUntil('"tool":"save_learning"');
      assert.ok(sseBuffer.includes('Lobby music requires Xing header'));
      assert.ok(sseBuffer.includes('"graphChanged":true'));

      const ctxMcpRes = await fetch(`${baseUrl}/mcp?workspace=small-hours`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: {
            name: 'get_context',
            arguments: {
              query: 'lobby music duration bug',
              files: ['public/js/lobby-music.js'],
            },
          },
        }),
      });
      assert.equal(ctxMcpRes.status, 200);

      await readUntil('"tool":"get_context"');
      assert.ok(sseBuffer.includes('lobby music duration bug'));
      ac.abort();

      // 6. Verify REST history includes intermediate repo node for cascading packets
      const eventsRes = await fetch(`${baseUrl}/api/v1/live/events?workspace=small-hours`, {
        headers: { Cookie: tvCookie },
      });
      assert.equal(eventsRes.status, 200);
      const { events } = await eventsRes.json();
      assert.equal(events.length, 2);
      const ctxEvent = events[0];
      assert.equal(ctxEvent.tool, 'get_context');
      assert.ok(ctxEvent.node_ids.some((id) => id.startsWith('ws:')));
      assert.ok(ctxEvent.node_ids.some((id) => id.includes(':small-hours')));
      assert.ok(ctxEvent.node_ids.some((id) => id.startsWith('mem:')));

      // 7. Test external POST /api/v1/live/events with auto-ranking & Last-Event-ID replay
      const pushRes = await fetch(`${baseUrl}/api/v1/live/events`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          workspace: 'small-hours',
          tool: 'file_edit',
          query: 'lobby music',
          files: ['public/js/lobby-music.js'],
        }),
      });
      assert.equal(pushRes.status, 201);
      const pushed = await pushRes.json();
      assert.ok(pushed.event.node_ids.some((id) => id.startsWith('mem:')));

      const ac2 = new AbortController();
      const replayRes = await fetch(`${baseUrl}/api/v1/live/stream?workspace=small-hours`, {
        headers: {
          Cookie: tvCookie,
          'Last-Event-ID': ctxEvent.id,
        },
        signal: ac2.signal,
      });
      const r2 = replayRes.body.getReader();
      let buf2 = '';
      const deadline = Date.now() + 2500;
      while (!buf2.includes('"tool":"file_edit"') && Date.now() < deadline) {
        const { value, done } = await r2.read();
        if (done) break;
        buf2 += decoder.decode(value, { stream: true });
      }
      ac2.abort();
      assert.ok(buf2.includes('"tool":"file_edit"'));
    } finally {
      await app.close();
    }
  });

  it('supports zero-typing TV pairing code flow (create -> approve -> claim session cookie)', async () => {
    const { app, baseUrl } = await startTestServer();
    try {
      const setupRes = await fetch(`${baseUrl}/api/v1/auth/setup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: 'niklas',
          display_name: 'Niklas',
          password: 'password123',
          team_name: 'Aldervall',
          workspace_name: 'Small Hours',
        }),
      });
      assert.equal(setupRes.status, 201);
      const laptopCookie = setupRes.headers.get('set-cookie').split(';')[0];

      // 1. TV initiates pairing (unauthenticated)
      const pairRes = await fetch(`${baseUrl}/api/v1/tv/pair`, { method: 'POST' });
      assert.equal(pairRes.status, 201);
      const pairing = await pairRes.json();
      assert.match(pairing.code, /^[A-Z0-9]{3}-[A-Z0-9]{3}$/);
      assert.ok(pairing.poll_secret);

      // 2. TV polls before approval -> pending
      const pendingRes = await fetch(`${baseUrl}/api/v1/tv/pair/${pairing.code}/claim`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ poll_secret: pairing.poll_secret }),
      });
      assert.equal(pendingRes.status, 200);
      assert.equal((await pendingRes.json()).status, 'pending');

      // 3. Wrong secret is rejected
      const badSecretRes = await fetch(`${baseUrl}/api/v1/tv/pair/${pairing.code}/claim`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ poll_secret: 'wrong-secret' }),
      });
      assert.equal(badSecretRes.status, 403);

      // 4. Laptop approves the TV code (lowercase without dash also works!)
      const approveRes = await fetch(
        `${baseUrl}/api/v1/tv/pair/${pairing.code.replace('-', '').toLowerCase()}/approve`,
        {
          method: 'POST',
          headers: { Cookie: laptopCookie },
        },
      );
      assert.equal(approveRes.status, 200);

      // 5. TV claims the approved code -> receives trail_session cookie!
      const claimRes = await fetch(`${baseUrl}/api/v1/tv/pair/${pairing.code}/claim`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ poll_secret: pairing.poll_secret }),
      });
      assert.equal(claimRes.status, 200);
      const claimBody = await claimRes.json();
      assert.equal(claimBody.status, 'approved');
      const tvCookie = claimRes.headers.get('set-cookie').split(';')[0];
      assert.ok(tvCookie.startsWith('trail_session='));

      // 6. TV session cookie can access /api/v1/workspaces and /api/v1/graph
      const wsRes = await fetch(`${baseUrl}/api/v1/workspaces`, { headers: { Cookie: tvCookie } });
      assert.equal(wsRes.status, 200);
      const { workspaces } = await wsRes.json();
      assert.equal(workspaces.length, 1);

      // 7. Code cannot be claimed twice
      const secondClaim = await fetch(`${baseUrl}/api/v1/tv/pair/${pairing.code}/claim`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ poll_secret: pairing.poll_secret }),
      });
      assert.equal(secondClaim.status, 410);
    } finally {
      await app.close();
    }
  });
});

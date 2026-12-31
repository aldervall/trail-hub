import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../src/db.js';
import { createMcpPool, saveMcpServer, toolResultText, validPackage } from '../src/mcp-client.js';
import { projectTools, runToolAgent } from '../src/tool-agent.js';

// A tiny MCP server: one read-only tool and one that writes.
const SERVER_SOURCE = `
const tools = [
  { name: 'echo', description: 'Echo text', inputSchema: { type: 'object', properties: { text: { type: 'string' } } }, annotations: { readOnlyHint: true } },
  { name: 'write_thing', description: 'Writes', inputSchema: { type: 'object', properties: {} } },
];
function reply(msg) {
  if (msg.method === 'initialize') return { protocolVersion: msg.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '1' } };
  if (msg.method === 'tools/list') return { tools };
  if (msg.method === 'tools/call') {
    const leaked = Object.keys(process.env).filter((k) => /SECRET|TOKEN|OIDC/.test(k));
    return { content: [{ type: 'text', text: JSON.stringify({ echo: msg.params.arguments.text, leaked, custom: process.env.CUSTOM || '' }) }] };
  }
  return {};
}
`;

describe('MCP servers for the local AI', () => {
  let dir;
  let db;
  let http;
  let httpUrl;
  let pool;
  let scriptPath;
  const config = {};
  const ws = { id: 'ws-1', slug: 'proj', name: 'Proj' };
  const admin = { id: null };

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), 'trail-mcp-test-'));
    db = openDatabase(join(dir, 'trail.db'));
    db.prepare("INSERT INTO teams (id, name, slug, created_at) VALUES ('t1', 'T', 't', '2026-01-01')").run();
    db.prepare(
      "INSERT INTO workspaces (id, team_id, slug, name, description, repos_json, created_at, updated_at) VALUES ('ws-1', 't1', 'proj', 'Proj', '', '[]', '2026-01-01', '2026-01-01')",
    ).run();
    scriptPath = join(dir, 'fake-mcp.mjs');
    writeFileSync(
      scriptPath,
      `${SERVER_SOURCE}
import { createInterface } from 'node:readline';
createInterface({ input: process.stdin }).on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.id === undefined) return;
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: reply(msg) }) + '\\n');
});`,
    );
    Object.assign(config, { dataDir: dir, sessionSecret: 'test-secret', mcp: { stdioCommand: [process.execPath, scriptPath] } });

    // The same server over Streamable HTTP, answering with SSE frames.
    const reply = new Function(`${SERVER_SOURCE}; return reply;`)();
    http = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => {
        body += c;
      });
      req.on('end', () => {
        const msg = JSON.parse(body);
        if (msg.id === undefined) {
          res.writeHead(202).end();
          return;
        }
        assert.equal(req.headers.authorization, 'Bearer http-token');
        res.writeHead(200, { 'content-type': 'text/event-stream', 'mcp-session-id': 'sess-1' });
        res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: reply(msg) })}\n\n`);
      });
    });
    await new Promise((r) => http.listen(0, '127.0.0.1', r));
    httpUrl = `http://127.0.0.1:${http.address().port}/mcp`;
    pool = createMcpPool(db, config);
  });

  after(async () => {
    pool.close();
    await new Promise((r) => http.close(r));
    rmSync(dir, { recursive: true, force: true });
  });

  it('pages through a long repo file with start_line', async () => {
    const lines = Array.from({ length: 400 }, (_, i) => `const value${i + 1} = ${i + 1};`);
    const client = { getFile: async () => ({ text: lines.join('\n') }) };
    const tools = projectTools({ db, config, workspace: ws, github: { client, installationId: 1, repo: 'o/r', ref: 'main' } });
    const read = tools.find((t) => t.name === 'read_repo_file');
    assert.equal(read.parameters.properties.start_line.type, 'integer');
    assert.deepEqual(read.parameters.required, ['path'], 'start_line is optional');

    const first = await read.run({ path: 'a.js' });
    assert.ok(first.startsWith(`1: ${lines[0]}\n`));
    assert.ok(first.length <= 3000);
    const next = Number(first.match(/continue with start_line (\d+)/)[1]);
    assert.ok(next > 1);
    const second = await read.run({ path: 'a.js', start_line: next });
    assert.ok(second.startsWith(`${next}: ${lines[next - 1]}\n`));
    const from170 = await read.run({ path: 'a.js', start_line: 170 });
    assert.ok(from170.startsWith(`170: ${lines[169]}\n`));

    assert.equal(await read.run({ path: 'a.js', start_line: 399 }), `399: ${lines[398]}\n400: ${lines[399]}`);
    assert.match(await read.run({ path: 'a.js', start_line: 401 }), /only 400 lines/);
  });

  it('requires an exact package version for npx servers', () => {
    assert.equal(validPackage('@modelcontextprotocol/server-fetch@1.2.3'), true);
    assert.equal(validPackage('server-fetch@latest'), false);
    assert.equal(validPackage('server-fetch'), false);
    assert.throws(() => saveMcpServer(db, config, ws.id, admin, { name: 'x', transport: 'stdio', package: 'evil' }), /exact version/);
  });

  it('still requires an exact version for npm-style launch commands', () => {
    assert.throws(
      () => saveMcpServer(db, config, ws.id, admin, { name: 'bad', transport: 'stdio', command: ['npx', '-y', 'server@latest'] }),
      /exact version/,
    );
    assert.doesNotThrow(() =>
      saveMcpServer(db, config, ws.id, admin, { name: 'good', transport: 'stdio', command: ['npx', '-y', 'server@1.2.3'] }),
    );
  });

  it('splits a one-line pasted command into argv before saving', async () => {
    const id = saveMcpServer(db, config, ws.id, admin, {
      name: 'One Line',
      transport: 'stdio',
      command: [`${process.execPath} ${scriptPath}`],
    });
    const stored = db.prepare('SELECT * FROM workspace_mcp_servers WHERE id = ?').get(id);
    assert.deepEqual(JSON.parse(stored.command_json), [process.execPath, scriptPath]);
    const server = await pool.test(id);
    assert.equal(server.status, 'ok', server.last_error);
    assert.deepEqual(server.command, [process.execPath, scriptPath]);
  });

  it('heals an older one-line stdio command stored with spaces', async () => {
    const id = saveMcpServer(db, config, ws.id, admin, {
      name: 'Legacy Line',
      transport: 'stdio',
      command: [process.execPath, scriptPath],
    });
    db.prepare('UPDATE workspace_mcp_servers SET command_json = ?, updated_at = ? WHERE id = ?').run(
      JSON.stringify([`${process.execPath} ${scriptPath}`]),
      new Date().toISOString(),
      id,
    );
    const server = await pool.test(id);
    assert.equal(server.status, 'ok', server.last_error);
    assert.deepEqual(server.command, [process.execPath, scriptPath]);
  });

  it('runs an arbitrary stdio command from command_json without the hub environment', async () => {
    process.env.ANOTHER_SECRET_FOR_TEST = 'must-not-leak';
    const id = saveMcpServer(db, config, ws.id, admin, {
      name: 'Custom Command',
      transport: 'stdio',
      command: [process.execPath, scriptPath],
      env: { CUSTOM: 'from-custom' },
    });
    const stored = db.prepare('SELECT * FROM workspace_mcp_servers WHERE id = ?').get(id);
    assert.deepEqual(JSON.parse(stored.command_json), [process.execPath, scriptPath]);
    assert.equal(stored.package, '');
    const server = await pool.test(id);
    assert.equal(server.status, 'ok', server.last_error);
    assert.deepEqual(server.command, [process.execPath, scriptPath]);
    const result = JSON.parse(toolResultText(await pool.call(ws.id, id, 'echo', { text: 'custom' })));
    assert.deepEqual(result, { echo: 'custom', leaked: [], custom: 'from-custom' });
    delete process.env.ANOTHER_SECRET_FOR_TEST;
  });

  it('keeps a stored stdio command when patching unrelated fields', () => {
    const row = db.prepare("SELECT * FROM workspace_mcp_servers WHERE name = 'custom-command'").get();
    assert.ok(row);
    saveMcpServer(db, config, ws.id, admin, { enabled: false }, row);
    const updated = db.prepare('SELECT * FROM workspace_mcp_servers WHERE id = ?').get(row.id);
    assert.equal(updated.enabled, 0);
    assert.deepEqual(JSON.parse(updated.command_json), [process.execPath, scriptPath]);
  });

  it('runs an npx-style stdio server without the hub environment and gates tools', async () => {
    process.env.SESSION_SECRET_FOR_TEST = 'must-not-leak';
    const id = saveMcpServer(db, config, ws.id, admin, {
      name: 'Fake Local',
      transport: 'stdio',
      package: 'fake-mcp@1.0.0',
      env: { CUSTOM: 'from-server-env' },
    });
    const server = await pool.test(id);
    assert.equal(server.status, 'ok', server.last_error);
    assert.equal(server.name, 'fake-local');
    assert.deepEqual(server.tools.map((t) => t.name), ['echo', 'write_thing']);
    assert.deepEqual(server.allowed_tools, ['echo'], 'only read-only tools are allowed by default');

    const result = JSON.parse(toolResultText(await pool.call(ws.id, id, 'echo', { text: 'hi' })));
    assert.deepEqual(result, { echo: 'hi', leaked: [], custom: 'from-server-env' });
    await assert.rejects(() => pool.call(ws.id, id, 'write_thing', {}), /not allowed/);
    await assert.rejects(() => pool.call('other-ws', id, 'echo', {}), /not available/);
    delete process.env.SESSION_SECRET_FOR_TEST;
  });

  it('talks Streamable HTTP with encrypted headers', async () => {
    const id = saveMcpServer(db, config, ws.id, admin, { name: 'remote', transport: 'http', url: httpUrl, headers: { Authorization: 'Bearer http-token' } });
    const stored = db.prepare('SELECT headers_enc FROM workspace_mcp_servers WHERE id = ?').get(id).headers_enc;
    assert.ok(stored.startsWith('v1:') && !stored.includes('http-token'));
    const server = await pool.test(id);
    assert.equal(server.status, 'ok', server.last_error);
    assert.equal(JSON.parse(toolResultText(await pool.call(ws.id, id, 'echo', { text: 'over http' }))).echo, 'over http');
  });

  it('does not take a stdio server request with the same id for the reply', async () => {
    const script = join(dir, 'pings-first.mjs');
    writeFileSync(
      script,
      `import { createInterface } from 'node:readline';
createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method } = JSON.parse(line);
  if (id === undefined) return;
  const result = method === 'tools/list'
    ? { tools: [{ name: 'q', annotations: { readOnlyHint: true } }] }
    : { content: [{ type: 'text', text: 'real' }] };
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, method: 'ping' }) + '\\n');
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n');
});`,
    );
    const own = createMcpPool(db, config);
    const id = saveMcpServer(db, config, ws.id, admin, { name: 'pings stdio', transport: 'stdio', command: [process.execPath, script] });
    try {
      const server = await own.test(id);
      assert.equal(server.status, 'ok', server.last_error);
      assert.equal(toolResultText(await own.call(ws.id, id, 'q')), 'real');
    } finally {
      own.close();
      db.prepare('DELETE FROM workspace_mcp_servers WHERE id = ?').run(id);
    }
  });

  /** Tests a fake HTTP server whose tools/list replies come from listTools(params). */
  async function testListing(name, listTools) {
    const fetchImpl = async (_url, { body }) => {
      const msg = JSON.parse(body);
      const result = msg.method === 'tools/list' ? listTools(msg.params) : {};
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }), {
        headers: { 'content-type': 'application/json' },
      });
    };
    const own = createMcpPool(db, config, { fetchImpl });
    const id = saveMcpServer(db, config, ws.id, admin, { name, transport: 'http', url: 'http://fake.test/mcp' });
    try {
      return await own.test(id);
    } finally {
      own.close();
      db.prepare('DELETE FROM workspace_mcp_servers WHERE id = ?').run(id);
    }
  }

  it('saves the tools from every tools/list page', async () => {
    const seen = [];
    const server = await testListing('two pages', (params) => {
      seen.push(params);
      return params.cursor === 'p2'
        ? { tools: [{ name: 'second', annotations: { readOnlyHint: true } }] }
        : { tools: [{ name: 'first', annotations: { readOnlyHint: true } }], nextCursor: 'p2' };
    });
    assert.equal(server.status, 'ok', server.last_error);
    assert.deepEqual(server.tools.map((t) => t.name), ['first', 'second']);
    assert.deepEqual(server.allowed_tools, ['first', 'second']);
    assert.deepEqual(seen, [{}, { cursor: 'p2' }]);
  });

  it('stops when a server always returns a nextCursor', async () => {
    let requests = 0;
    const server = await testListing('endless pages', () => {
      requests += 1;
      // Ends the test with a clear failure if the page limit is ever lost.
      return requests > 200 ? { tools: [] } : { tools: [{ name: 'again' }], nextCursor: 'more' };
    });
    assert.equal(requests, 50);
    assert.equal(server.status, 'error');
    assert.match(server.last_error, /more than 50 pages/);
  });

  it('shares one stdio process between overlapping connects', async () => {
    const children = [];
    const spawnImpl = (...args) => {
      const child = spawn(...args);
      children.push(child);
      return child;
    };
    const own = createMcpPool(db, config, { spawnImpl });
    const id = saveMcpServer(db, config, ws.id, admin, { name: 'overlap stdio', transport: 'stdio', command: [process.execPath, scriptPath] });
    try {
      const servers = await Promise.all([own.test(id), own.test(id)]);
      for (const server of servers) assert.equal(server.status, 'ok', server.last_error);
      assert.equal(children.length, 1);
      own.close();
      assert.ok(children.every((child) => child.killed));
    } finally {
      own.close();
      db.prepare('DELETE FROM workspace_mcp_servers WHERE id = ?').run(id);
    }
  });

  it('connects again after a failed connect and closes a connect in progress', async () => {
    const children = [];
    const spawnImpl = (cmd, args, options) => {
      // Only the first process fails.
      const child = spawn(cmd, children.length ? args : ['-e', 'process.exit(1)'], options);
      children.push(child);
      return child;
    };
    const own = createMcpPool(db, config, { spawnImpl });
    const id = saveMcpServer(db, config, ws.id, admin, { name: 'retry stdio', transport: 'stdio', command: [process.execPath, scriptPath] });
    try {
      await Promise.all([own.test(id), own.test(id)]);
      assert.equal(db.prepare('SELECT status FROM workspace_mcp_servers WHERE id = ?').get(id).status, 'error');
      assert.equal(children.length, 1);

      const server = await own.test(id);
      assert.equal(server.status, 'ok', server.last_error);
      assert.equal(children.length, 2);

      own.evict(id);
      const connecting = own.test(id);
      assert.equal(children.length, 3);
      own.close();
      assert.equal(children[2].killed, true);
      await connecting;
    } finally {
      own.close();
      db.prepare('DELETE FROM workspace_mcp_servers WHERE id = ?').run(id);
    }
  });

  it('does not take a server request in an event stream with the same id for the reply', async () => {
    const fetchImpl = async (url, init) => {
      const { id, method } = JSON.parse(init.body);
      if (id === undefined) return new Response(null, { status: 202 });
      const result =
        method === 'tools/list'
          ? { tools: [{ name: 'q', annotations: { readOnlyHint: true } }] }
          : { content: [{ type: 'text', text: 'real' }] };
      const frames = [{ jsonrpc: '2.0', id, method: 'ping' }, { jsonrpc: '2.0', id, result }];
      return new Response(frames.map((m) => `event: message\ndata: ${JSON.stringify(m)}\n\n`).join(''), {
        headers: { 'content-type': 'text/event-stream' },
      });
    };
    const own = createMcpPool(db, config, { fetchImpl });
    const id = saveMcpServer(db, config, ws.id, admin, { name: 'pings http', transport: 'http', url: 'https://m.test' });
    try {
      const server = await own.test(id);
      assert.equal(server.status, 'ok', server.last_error);
      assert.equal(toolResultText(await own.call(ws.id, id, 'q')), 'real');
    } finally {
      own.close();
      db.prepare('DELETE FROM workspace_mcp_servers WHERE id = ?').run(id);
    }
  });

  it('survives a command that exits at once or closes its input', async () => {
    const uncaught = [];
    const note = (err) => uncaught.push(err);
    process.on('uncaughtException', note);
    try {
      const script = join(dir, 'closes-stdin.mjs');
      // Its input is closed before it answers, so the hub's next write always fails.
      writeFileSync(
        script,
        `import { closeSync, readSync, writeSync } from 'node:fs';
readSync(0, Buffer.alloc(4096));
closeSync(0);
writeSync(1, JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} }) + '\\n');
setTimeout(() => {}, 20000);`,
      );
      for (const command of [['true'], [process.execPath, script]]) {
        const own = createMcpPool(db, config);
        const id = saveMcpServer(db, config, ws.id, admin, { name: `gone ${command.length}`, transport: 'stdio', command });
        const started = Date.now();
        const server = await own.test(id);
        assert.equal(server.status, 'error');
        assert.match(server.last_error, /MCP process/);
        assert.ok(Date.now() - started < 10_000, 'waiting calls are rejected, not left to time out');
        own.close();
      }
      await new Promise((r) => setTimeout(r, 200));
      assert.deepEqual(uncaught, []);
    } finally {
      process.off('uncaughtException', note);
    }
  });

  it('keeps a server after a bad argument, and reconnects after a lost connection without repeating the call', async () => {
    let mode = 'ok';
    const seen = [];
    const fetchImpl = async (url, init) => {
      const m = JSON.parse(init.body);
      seen.push(m.method);
      const answer = (more, status = 200) => Response.json({ jsonrpc: '2.0', id: m.id, ...more }, { status });
      if (m.method === 'tools/list') return answer({ result: { tools: [{ name: 'q', annotations: { readOnlyHint: true } }] } });
      if (m.method !== 'tools/call') return answer({ result: {} });
      if (mode === 'down') throw new TypeError('fetch failed');
      if (mode === 'ok' && !m.params.arguments.q) return answer({ error: { code: -32602, message: 'Invalid params' } }, m.params.arguments.status);
      return answer({ result: { content: [{ type: 'text', text: 'hi' }] } });
    };
    const own = createMcpPool(db, config, { fetchImpl });
    const id = saveMcpServer(db, config, ws.id, admin, { name: 'flaky', transport: 'http', url: 'https://m.test' });
    await own.test(id);
    const row = () => db.prepare('SELECT status, last_error FROM workspace_mcp_servers WHERE id = ?').get(id);
    const offered = () => own.allowedTools(ws.id).filter((t) => t.server.id === id).length;
    const count = (method) => seen.filter((x) => x === method).length;

    for (const args of [{}, { status: 400 }]) await assert.rejects(own.call(ws.id, id, 'q', args), /Invalid params/);
    assert.deepEqual([row().status, offered(), count('initialize')], ['ok', 1, 1]);

    mode = 'down';
    const calls = count('tools/call');
    await assert.rejects(own.call(ws.id, id, 'q', { q: 1 }), /fetch failed/);
    assert.equal(count('tools/call') - calls, 1, 'a tool may write: never sent twice');
    assert.equal(row().status, 'error');
    assert.equal(offered(), 1, 'still offered, or nothing would ever try it again');

    mode = 'ok';
    await own.call(ws.id, id, 'q', { q: 1 });
    assert.equal(count('initialize'), 2, 'on a new connection');
    assert.deepEqual({ ...row() }, { status: 'ok', last_error: '' });
    db.prepare('DELETE FROM workspace_mcp_servers WHERE id = ?').run(id);
    own.close();
  });

  it('starts a stdio server again when it exited between two calls', async () => {
    const script = join(dir, 'one-call.mjs');
    writeFileSync(
      script,
      `${SERVER_SOURCE}
import { createInterface } from 'node:readline';
createInterface({ input: process.stdin }).on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.id === undefined) return;
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: reply(msg) }) + '\\n', () => msg.method === 'tools/call' && process.exit(0));
});`,
    );
    const id = saveMcpServer(db, config, ws.id, admin, { name: 'one call', transport: 'stdio', command: [process.execPath, script] });
    await pool.test(id);
    for (let i = 0; i < 2; i += 1) {
      assert.match(toolResultText(await pool.call(ws.id, id, 'echo', { text: `n${i}` })), new RegExp(`n${i}`));
      await new Promise((r) => setTimeout(r, 150));
    }
    db.prepare('DELETE FROM workspace_mcp_servers WHERE id = ?').run(id);
  });

  it('tells the model when tools are gone, and still asks once for JSON on the last step', async () => {
    const bodies = [];
    const model = async (url, init) => {
      const body = JSON.parse(init.body);
      bodies.push(body);
      const reply = (message) => new Response(JSON.stringify({ choices: [{ message }] }), { headers: { 'content-type': 'application/json' } });
      if (bodies.length === 1) return reply({ content: '', tool_calls: [{ id: 't1', function: { name: 'search_memories', arguments: '{"query":"x"}' } }] });
      // The forced final step: a model mid-investigation answers in prose.
      if (bodies.length === 2) return reply({ content: 'Let me read games/quiz-trivia/client/tv.js to check the timer.' });
      return reply({ content: '{"findings":[]}' });
    };
    const result = await runToolAgent({
      db,
      config: { ...config, ai: { localChat: { primary: { baseUrl: 'http://m.test/v1', model: 'm' } }, embeddings: { enabled: false } } },
      workspace: ws,
      system: 's',
      prompt: 'p',
      schema: { type: 'object' },
      tools: projectTools({ db, config: { ...config, ai: { embeddings: { enabled: false } } }, workspace: ws }),
      maxSteps: 2,
      fetchImpl: model,
    });
    assert.deepEqual(result.output, { findings: [] });
    assert.equal(bodies.length, 3);
    assert.equal(bodies[1].tools, undefined, 'the final step has no tools');
    assert.match(bodies[1].messages.at(-1).content, /No more tool calls are possible/);
    assert.match(bodies[2].messages.at(-1).content, /JSON object only/);
  });

  it('keeps only the tool calls it runs in the history, so each one has a result', async () => {
    const bodies = [];
    const model = async (url, init) => {
      bodies.push(JSON.parse(init.body));
      const message =
        bodies.length === 1
          ? { content: '', tool_calls: [1, 2, 3, 4].map((n) => ({ id: `t${n}`, function: { name: 'note', arguments: `{"n":${n}}` } })) }
          : { content: '{"done":true}' };
      return new Response(JSON.stringify({ choices: [{ message }] }), { headers: { 'content-type': 'application/json' } });
    };
    const ran = [];
    const note = {
      name: 'note',
      description: 'Note a number',
      parameters: { type: 'object', properties: { n: { type: 'integer' } } },
      run: async ({ n }) => {
        ran.push(n);
        return `noted ${n}`;
      },
    };
    const result = await runToolAgent({
      db,
      config: { ...config, ai: { localChat: { primary: { baseUrl: 'http://m.test/v1', model: 'm' } }, embeddings: { enabled: false } } },
      workspace: ws,
      system: 's',
      prompt: 'p',
      schema: { type: 'object' },
      tools: [note],
      maxSteps: 3,
      fetchImpl: model,
    });
    assert.deepEqual(result.output, { done: true });
    assert.deepEqual(ran, [1, 2, 3], 'no more than 3 tools run in one step');
    const { messages } = bodies[1];
    const asked = messages.filter((m) => m.role === 'assistant').flatMap((m) => m.tool_calls.map((c) => c.id));
    const answered = messages.filter((m) => m.role === 'tool').map((m) => m.tool_call_id);
    assert.deepEqual(asked, ['t1', 't2', 't3']);
    assert.deepEqual(answered, asked);
  });

  it('hands allowed MCP tools to the agent and stops after the step limit', async () => {
    const tools = projectTools({ db, config: { ...config, ai: { embeddings: { enabled: false } } }, workspace: ws, mcpPool: pool });
    const names = tools.map((t) => t.name);
    assert.ok(names.includes('search_memories'));
    assert.ok(names.includes('mcp__fake-local__echo') && names.includes('mcp__remote__echo'));
    assert.ok(!names.some((n) => n.endsWith('write_thing')));

    let calls = 0;
    const loopingModel = async () => {
      calls += 1;
      return new Response(
        JSON.stringify({ choices: [{ message: { content: '', tool_calls: [{ id: `c${calls}`, function: { name: 'mcp__remote__echo', arguments: '{"text":"again"}' } }] } }] }),
        { headers: { 'content-type': 'application/json' } },
      );
    };
    const seen = [];
    await assert.rejects(
      runToolAgent({
        db,
        config: { ...config, ai: { localChat: { primary: { baseUrl: 'http://m.test/v1', model: 'm' } }, embeddings: { enabled: false } } },
        workspace: ws,
        system: 's',
        prompt: 'p',
        schema: { type: 'object' },
        tools,
        maxSteps: 3,
        fetchImpl: loopingModel,
        onToolCall: (c) => seen.push(c),
      }),
      /did not return JSON.*asked for a tool instead/,
    );
    assert.equal(calls, 4, 'maxSteps, plus one "JSON only" retry at most');
    assert.equal(seen.length, 2);
    assert.ok(seen.every((c) => c.ok && c.mcp?.server === 'remote'));
  });
});

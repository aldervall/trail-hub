import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/server.js';
import { createMcpHandler } from '../src/mcp.js';

describe('MCP workspace selection', () => {
  let app;
  let mcpServer;
  let mcpUrl;
  let tempDir;
  let token;
  let firstId;
  const secondId = 'second-ws';

  const listen = (server) => new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

  before(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'trail-hub-mcp-ws-'));
    app = createApp({
      dataDir: tempDir,
      uploadsDir: join(tempDir, 'uploads'),
      dbPath: join(tempDir, 'trail.db'),
      port: 0,
      host: '127.0.0.1',
      publicUrl: 'https://trail.aldervall.se',
      cookieSecure: false,
    });
    await listen(app.server);
    const baseUrl = `http://127.0.0.1:${app.server.address().port}`;

    const setup = await fetch(`${baseUrl}/api/v1/auth/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'niklas',
        display_name: 'Niklas Aldervall',
        password: 'supersecretpassword',
        team_name: 'Aldervall Team',
        workspace_name: 'Acme',
      }),
    });
    assert.equal(setup.status, 201);
    const cookie = setup.headers.get('set-cookie').split(';')[0];
    const { workspace } = await setup.json();

    const first = app.db.prepare('SELECT id, team_id FROM workspaces WHERE slug = ?').get(workspace.slug);
    firstId = first.id;
    const ts = new Date().toISOString();
    app.db
      .prepare(
        "INSERT INTO workspaces (id, team_id, slug, name, description, repos_json, ignored_repos_json, created_at, updated_at) VALUES (?, ?, 'second', 'Second', '', '[]', '[]', ?, ?)",
      )
      .run(secondId, first.team_id, ts, ts);

    const created = await fetch(`${baseUrl}/api/v1/tokens`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ name: 'Test device', workspace: workspace.slug }),
    });
    assert.equal(created.status, 201);
    token = (await created.json()).token;

    const handler = createMcpHandler(app.db, {
      publicUrl: 'https://trail.aldervall.se',
      maxBodyBytes: 1_000_000,
    });
    mcpServer = createServer((req, res) => handler(req, res, new URL(req.url, 'http://127.0.0.1')));
    await listen(mcpServer);
    mcpUrl = `http://127.0.0.1:${mcpServer.address().port}/`;
  });

  after(async () => {
    if (mcpServer) {
      const closed = new Promise((resolve) => mcpServer.close(resolve));
      mcpServer.closeAllConnections();
      await closed;
    }
    await app.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  async function callTool(name, args, sessionId, query = '') {
    const res = await fetch(`${mcpUrl}${query}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
        'Mcp-Session-Id': sessionId,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name, arguments: args },
      }),
    });
    assert.equal(res.status, 200);
    const { result } = await res.json();
    assert.ok(result, 'the tool call returns a result');
    return result;
  }

  const listWorkspaces = async (sessionId) =>
    JSON.parse((await callTool('list_workspaces', {}, sessionId)).content[0].text);
  const tokenDefault = () =>
    app.db.prepare('SELECT default_workspace_id AS id FROM api_tokens').get().id;
  const setTokenDefault = (id) =>
    app.db.prepare('UPDATE api_tokens SET default_workspace_id = ?').run(id);
  const learningCount = () => app.db.prepare('SELECT COUNT(*) AS c FROM learnings').get().c;

  it('switch_workspace with an unknown name fails and changes nothing', async () => {
    const switched = await callTool('switch_workspace', { workspace: 'second' }, 'switch-session');
    assert.ok(!switched.isError);
    assert.equal(tokenDefault(), secondId);

    // Different session and token defaults, so each is checked on its own.
    setTokenDefault(firstId);
    const failed = await callTool('switch_workspace', { workspace: 'acmee' }, 'switch-session');
    assert.equal(failed.isError, true);
    assert.match(failed.content[0].text, /"acmee" not found or not accessible/);
    assert.equal(tokenDefault(), firstId);
    assert.equal((await listWorkspaces('switch-session')).active_workspace.id, secondId);
  });

  it('save_learning with an unknown workspace fails and saves nothing', async () => {
    const before = learningCount();
    const learning = { title: 'Wrong team note', body: 'This must not be saved in any workspace.' };

    const byArg = await callTool('save_learning', { ...learning, workspace: 'acmee' }, 'save-session');
    assert.equal(byArg.isError, true);
    assert.match(byArg.content[0].text, /"acmee" not found or not accessible/);

    const byUrl = await callTool('save_learning', learning, 'save-session', '?workspace=acmee');
    assert.equal(byUrl.isError, true);
    assert.match(byUrl.content[0].text, /"acmee" not found or not accessible/);

    assert.equal(learningCount(), before);
  });

  it('without a named workspace uses the session, token default, then first accessible', async () => {
    await callTool('switch_workspace', { workspace: 'second' }, 'fallback-session');
    setTokenDefault(firstId);
    assert.equal((await listWorkspaces('fallback-session')).active_workspace.id, secondId);
    assert.equal((await listWorkspaces('new-session-1')).active_workspace.id, firstId);

    setTokenDefault(secondId);
    assert.equal((await listWorkspaces('new-session-2')).active_workspace.id, secondId);

    setTokenDefault(null);
    const list = await listWorkspaces('new-session-3');
    assert.equal(list.active_workspace.id, list.workspaces[0].id);
  });

  it('use_skill and finish_skill only see personal skills of the caller', async () => {
    const title = 'Prepare quarterly invoice export';
    const call = (name, args) => callTool(name, { ...args, workspace: 'second' }, 'skill-session');
    const savedResult = await call('save_learning', {
      title,
      body: '## When this applies\nExporting invoices at the end of a quarter.\n\n## Steps\n1. Run the export in src/invoices.js for the closed quarter.\n2. Compare the total with the ledger, because late credit notes are easy to miss.',
      kind: 'skill',
      scope: 'personal',
    });
    assert.ok(!savedResult.isError, savedResult.content[0].text);
    const { saved } = JSON.parse(savedResult.content[0].text);
    const row = () =>
      app.db.prepare('SELECT scope, reuse_count FROM learnings WHERE id = ?').get(saved.id);
    assert.equal(row().scope, 'personal');

    // The owner can fetch their own personal skill.
    const own = await call('use_skill', { name: title });
    assert.ok(!own.isError, own.content[0].text);
    assert.equal(JSON.parse(own.content[0].text).skill.id, saved.id);

    // Give the skill to a teammate, so the caller is now another member.
    app.db
      .prepare(
        "INSERT INTO users (id, username, display_name, password_hash, role, created_at) VALUES ('teammate-id', 'teammate', 'Teammate', 'unused', 'member', ?)",
      )
      .run(new Date().toISOString());
    app.db.prepare("UPDATE learnings SET author_id = 'teammate-id' WHERE id = ?").run(saved.id);
    const reuseBefore = row().reuse_count;

    // Ask by id, because the error repeats the requested name.
    const other = await call('use_skill', { name: saved.id });
    assert.equal(other.isError, true);
    assert.match(other.content[0].text, /not found/);
    assert.ok(!other.content[0].text.includes(title));
    assert.equal((await call('use_skill', { name: title })).isError, true);

    // A partial name must not match, reveal or count the teammate's skill.
    const finished = await call('finish_skill', { name: 'quarterly invoice' });
    assert.equal(JSON.parse(finished.content[0].text).skill, 'quarterly invoice');
    assert.equal(row().reuse_count, reuseBefore);
  });
});

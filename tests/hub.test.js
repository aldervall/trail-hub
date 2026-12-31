import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/server.js';
import { createLearning } from '../src/memory.js';
import { foldProjectRepos, serializeWorkspace } from '../src/db.js';
import { createDeck, deleteDeck, getDeck } from '../src/slides.js';

describe('Trail Hub end-to-end', () => {
  let app;
  let baseUrl;
  let tempDir;
  let adminCookie = '';
  let deviceToken = '';
  let workspaceSlug = '';
  let secondWorkspaceSlug = '';

  before(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'trail-hub-test-'));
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
    const addr = app.server.address();
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    await app.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  async function reqJson(path, { method = 'GET', body, headers = {} } = {}) {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        ...(body ? { 'Content-Type': 'application/json' } : {}),
        ...headers,
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      /* non-json */
    }
    return { res, json, text };
  }

  it('reports healthy uninitialized status, then completes first-run setup', async () => {
    const h = await reqJson('/health');
    assert.equal(h.res.status, 200);
    assert.equal(h.json.status, 'ok');
    assert.equal(h.json.initialized, false);

    const setup = await reqJson('/api/v1/auth/setup', {
      method: 'POST',
      body: {
        username: 'niklas',
        display_name: 'Niklas Aldervall',
        password: 'supersecretpassword',
        team_name: 'Aldervall Team',
        workspace_name: 'Small Hours',
      },
    });
    assert.equal(setup.res.status, 201);
    assert.equal(setup.json.user.username, 'niklas');
    workspaceSlug = setup.json.workspace.slug;
    const setCookie = setup.res.headers.get('set-cookie');
    assert.ok(setCookie && setCookie.includes('trail_session='));
    adminCookie = setCookie.split(';')[0];

    // Second setup attempt must fail with 409
    const dup = await reqJson('/api/v1/auth/setup', {
      method: 'POST',
      body: { username: 'other', password: 'password123' },
    });
    assert.equal(dup.res.status, 409);
  });

  it('keeps a valid session working next to a malformed cookie', async () => {
    const list = await reqJson('/api/v1/workspaces', {
      headers: { Cookie: `foo=100%; ${adminCookie}` },
    });
    assert.equal(list.res.status, 200);
  });

  it('creates device tokens and enforces auth on protected endpoints', async () => {
    const unauth = await reqJson('/api/v1/workspaces');
    assert.equal(unauth.res.status, 401);

    const tok = await reqJson('/api/v1/tokens', {
      method: 'POST',
      headers: { Cookie: adminCookie },
      body: { name: 'MacBook Pro', workspace: workspaceSlug },
    });
    assert.equal(tok.res.status, 201);
    assert.ok(tok.json.token.startsWith('trl_'));
    deviceToken = tok.json.token;

    const authed = await reqJson('/api/v1/workspaces', {
      headers: { Authorization: `Bearer ${deviceToken}` },
    });
    assert.equal(authed.res.status, 200);
    assert.equal(authed.json.workspaces.length, 1);
  });

  it('creates memories, links, superseding rules, and builds the memory visualization graph', async () => {
    const auth = { Cookie: adminCookie };

    const m1 = await reqJson(`/api/v1/workspaces/${workspaceSlug}/learnings`, {
      method: 'POST',
      headers: auth,
      body: {
        title: 'Use immutable state updates in engine',
        body: 'Action handlers must return new state objects to keep snapshots safe.',
        kind: 'rule',
        repo: 'small-hours',
        files: ['src/engine/engine.js'],
        tags: ['architecture', 'engine'],
        always_follow: true,
      },
    });
    assert.equal(m1.res.status, 201);
    assert.equal(m1.json.learning.always_follow, true);

    const m2 = await reqJson(`/api/v1/workspaces/${workspaceSlug}/learnings`, {
      method: 'POST',
      headers: auth,
      body: {
        title: 'Engine tests use game-harness',
        body: 'Prefer act() and viewFor() from game-harness.js instead of manual WS mocks.',
        kind: 'learning',
        repo: 'small-hours',
        files: ['src/engine/engine.js', 'tests/engine/game-harness.js'],
        tags: ['testing', 'engine'],
      },
    });
    assert.equal(m2.res.status, 201);

    const link = await reqJson(`/api/v1/workspaces/${workspaceSlug}/links`, {
      method: 'POST',
      headers: auth,
      body: {
        from_id: m2.json.learning.id,
        to_id: m1.json.learning.id,
        relation: 'depends_on',
      },
    });
    assert.equal(link.res.status, 201);

    const graph = await reqJson(`/api/v1/graph?workspace=${workspaceSlug}`, { headers: auth });
    assert.equal(graph.res.status, 200);
    assert.ok(graph.json.nodes.some((n) => n.type === 'workspace'));
    assert.ok(graph.json.nodes.some((n) => n.type === 'repo' && n.label === 'small-hours'));
    assert.ok(graph.json.nodes.some((n) => n.type === 'rule'));
    assert.ok(graph.json.nodes.some((n) => n.type === 'learning'));
    assert.ok(graph.json.nodes.some((n) => n.type === 'tag' && n.label === '#engine'));
    assert.ok(graph.json.edges.some((e) => e.type === 'shared_file'));
    assert.ok(graph.json.edges.some((e) => e.type === 'depends_on' && e.explicit === true));
  });

  it('keeps one repo per project, and every memory in the project hangs off it', async () => {
    const auth = { Cookie: adminCookie };
    const patched = await reqJson(`/api/v1/workspaces/${workspaceSlug}`, {
      method: 'PATCH',
      headers: auth,
      body: { repos: ['small-hours', 'demo-repository', 'small-hours-music'] },
    });
    assert.equal(patched.res.status, 200);
    assert.equal(patched.json.workspace.project_repo, 'small-hours', 'only the first repo is kept');
    assert.deepEqual(patched.json.workspace.repos, ['small-hours']);

    const demo = await reqJson(`/api/v1/workspaces/${workspaceSlug}/learnings`, {
      method: 'POST',
      headers: auth,
      body: { title: 'Demo repo note', body: 'This note came from a demo repository.', kind: 'learning', repo: 'demo-repository' },
    });
    assert.equal(demo.res.status, 201);

    const graph = await reqJson(`/api/v1/graph?workspace=${workspaceSlug}`, { headers: auth });
    const repoNodes = graph.json.nodes.filter((n) => n.type === 'repo');
    assert.deepEqual(repoNodes.map((n) => n.label), ['small-hours']);
    assert.ok(graph.json.edges.some((e) => e.type === 'in_repo' && e.source === repoNodes[0].id && e.target === `mem:${demo.json.learning.id}`));
    const learnings = await reqJson(`/api/v1/workspaces/${workspaceSlug}/learnings`, { headers: auth });
    assert.equal(learnings.json.learnings.find((l) => l.id === demo.json.learning.id).repo, 'demo-repository', 'memories are never rewritten');
  });

  it('folds an old multi-repo project into one repo, keeping its memories', () => {
    const db = app.db;
    const team = db.prepare('SELECT team_id FROM workspaces WHERE slug = ?').get(workspaceSlug).team_id;
    const user = db.prepare('SELECT * FROM users LIMIT 1').get();
    const ts = new Date().toISOString();
    const id = 'fold-ws';
    db.prepare("INSERT INTO workspaces (id, team_id, slug, name, description, repos_json, ignored_repos_json, created_at, updated_at) VALUES (?, ?, 'incident-hub', 'Incident Hub', '', ?, ?, ?, ?)").run(
      id,
      team,
      JSON.stringify(['incident-hub', 'nginx-proxy-manager', 'Infra', 'Sunshine']),
      JSON.stringify(['trail-hub']),
      ts,
      ts,
    );
    for (const key of ['github.com/aldervall/nginx-proxy-manager', 'github.com/aldervall/incident-hub', 'github.com/aldervall/infra']) {
      db.prepare("INSERT INTO workspace_repos (workspace_id, key, name, added_by, created_at) VALUES (?, ?, ?, 'cli', ?)").run(id, key, key.split('/').pop(), ts);
    }
    const topics = ['webhook retries back off', 'alerts dedupe by fingerprint', 'pager rotation lives in the db'];
    for (let i = 0; i < 3; i += 1) createLearning(db, id, user, { title: `Incident: ${topics[i]}`, body: `Why ${topics[i]} in this service.`, kind: 'learning', source: 'test', repo: 'github.com/aldervall/incident-hub' });
    createLearning(db, id, user, { title: 'Infra hosts run Proxmox', body: 'The infra repo provisions Proxmox hosts.', kind: 'learning', source: 'test', repo: 'github.com/aldervall/infra' });

    foldProjectRepos(db);
    const ws = serializeWorkspace(db.prepare('SELECT * FROM workspaces WHERE id = ?').get(id));
    assert.equal(ws.project_repo, 'aldervall/incident-hub', 'no GitHub repo: the one named like the project, in owner/name form');
    assert.deepEqual(ws.repos, ['aldervall/incident-hub']);
    assert.deepEqual(ws.removed_repos, []);
    assert.deepEqual(db.prepare('SELECT key FROM workspace_repos WHERE workspace_id = ?').all(id).map((r) => r.key), ['github.com/aldervall/incident-hub']);
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM learnings WHERE workspace_id = ?').get(id).c, 4, 'no memory is deleted');
    db.prepare('DELETE FROM workspaces WHERE id = ?').run(id);
  });

  it('manages brand kit, uploads logo, creates slide deck, and exports standalone HTML', async () => {
    const auth = { Cookie: adminCookie };

    // Minimal valid 1x1 PNG base64
    const png1x1 =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    const upload = await reqJson(`/api/v1/workspaces/${workspaceSlug}/brand/logo`, {
      method: 'POST',
      headers: auth,
      body: { data_url: png1x1 },
    });
    assert.equal(upload.res.status, 200);
    assert.ok(upload.json.logo_url.startsWith('/uploads/'));

    const logoRes = await fetch(`${baseUrl}${upload.json.logo_url}`);
    assert.equal(logoRes.status, 200);
    assert.equal(logoRes.headers.get('content-type'), 'image/png');
    assert.match(logoRes.headers.get('content-security-policy') || '', /sandbox/);

    const brand = await reqJson(`/api/v1/workspaces/${workspaceSlug}/brand`, {
      method: 'PUT',
      headers: auth,
      body: {
        website: 'https://smallhours.se',
        tagline: 'Party games for one TV and every phone.',
        colors: [
          { name: 'Night Navy', hex: '#08121E', role: 'background', share: 60 },
          { name: 'Warm Coral', hex: '#E5534B', role: 'accent', share: 20 },
          { name: 'Ice White', hex: '#F3F6F9', role: 'text', share: 20 },
        ],
        off_brand: ['Passing controllers', 'Complex onboarding'],
      },
    });
    assert.equal(brand.res.status, 200);
    assert.equal(brand.json.brand.website, 'https://smallhours.se');

    const deck = await reqJson(`/api/v1/workspaces/${workspaceSlug}/decks`, {
      method: 'POST',
      headers: auth,
      body: {
        title: 'Small Hours Pitch',
        subtitle: 'Zero-friction living room party games',
        audience: 'Partners',
      },
    });
    assert.equal(deck.res.status, 201);
    assert.equal(deck.json.deck.slides.length, 4);

    const htmlRes = await reqJson(
      `/api/v1/workspaces/${workspaceSlug}/decks/${deck.json.deck.slug}/export.html`,
      { headers: auth },
    );
    assert.equal(htmlRes.res.status, 200);
    assert.ok(htmlRes.text.includes('Small Hours Pitch'));
    assert.ok(htmlRes.text.includes('#E5534B'));
    assert.ok(htmlRes.text.includes('@media print'));

    // Media upload + image-split & image-full slides with sanitized inline SVG
    const mediaUpload = await reqJson(`/api/v1/workspaces/${workspaceSlug}/media`, {
      method: 'POST',
      headers: auth,
      body: { label: 'Sidepanel SD+', data_url: png1x1 },
    });
    assert.equal(mediaUpload.res.status, 201);
    assert.ok(mediaUpload.json.asset.url.startsWith('/uploads/'));

    const mediaList = await reqJson(`/api/v1/workspaces/${workspaceSlug}/media`, { headers: auth });
    assert.equal(mediaList.res.status, 200);
    assert.equal(mediaList.json.media.length, 1);

    const visualDeck = await reqJson(`/api/v1/workspaces/${workspaceSlug}/decks`, {
      method: 'POST',
      headers: auth,
      body: {
        title: 'Visual Architecture Deck',
        slides: [
          {
            layout: 'image-split',
            title: 'Filosofi',
            bullets: ['Tekniker ↔ Kommunanställd'],
            diagramSvg:
              '<svg viewBox="0 0 200 100" onclick="alert(1)"><script>evil()</script><rect width="100" height="40"/></svg>',
            imageCaption: 'Flödesskiss',
          },
          {
            layout: 'image-full',
            title: 'Sidopanel i drift',
            imageUrl: mediaUpload.json.asset.url,
            imageCaption: 'Skärmdump på sidopanelen',
          },
        ],
      },
    });
    assert.equal(visualDeck.res.status, 201);
    const savedSvg = visualDeck.json.deck.slides[0].diagramSvg;
    assert.ok(savedSvg.includes('<svg'));
    assert.ok(!savedSvg.includes('<script'));
    assert.ok(!savedSvg.includes('onclick'));

    const visualHtml = await reqJson(
      `/api/v1/workspaces/${workspaceSlug}/decks/${visualDeck.json.deck.slug}/export.html`,
      { headers: auth },
    );
    assert.equal(visualHtml.res.status, 200);
    assert.ok(visualHtml.text.includes(mediaUpload.json.asset.url));
    assert.ok(visualHtml.text.includes('<rect width="100" height="40"/>'));
  });

  it('keeps a slide metric with the number 0 and drops metrics with no value and no label', () => {
    const db = app.db;
    const workspaceId = db.prepare('SELECT id FROM workspaces WHERE slug = ?').get(workspaceSlug).id;
    const user = db.prepare('SELECT * FROM users LIMIT 1').get();
    const deck = createDeck(db, workspaceId, user, {
      title: 'Zero Metric Deck',
      slides: [
        {
          layout: 'metrics',
          title: 'Status',
          metrics: [{ value: 0, label: 'Open incidents' }, { value: 0 }, { value: null }, {}],
        },
      ],
    });
    assert.deepEqual(getDeck(db, workspaceId, deck.id).slides[0].metrics, [
      { value: '0', label: 'Open incidents' },
      { value: '0', label: '' },
    ]);
    deleteDeck(db, workspaceId, deck.id, user);
  });

  it('serves Streamable HTTP MCP over /mcp and /v1/mcp with workspace switching and slide creation', async () => {
    // Create a second workspace to test switching
    const ws2 = await reqJson('/api/v1/workspaces', {
      method: 'POST',
      headers: { Cookie: adminCookie },
      body: { name: 'Incident Hub', website: 'https://incident-hub.aldervall.se' },
    });
    assert.equal(ws2.res.status, 201);
    secondWorkspaceSlug = ws2.json.workspace.slug;

    const mcpHeaders = { Authorization: `Bearer ${deviceToken}` };

    const init = await reqJson(`/v1/mcp?workspace=${workspaceSlug}`, {
      method: 'POST',
      headers: mcpHeaders,
      body: { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
    });
    assert.equal(init.res.status, 200);
    assert.equal(init.json.result.serverInfo.name, 'trail-hub');
    assert.ok(init.json.result.instructions.includes('Use immutable state updates in engine'));
    const sessionId = init.res.headers.get('mcp-session-id');
    assert.ok(sessionId);

    const list = await reqJson('/mcp', {
      method: 'POST',
      headers: { ...mcpHeaders, 'Mcp-Session-Id': sessionId },
      body: { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
    });
    const toolNames = list.json.result.tools.map((t) => t.name);
    assert.ok(toolNames.includes('get_context'));
    assert.ok(toolNames.includes('save_learning'));
    assert.ok(toolNames.includes('get_brand'));
    assert.ok(toolNames.includes('make_collateral'));
    assert.ok(toolNames.includes('save_deck'));

    const ctx = await reqJson('/mcp', {
      method: 'POST',
      headers: { ...mcpHeaders, 'Mcp-Session-Id': sessionId },
      body: {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'get_context', arguments: { query: 'engine state' } },
      },
    });
    const ctxPayload = JSON.parse(ctx.json.result.content[0].text);
    assert.equal(ctxPayload.workspace.slug, workspaceSlug);
    assert.ok(ctxPayload.always_follow_rules.length >= 1);

    const col = await reqJson('/mcp', {
      method: 'POST',
      headers: { ...mcpHeaders, 'Mcp-Session-Id': sessionId },
      body: {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'make_collateral', arguments: { kind: 'deck', task: 'Investor intro' } },
      },
    });
    const colPayload = JSON.parse(col.json.result.content[0].text);
    assert.equal(colPayload.brand.website, 'https://smallhours.se');
    assert.ok(colPayload.sample_decks.length >= 2);
    assert.ok(colPayload.sample_decks.some((d) => d.slug === 'prepared-overview'));

    // Switch workspace and save a brand-new slide deck directly from MCP
    const sw = await reqJson('/mcp', {
      method: 'POST',
      headers: { ...mcpHeaders, 'Mcp-Session-Id': sessionId },
      body: {
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: { name: 'switch_workspace', arguments: { workspace: secondWorkspaceSlug } },
      },
    });
    assert.equal(JSON.parse(sw.json.result.content[0].text).switched_to.slug, secondWorkspaceSlug);

    const savedDeck = await reqJson('/mcp', {
      method: 'POST',
      headers: { ...mcpHeaders, 'Mcp-Session-Id': sessionId },
      body: {
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: {
          name: 'save_deck',
          arguments: {
            title: 'Incident Hub Launch',
            audience: 'Ops Teams',
            slides: [
              { layout: 'cover', title: 'Incident Hub', subtitle: 'Calm response under pressure' },
              { layout: 'cta', title: 'Try it today', cta: 'Open Dashboard' },
            ],
          },
        },
      },
    });
    const deckPayload = JSON.parse(savedDeck.json.result.content[0].text);
    assert.equal(deckPayload.deck.title, 'Incident Hub Launch');
    assert.equal(deckPayload.deck.slides.length, 2);
  });

  it('previews and installs pasted MCP configs, generates client snippets, and keeps stdio admin-only', async () => {
    const auth = { Cookie: adminCookie };
    const pasted = JSON.stringify({
      mcpServers: {
        'Pasted Remote': {
          url: 'http://127.0.0.1:1/mcp',
          headers: { Authorization: 'Bearer top-secret-token' },
        },
      },
    });

    const preview = await reqJson(`/api/v1/workspaces/${workspaceSlug}/mcp-servers/parse`, {
      method: 'POST',
      headers: auth,
      body: { config: pasted },
    });
    assert.equal(preview.res.status, 200);
    assert.equal(preview.json.entries[0].name, 'pasted-remote');
    assert.equal(preview.json.entries[0].headers.Authorization, '<hidden>');
    assert.ok(!JSON.stringify(preview.json).includes('top-secret-token'));

    const installed = await reqJson(`/api/v1/workspaces/${workspaceSlug}/mcp-servers`, {
      method: 'POST',
      headers: auth,
      body: { config: pasted, index: 0 },
    });
    assert.equal(installed.res.status, 201, installed.text);
    assert.equal(installed.json.server.name, 'pasted-remote');
    assert.ok(!JSON.stringify(installed.json).includes('top-secret-token'));

    const generated = await reqJson(
      `/api/v1/workspaces/${workspaceSlug}/mcp-servers/${installed.json.server.id}/config?client=codex`,
      { headers: auth },
    );
    assert.equal(generated.res.status, 200);
    assert.match(generated.json.text, /\[mcp_servers\.pasted-remote\]/);
    assert.match(generated.json.text, /http_headers = \{ "Authorization" = "<YOUR_VALUE>" \}/);
    assert.ok(!generated.json.text.includes('top-secret-token'));

    for (const client of ['opencode', 'codex', 'cursor', 'vscode']) {
      const snippets = await reqJson(`/api/v1/workspaces/${workspaceSlug}/snippets?client=${client}`, {
        headers: auth,
      });
      assert.equal(snippets.res.status, 200);
      assert.ok(snippets.json.mcpJson.includes('<YOUR_DEVICE_TOKEN>'));
      assert.equal(snippets.json.client, client);
    }

    const teams = await reqJson('/api/v1/teams', { headers: auth });
    const team = teams.json.teams.find((t) => t.name === 'Aldervall Team');
    const newUser = await reqJson('/api/v1/users', {
      method: 'POST',
      headers: auth,
      body: { username: 'mcpmember', password: 'memberpassword123', team_id: team.id },
    });
    assert.equal(newUser.res.status, 201);
    const login = await reqJson('/api/v1/auth/login', {
      method: 'POST',
      body: { username: 'mcpmember', password: 'memberpassword123' },
    });
    const memberAuth = { Cookie: login.res.headers.get('set-cookie').split(';')[0] };

    const localConfig = JSON.stringify({
      mcpServers: { local: { command: 'node', args: ['server.mjs'] } },
    });
    const memberPreview = await reqJson(`/api/v1/workspaces/${workspaceSlug}/mcp-servers/parse`, {
      method: 'POST',
      headers: memberAuth,
      body: { config: localConfig },
    });
    assert.equal(memberPreview.json.entries[0].requires_admin, true);
    const memberInstall = await reqJson(`/api/v1/workspaces/${workspaceSlug}/mcp-servers`, {
      method: 'POST',
      headers: memberAuth,
      body: { config: localConfig },
    });
    assert.equal(memberInstall.res.status, 403);
    const memberRemote = await reqJson(`/api/v1/workspaces/${workspaceSlug}/mcp-servers`, {
      method: 'POST',
      headers: memberAuth,
      body: { config: pasted },
    });
    assert.equal(memberRemote.res.status, 403);
  });

  it('deletes a project and cascades its data, while ordinary members cannot destroy it', async () => {
    const auth = { Cookie: adminCookie };
    const teams = await reqJson('/api/v1/teams', { headers: auth });
    const team = teams.json.teams.find((t) => t.name === 'Aldervall Team');
    assert.ok(team);

    const newMember = await reqJson('/api/v1/users', {
      method: 'POST',
      headers: auth,
      body: {
        username: 'projectmember',
        password: 'memberpassword123',
        team_id: team.id,
      },
    });
    assert.equal(newMember.res.status, 201);
    const memberLogin = await reqJson('/api/v1/auth/login', {
      method: 'POST',
      body: { username: 'projectmember', password: 'memberpassword123' },
    });
    const memberCookie = memberLogin.res.headers.get('set-cookie').split(';')[0];

    const created = await reqJson('/api/v1/workspaces', {
      method: 'POST',
      headers: auth,
      body: { name: 'Disposable Project' },
    });
    assert.equal(created.res.status, 201);
    const { id, slug } = created.json.workspace;

    const learning = await reqJson(`/api/v1/workspaces/${slug}/learnings`, {
      method: 'POST',
      headers: auth,
      body: { title: 'Temporary rule', body: 'Only kept until the project is destroyed.' },
    });
    assert.equal(learning.res.status, 201);
    const deck = await reqJson(`/api/v1/workspaces/${slug}/decks`, {
      method: 'POST',
      headers: auth,
      body: { title: 'Temporary deck' },
    });
    assert.equal(deck.res.status, 201);
    const media = await reqJson(`/api/v1/workspaces/${slug}/media`, {
      method: 'POST',
      headers: auth,
      body: {
        label: 'Temporary image',
        data_url:
          'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      },
    });
    assert.equal(media.res.status, 201);
    const uploadedFile = `${app.config.uploadsDir}/${media.json.asset.url.replace('/uploads/', '')}`;
    assert.equal(existsSync(uploadedFile), true);

    const adminList = await reqJson('/api/v1/workspaces', { headers: auth });
    assert.equal(
      adminList.json.workspaces.find((w) => w.slug === slug).can_delete,
      true,
    );
    const memberList = await reqJson('/api/v1/workspaces', {
      headers: { Cookie: memberCookie },
    });
    assert.equal(
      memberList.json.workspaces.find((w) => w.slug === slug).can_delete,
      false,
    );

    const forbidden = await reqJson(`/api/v1/workspaces/${slug}`, {
      method: 'DELETE',
      headers: { Cookie: memberCookie },
    });
    assert.equal(forbidden.res.status, 403);

    const deleted = await reqJson(`/api/v1/workspaces/${slug}`, {
      method: 'DELETE',
      headers: auth,
    });
    assert.equal(deleted.res.status, 200);
    assert.equal(deleted.json.ok, true);
    assert.equal(app.db.prepare('SELECT COUNT(*) AS c FROM learnings WHERE workspace_id = ?').get(id).c, 0);
    assert.equal(app.db.prepare('SELECT COUNT(*) AS c FROM decks WHERE workspace_id = ?').get(id).c, 0);
    assert.equal(app.db.prepare('SELECT COUNT(*) AS c FROM brands WHERE workspace_id = ?').get(id).c, 0);
    assert.equal(app.db.prepare('SELECT COUNT(*) AS c FROM media_assets WHERE workspace_id = ?').get(id).c, 0);
    assert.equal(existsSync(uploadedFile), false);
    assert.equal(
      (await reqJson(`/api/v1/workspaces/${slug}`, { headers: auth })).res.status,
      404,
    );
  });

  it('enforces team isolation between different team members', async () => {
    const auth = { Cookie: adminCookie };
    const t2 = await reqJson('/api/v1/teams', {
      method: 'POST',
      headers: auth,
      body: { name: 'External Team' },
    });
    assert.equal(t2.res.status, 201);

    const u2 = await reqJson('/api/v1/users', {
      method: 'POST',
      headers: auth,
      body: {
        username: 'guest',
        display_name: 'Guest Dev',
        password: 'guestpassword123',
        team_id: t2.json.team.id,
      },
    });
    assert.equal(u2.res.status, 201);

    const login = await reqJson('/api/v1/auth/login', {
      method: 'POST',
      body: { username: 'guest', password: 'guestpassword123' },
    });
    assert.equal(login.res.status, 200);
    const guestCookie = login.res.headers.get('set-cookie').split(';')[0];

    // Guest should NOT see Aldervall Team workspaces
    const wsList = await reqJson('/api/v1/workspaces', { headers: { Cookie: guestCookie } });
    assert.equal(wsList.json.workspaces.length, 0);

    const forbidden = await reqJson(`/api/v1/workspaces/${workspaceSlug}/learnings`, {
      headers: { Cookie: guestCookie },
    });
    assert.equal(forbidden.res.status, 404);

    // Guest should NOT be able to create a workspace inside another team
    const adminTeams = await reqJson('/api/v1/teams', { headers: auth });
    const aldervallTeam = adminTeams.json.teams.find((t) => t.name === 'Aldervall Team');
    const crossTeamCreate = await reqJson('/api/v1/workspaces', {
      method: 'POST',
      headers: { Cookie: guestCookie },
      body: { name: 'Sneaky Project', team_id: aldervallTeam.id },
    });
    assert.equal(crossTeamCreate.res.status, 403);
  });
});

describe('saveBase64Image size guard', () => {
  it('rejects oversized payloads before decoding and accepts small ones', async () => {
    const { saveBase64Image } = await import('../src/http-utils.js');
    const dir = mkdtempSync(join(tmpdir(), 'trail-img-'));
    try {
      const big = `data:image/png;base64,${'A'.repeat(100)}`;
      assert.throws(() => saveBase64Image(dir, big, 50), /under 4MB/);
      const ok = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
      assert.match(saveBase64Image(dir, ok), /^\/uploads\/.+\.png$/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

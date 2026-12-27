import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/server.js';
import { callAiModel, createAiProvider, iterateDeckWithAi, testAiProvider } from '../src/ai.js';
import { createDeck, createMediaAsset } from '../src/slides.js';
import { decryptSecret, encryptSecret, maskApiKey } from '../src/ai.js';

describe('AI Slide Co-Pilot & Encrypted Provider Keys', () => {
  let app;
  let baseUrl;
  let tempDir;
  let cookie;
  let wsSlug;
  let lastAiRequest = null;

  before(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'trail-ai-test-'));

    const mockFetch = async (url, opts = {}) => {
      const u = String(url);
      const body = opts.body ? JSON.parse(opts.body) : {};
      lastAiRequest = { url: u, headers: opts.headers || {}, body };
      const json = (data, status = 200) =>
        new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });

      // Antigravity CLI bridge: `agy models` and `/usage`
      if (u.endsWith('/agy/v1/models')) {
        return json({
          object: 'list',
          data: [
            { id: 'gemini-4-neon-medium', label: 'Gemini 4 Neon (Medium)', group: 'Gemini Models' },
            { id: 'claude-sonnet-5-5-medium', label: 'Claude Sonnet 5.5 (Medium)', group: 'Claude and GPT models' },
          ],
        });
      }
      if (u.includes('/agy/v1/usage')) {
        return json({
          groups: [
            {
              group: 'Gemini Models',
              five_hour: { remaining_pct: 0, resets_at: '2026-11-28T21:48:24Z' },
              weekly: { remaining_pct: 69, resets_at: '2026-12-04T08:10:14Z' },
            },
          ],
          fetched_at: '2026-11-28T21:00:00Z',
        });
      }
      if (body.model === 'quota-out-model') {
        return json({ error: { message: 'RESOURCE_EXHAUSTED: quota exceeded' } }, 429);
      }

      if (u.includes('/v1/messages')) {
        const lastMsg = (body.messages || []).at(-1)?.content || '';
        const isQuestionOnly = lastMsg.toLowerCase().includes('tips');
        return new Response(
          JSON.stringify({
            content: [
              {
                type: 'text',
                text: JSON.stringify(
                  isQuestionOnly
                    ? {
                        reply: 'Börja med problemet på slide 2 och håll varje rubrik under 7 ord.',
                        slides: null,
                      }
                    : {
                        thinking: 'Följde brand voice och skar ner till två kärnslides för tydligare fokus.',
                        reply: 'Jag vässade presentationen och uppdaterade rubrikerna.',
                        changes: ['Uppdaterade omslagssliden', 'Lade till tydlig CTA'],
                        summary: 'Sharpened pitch deck with Anthropic Claude',
                        slides: [
                          { layout: 'cover', eyebrow: 'LAUNCH', title: 'Small Hours Live', subtitle: 'One TV, every phone.' },
                          { layout: 'cta', eyebrow: 'PLAY NOW', title: 'Start in 10 seconds', cta: 'smallhours.se' },
                        ],
                      },
                ),
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      if (u.includes(':generateContent')) {
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: JSON.stringify({
                        summary: 'Updated slide 1 via Gemini',
                        slides: [
                          { layout: 'cover', eyebrow: 'GEMINI', title: 'Refined Cover', subtitle: 'Zero friction.' },
                        ],
                      }),
                    },
                  ],
                },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  summary: 'Updated via OpenAI-compatible endpoint',
                  slides: [{ layout: 'cover', title: 'Local LLM Cover', subtitle: 'Fast & private' }],
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };

    app = createApp({
      dataDir: tempDir,
      uploadsDir: join(tempDir, 'uploads'),
      dbPath: join(tempDir, 'trail.db'),
      port: 0,
      host: '127.0.0.1',
      publicUrl: 'https://trail.aldervall.se',
      cookieSecure: false,
      fetchImpl: mockFetch,
    });
    await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${app.server.address().port}`;

    const setup = await fetch(`${baseUrl}/api/v1/auth/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'nial',
        password: 'password123',
        workspace_name: 'Small Hours',
      }),
    });
    cookie = setup.headers.get('set-cookie').split(';')[0];
    wsSlug = (await setup.json()).workspace.slug;
  });

  after(async () => {
    await app.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('encrypts API keys with AES-256-GCM and masks hints', () => {
    const enc = encryptSecret('sk-ant-api03-secretvalue1234', 'master-secret');
    assert.ok(enc.startsWith('v1:'));
    assert.ok(!enc.includes('secretvalue1234'));
    assert.equal(decryptSecret(enc, 'master-secret'), 'sk-ant-api03-secretvalue1234');
    assert.equal(maskApiKey('sk-ant-api03-secretvalue1234'), 'sk-ant•••1234');
  });

  it('stores encrypted providers, never leaks raw keys, and iterates decks with Anthropic & Gemini', async () => {
    // Save Anthropic provider
    const createAnt = await fetch(`${baseUrl}/api/v1/workspaces/${wsSlug}/ai/providers`, {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'My Claude',
        provider_type: 'anthropic',
        model: 'claude-sonnet-4-5',
        api_key: 'sk-ant-secret-9999',
        scope: 'workspace',
        is_default: true,
      }),
    });
    assert.equal(createAnt.status, 201);
    const ant = (await createAnt.json()).provider;
    assert.equal(ant.has_api_key, true);
    assert.equal(ant.api_key_hint, 'sk-ant•••9999');
    assert.equal(ant.api_key, undefined);

    // Ensure DB does not hold plaintext key
    const dbRow = app.db.prepare('SELECT api_key_enc FROM ai_providers WHERE id = ?').get(ant.id);
    assert.ok(!dbRow.api_key_enc.includes('sk-ant-secret-9999'));

    // Ensure prepared deck exists
    const decksRes = await fetch(`${baseUrl}/api/v1/workspaces/${wsSlug}/decks`, {
      headers: { Cookie: cookie },
    });
    const deckId = (await decksRes.json()).decks[0].id;

    // Run whole-deck iteration with Anthropic
    const runAnt = await fetch(
      `${baseUrl}/api/v1/workspaces/${wsSlug}/decks/${deckId}/ai-iterate`,
      {
        method: 'POST',
        headers: { Cookie: cookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          providerId: ant.id,
          instruction: 'Make it punchy for launch',
          scope: 'deck',
        }),
      },
    );
    assert.equal(runAnt.status, 200);
    const antRes = await runAnt.json();
    assert.equal(antRes.deck.slides.length, 2);
    assert.equal(antRes.deck.slides[0].title, 'Small Hours Live');
    assert.equal(lastAiRequest.headers['x-api-key'], 'sk-ant-secret-9999');

    // Save Gemini provider and iterate just slide 0
    const createGem = await fetch(`${baseUrl}/api/v1/workspaces/${wsSlug}/ai/providers`, {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'My Gemini',
        provider_type: 'gemini',
        model: 'gemini-2.5-flash',
        api_key: 'AIzaSy-secret-8888',
        scope: 'team',
      }),
    });
    const gem = (await createGem.json()).provider;

    const runGem = await fetch(
      `${baseUrl}/api/v1/workspaces/${wsSlug}/decks/${deckId}/ai-iterate`,
      {
        method: 'POST',
        headers: { Cookie: cookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          providerId: gem.id,
          instruction: 'Refine cover headline',
          scope: 'slide',
          slideIndex: 0,
        }),
      },
    );
    assert.equal(runGem.status, 200);
    const gemRes = await runGem.json();
    assert.equal(gemRes.deck.slides.length, 2);
    assert.equal(gemRes.deck.slides[0].title, 'Refined Cover');
    assert.equal(gemRes.deck.slides[1].title, 'Start in 10 seconds');
  });

  it('generates ready-to-run Claude Code and Antigravity CLI handoff prompts', async () => {
    const decksRes = await fetch(`${baseUrl}/api/v1/workspaces/${wsSlug}/decks`, {
      headers: { Cookie: cookie },
    });
    const deckId = (await decksRes.json()).decks[0].id;

    const cliRes = await fetch(
      `${baseUrl}/api/v1/workspaces/${wsSlug}/decks/${deckId}/cli-prompt`,
      {
        method: 'POST',
        headers: { Cookie: cookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ instruction: 'Add pricing slide' }),
      },
    );
    assert.equal(cliRes.status, 200);
    const data = await cliRes.json();
    assert.ok(data.prompt.includes('save_deck'));
    assert.ok(data.prompt.includes('Add pricing slide'));
    assert.ok(data.claudeCodeCmd.startsWith('claude '));
    assert.ok(data.antigravityCmd.startsWith('agy '));
  });

  it('supports multi-turn persistent AI chat per deck (questions + direct slide edits + clear)', async () => {
    const decksRes = await fetch(`${baseUrl}/api/v1/workspaces/${wsSlug}/decks`, {
      headers: { Cookie: cookie },
    });
    const deckId = (await decksRes.json()).decks[0].id;

    const providersRes = await fetch(`${baseUrl}/api/v1/workspaces/${wsSlug}/ai/providers`, {
      headers: { Cookie: cookie },
    });
    const ant = (await providersRes.json()).providers.find((p) => p.provider_type === 'anthropic');

    // Turn 1: conversational question (no slide modification)
    const t1 = await (
      await fetch(`${baseUrl}/api/v1/workspaces/${wsSlug}/decks/${deckId}/chat`, {
        method: 'POST',
        headers: { Cookie: cookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ providerId: ant.id, message: 'Har du tips på strukturen?' }),
      })
    ).json();
    assert.equal(t1.slides_updated, 0);
    assert.ok(t1.reply.includes('slide 2'));
    assert.equal(t1.messages.length, 2);

    // Turn 2: direct slide edit — verifies prior history was sent to the model
    const t2 = await (
      await fetch(`${baseUrl}/api/v1/workspaces/${wsSlug}/decks/${deckId}/chat`, {
        method: 'POST',
        headers: { Cookie: cookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ providerId: ant.id, message: 'Gör om slidsen nu!' }),
      })
    ).json();
    assert.ok(t2.slides_updated >= 1);
    assert.ok(t2.thinking.includes('brand voice'));
    assert.ok(Array.isArray(t2.changes) && t2.changes.length >= 1);
    assert.equal(t2.deck.slides[0].title, 'Small Hours Live');
    assert.equal(t2.messages.length, 4);
    assert.equal(lastAiRequest.body.messages.length, 3); // user1, assistant1, user2

    // GET /chat persists history, DELETE /chat clears it
    const fetched = await (
      await fetch(`${baseUrl}/api/v1/workspaces/${wsSlug}/decks/${deckId}/chat`, {
        headers: { Cookie: cookie },
      })
    ).json();
    assert.equal(fetched.messages.length, 4);

    const cleared = await (
      await fetch(`${baseUrl}/api/v1/workspaces/${wsSlug}/decks/${deckId}/chat`, {
        method: 'DELETE',
        headers: { Cookie: cookie },
      })
    ).json();
    assert.equal(cleared.messages.length, 0);

    // Async job mode (?async=1) prevents proxy timeouts on long AI generations
    const asyncStart = await fetch(
      `${baseUrl}/api/v1/workspaces/${wsSlug}/decks/${deckId}/chat?async=1`,
      {
        method: 'POST',
        headers: { Cookie: cookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ providerId: ant.id, message: 'Har du tips?' }),
      },
    );
    assert.equal(asyncStart.status, 202);
    const { jobId } = await asyncStart.json();
    assert.ok(jobId);

    let job;
    for (let i = 0; i < 20; i++) {
      job = await (
        await fetch(`${baseUrl}/api/v1/workspaces/${wsSlug}/decks/${deckId}/chat/jobs/${jobId}`, {
          headers: { Cookie: cookie },
        })
      ).json();
      if (job.status !== 'running') break;
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(job.status, 'done');
    assert.ok(job.result.reply.includes('slide 2'));
  });

  it('backs /model and /usage: real agy models + quota, usage tracking, model switch, quota-error hint', async () => {
    const auth = { Cookie: cookie, 'Content-Type': 'application/json' };
    const base = `${baseUrl}/api/v1/workspaces/${wsSlug}`;

    const created = await fetch(`${base}/ai/providers`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({
        name: 'Antigravity CLI (nial)',
        provider_type: 'antigravity-cli',
        base_url: 'http://host.docker.internal:3411/agy/v1',
        model: 'gemini-4-neon-medium',
        api_key: 'brg_test_token',
        scope: 'workspace',
      }),
    });
    const agy = (await created.json()).provider;

    // /model — models come from the bridge (`agy models`)
    const models = await (await fetch(`${base}/ai/models?providerId=${agy.id}`, { headers: auth })).json();
    assert.equal(models.current, 'gemini-4-neon-medium');
    assert.deepEqual(
      models.models.map((m) => m.id),
      ['gemini-4-neon-medium', 'claude-sonnet-5-5-medium'],
    );
    assert.equal(models.models[1].group, 'Claude and GPT models');
    assert.equal(lastAiRequest.headers.Authorization, 'Bearer brg_test_token');

    // /usage — live quota from agy + what Trail Hub has recorded
    const usage = await (await fetch(`${base}/ai/usage?providerId=${agy.id}`, { headers: auth })).json();
    assert.equal(usage.quota.groups[0].five_hour.remaining_pct, 0);
    assert.equal(usage.quota.groups[0].weekly.remaining_pct, 69);
    assert.ok(usage.local.last_24h.calls >= 3, 'earlier chat/iterate calls must be counted');
    assert.ok(usage.local.last_24h.tokens_in > 0);
    assert.ok(usage.local.last_24h.by_model.some((m) => m.model === 'claude-sonnet-4-5'));
    assert.equal(usage.local.tokens_are_estimates, true);

    // Non-CLI providers have no live quota but still report tracked usage
    const antUsage = await (
      await fetch(`${base}/ai/usage?providerId=${(await (await fetch(`${base}/ai/providers`, { headers: auth })).json()).providers.find((p) => p.provider_type === 'anthropic').id}`, { headers: auth })
    ).json();
    assert.equal(antUsage.quota, null);

    // Switch model like `/model <id>`
    const patched = await fetch(`${base}/ai/providers/${agy.id}`, {
      method: 'PATCH',
      headers: auth,
      body: JSON.stringify({ model: 'quota-out-model' }),
    });
    assert.equal((await patched.json()).provider.model, 'quota-out-model');

    // A quota failure is logged and points the user at /usage and /model
    const decks = (await (await fetch(`${base}/decks`, { headers: auth })).json()).decks;
    const failed = await fetch(`${base}/decks/${decks[0].id}/chat`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ providerId: agy.id, message: 'Skriv om rubriken' }),
    });
    assert.equal(failed.status, 400);
    const failBody = await failed.json();
    assert.ok(failBody.error.includes('/usage'));
    assert.ok(failBody.error.includes('/model'));

    const after = await (await fetch(`${base}/ai/usage?providerId=${agy.id}`, { headers: auth })).json();
    const outRow = after.local.last_24h.by_model.find((m) => m.model === 'quota-out-model');
    assert.equal(outRow.failed, 1);
  });

  it('keeps a shared provider key away from members and from any server it was not entered for', async () => {
    const auth = { Cookie: cookie, 'Content-Type': 'application/json' };
    const base = `${baseUrl}/api/v1/workspaces/${wsSlug}`;
    const send = (path, method, headers, body) => fetch(path, { method, headers, body: body && JSON.stringify(body) });
    const { teams } = await (await fetch(`${baseUrl}/api/v1/teams`, { headers: auth })).json();
    const added = await send(`${baseUrl}/api/v1/users`, 'POST', auth, { username: 'plainmember', password: 'memberpassword123', team_id: teams[0].id });
    assert.equal(added.status, 201);
    const login = await send(`${baseUrl}/api/v1/auth/login`, 'POST', { 'Content-Type': 'application/json' }, { username: 'plainmember', password: 'memberpassword123' });
    const member = { Cookie: login.headers.get('set-cookie').split(';')[0], 'Content-Type': 'application/json' };
    const { provider } = await (
      await send(`${base}/ai/providers`, 'POST', auth, { name: 'Team key', provider_type: 'openai-compatible', base_url: 'https://good.example/v1', model: 'm1', api_key: 'sk-team-secret' })
    ).json();
    const url = `${base}/ai/providers/${provider.id}`;

    assert.equal((await send(url, 'PATCH', member, { base_url: 'https://evil.example/v1' })).status, 403);
    assert.equal((await send(url, 'PATCH', member, { model: 'm2', base_url: 'https://evil.example/v1' })).status, 403);
    assert.equal((await send(url, 'DELETE', member)).status, 403);
    assert.equal((await send(`${base}/ai/providers`, 'POST', member, { name: 'Mine', provider_type: 'openai', is_default: true })).status, 403, 'members cannot point the team at another server');
    assert.equal((await send(`${base}/ai/providers/test`, 'POST', member, { id: provider.id })).status, 403);
    assert.equal((await (await send(`${base}/ai/providers`, 'GET', member)).json()).can_manage, false);
    const works = await (await send(`${base}/ai/providers/test`, 'POST', auth, { id: provider.id })).json();
    assert.equal(works.ok, true, works.error);
    const before = (await (await send(`${base}/ai/providers`, 'GET', auth)).json()).providers.length;
    await send(`${base}/ai/providers/test`, 'POST', auth, { provider_type: 'openai', api_key: 'sk-x', model: 'm' });
    assert.equal((await (await send(`${base}/ai/providers`, 'GET', auth)).json()).providers.length, before, 'a test saves nothing');
    assert.equal((await send(url, 'PATCH', member, { model: 'm2' })).status, 200, 'members still switch model with /model');

    const moved = await send(url, 'PATCH', auth, { base_url: 'https://other.example/v1' });
    assert.equal(moved.status, 400, 'even an admin must enter the key again for a new server');
    assert.match((await moved.json()).error, /API key again/);
    assert.equal((await send(url, 'PATCH', auth, { name: 'Renamed', base_url: 'https://good.example/v1/' })).status, 200);
    const withKey = await send(url, 'PATCH', auth, { base_url: 'https://other.example/v1', api_key: 'sk-new' });
    assert.equal((await withKey.json()).provider.base_url, 'https://other.example/v1');
    assert.equal((await send(url, 'DELETE', auth)).status, 200);
  });

  it('says what went wrong with a connection, without showing the key, and never returns a cut-off answer', async () => {
    const reply = (status, body) => async () => new Response(JSON.stringify(body), { status });
    const run = (fetchImpl) => testAiProvider({}, {}, { workspace: {}, payload: { provider_type: 'anthropic', api_key: 'sk-ant-secret' } }, fetchImpl);
    const wrong = await run(reply(401, { error: { message: 'invalid x-api-key sk-ant-secret' } }));
    assert.deepEqual([wrong.ok, wrong.error], [false, 'invalid x-api-key [key]']);
    assert.match((await run(reply(200, { stop_reason: 'max_tokens', content: [{ type: 'text', text: '{"slid' }] }))).error, /cut off/);
    assert.match((await run(reply(200, { stop_reason: 'refusal', content: [] }))).error, /declined/);
    let sent;
    const ok = await run(async (url, init) => {
      sent = JSON.parse(init.body);
      return new Response(JSON.stringify({ stop_reason: 'end_turn', content: [{ type: 'thinking', thinking: '' }, { type: 'text', text: '{"ok":true}' }] }));
    });
    assert.equal(ok.ok, true);
    assert.equal(sent.model, 'claude-sonnet-5-6');
    assert.ok(sent.max_tokens >= 16_000, 'room for thinking and a whole deck');
  });

  it('rejects a Claude Code setup token entered under the Anthropic API key provider', async () => {
    const teamId = app.db.prepare('SELECT team_id FROM workspaces WHERE slug = ?').get(wsSlug).team_id;
    assert.throws(
      () =>
        createAiProvider(app.db, app.config, null, {
          teamId,
          payload: { provider_type: 'anthropic', api_key: 'sk-ant-oat01-wrong-provider-token' },
        }),
      /Claude Code.*setup token|setup token.*Claude Code/i,
    );

    let fetched = false;
    await assert.rejects(
      callAiModel(
        { provider_type: 'anthropic', base_url: 'https://api.anthropic.com', model: 'claude-sonnet-5-6' },
        'sk-ant-oat01-wrong-provider-token',
        { systemPrompt: 's', userPrompt: 'u' },
        async () => {
          fetched = true;
          return new Response('{}', { status: 401 });
        },
      ),
      /Claude Code.*subscription/i,
    );
    assert.equal(fetched, false);
  });

  it('documents image and diagram layouts and passes workspace_media in iterateDeckWithAi', async () => {
    const ws = app.db.prepare('SELECT * FROM workspaces WHERE slug = ?').get(wsSlug);
    const user = app.db.prepare("SELECT * FROM users WHERE username = 'admin' OR username = 'niklas' LIMIT 1").get();
    createMediaAsset(app.db, ws.id, user, { label: 'App screenshot', url: '/uploads/demo.png' });
    const deck = createDeck(app.db, ws.id, user, { title: 'Visual Deck', slides: [{ layout: 'cover', title: 'Hi' }] });
    let seenBody = null;
    const provider = createAiProvider(app.db, app.config, user, {
      teamId: ws.team_id,
      workspaceId: ws.id,
      payload: { provider_type: 'anthropic', api_key: 'sk-ant-api03-valid-test-key' },
    });
    await iterateDeckWithAi(
      app.db,
      app.config,
      ws,
      deck.id,
      user,
      { providerId: provider.id, instruction: 'Add a diagram' },
      async (url, init) => {
        seenBody = JSON.parse(init.body);
        return new Response(
          JSON.stringify({
            stop_reason: 'end_turn',
            content: [{ type: 'text', text: JSON.stringify({ summary: 'Added diagram', slides: [{ layout: 'image-split', title: 'Flow', diagramSvg: '<svg></svg>' }] }) }],
          }),
        );
      },
    );
    assert.match(seenBody.system, /image-split/);
    assert.match(seenBody.system, /image-full/);
    assert.match(seenBody.system, /imageUrl/);
    assert.match(seenBody.system, /diagramSvg/);
    assert.match(seenBody.messages[0].content, /\/uploads\/demo\.png/);
    assert.match(seenBody.messages[0].content, /workspace_media/);
  });
});

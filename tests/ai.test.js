import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/server.js';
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
});

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createBridgeServer, flattenMessagesToPrompt } from '../scripts/cli-bridge.js';

describe('Trail CLI Bridge (Antigravity agy & Claude Code)', () => {
  let server;
  let baseUrl;
  let lastCall = null;

  before(async () => {
    server = createBridgeServer({
      token: 'bridge-secret-123',
      agyBin: '/mock/agy',
      claudeBin: '/mock/claude',
      defaultAgyModel: 'gemini-4-neon-medium',
      runner: async (bin, args) => {
        lastCall = { bin, args };
        return JSON.stringify({
          reply: `Executed via ${bin}`,
          slides: [{ layout: 'cover', title: 'CLI Generated Cover' }],
        });
      },
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  it('enforces bridge bearer token and serves health', async () => {
    const h = await fetch(`${baseUrl}/health`);
    assert.equal(h.status, 200);

    const unauth = await fetch(`${baseUrl}/agy/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(unauth.status, 401);
  });

  it('routes /agy/v1/chat/completions to agy --print with sandbox and model flags', async () => {
    const res = await fetch(`${baseUrl}/agy/v1/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer bridge-secret-123',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: 'gemini-4-neon-high',
        messages: [
          { role: 'system', content: 'Return JSON' },
          { role: 'user', content: 'Update slides' },
        ],
      }),
    });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(lastCall.bin, '/mock/agy');
    assert.ok(lastCall.args.includes('--disable-slash-commands'));
    assert.ok(lastCall.args.includes('--sandbox'));
    assert.ok(lastCall.args.includes('--model=gemini-4-neon-high'));
    assert.ok(lastCall.args.some((a) => a.startsWith('--print=')));
    assert.ok(data.choices[0].message.content.includes('/mock/agy'));
  });

  it('routes /claude/v1/chat/completions to claude -p', async () => {
    const res = await fetch(`${baseUrl}/claude/v1/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer bridge-secret-123',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: 'sonnet',
        messages: [{ role: 'user', content: 'Draft cover' }],
      }),
    });
    assert.equal(res.status, 200);
    assert.equal(lastCall.bin, '/mock/claude');
    assert.equal(lastCall.args[0], '-p');
  });

  it('flattens multi-turn chat messages cleanly', () => {
    const p = flattenMessagesToPrompt([
      { role: 'system', content: 'Sys' },
      { role: 'user', content: 'Hello' },
      { role: 'assistant', content: 'Hi' },
    ]);
    assert.ok(p.includes('[SYSTEM INSTRUCTIONS]'));
    assert.ok(p.includes('[PREVIOUS ASSISTANT REPLY]'));
  });
});

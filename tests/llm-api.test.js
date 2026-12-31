import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/server.js';
import { createLimiter, structuredTarget } from '../src/llm-api.js';
import { flattenMessagesForClaude } from '../src/local-llm.js';

describe('Shared LLM endpoint (/api/llm/v1)', () => {
  let app, base, dir, token;
  const calls = [];

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), 'trail-llm-test-'));
    app = createApp({
      dataDir: dir,
      uploadsDir: join(dir, 'uploads'),
      dbPath: join(dir, 'trail.db'),
      port: 0,
      host: '127.0.0.1',
      publicUrl: 'https://trail.aldervall.se',
      cookieSecure: false,
      llm: {
        settings: { enabled: true, models: ['haiku'], concurrency: 2, timeoutMs: 5000 },
        runner: async (opts) => {
          calls.push(opts);
          if (opts.prompt === 'fail') throw new Error('You have hit your usage limit');
          if (opts.prompt === 'fail generate') throw new Error('Failed to generate a response');
          return {
            result: 'plain answer',
            usage: { input_tokens: 10, cache_read_input_tokens: 5, output_tokens: 3 },
            ...(opts.jsonSchema ? { structured_output: { nodes: [{ id: 'a' }] } } : {}),
          };
        },
      },
    });
    await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${app.server.address().port}`;
    const setup = await fetch(`${base}/api/v1/auth/setup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'niklas', password: 'supersecretpassword', workspace_name: 'Small Hours' }),
    });
    const cookie = setup.headers.get('set-cookie').split(';')[0];
    const slug = (await setup.json()).workspace.slug;
    const code = await (
      await fetch(`${base}/api/cli/web/login-codes`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie },
        body: JSON.stringify({ workspace: slug }),
      })
    ).json();
    token = (
      await (
        await fetch(`${base}/api/cli/login-codes/claim`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ code: code.code }),
        })
      ).json()
    ).token;
  });

  after(async () => {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const chat = async (body, auth = token) => {
    const res = await fetch(`${base}/api/llm/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(auth ? { authorization: `Bearer ${auth}` } : {}) },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: await res.json() };
  };

  it('needs a hub token', async () => {
    assert.equal((await chat({ messages: [{ role: 'user', content: 'hi' }] }, null)).status, 401);
    assert.equal((await chat({ messages: [{ role: 'user', content: 'hi' }] }, 'trl_nope')).status, 401);
  });

  it('answers 400 when the JSON body is null', async () => {
    const r = await chat(null);
    assert.equal(r.status, 400);
    assert.equal(r.json.error.message, 'messages array is required');
  });

  it('lists only the allowed models', async () => {
    const r = await fetch(`${base}/api/llm/v1/models`, { headers: { authorization: `Bearer ${token}` } });
    const j = await r.json();
    assert.deepEqual(j.data.map((m) => m.id), ['haiku']);
  });

  it('answers plain chat with Haiku whatever model was asked for', async () => {
    const r = await chat({
      model: 'claude-opus-4',
      messages: [
        { role: 'system', content: 'Be brief' },
        { role: 'user', content: [{ type: 'text', text: 'hi', cache_control: { type: 'ephemeral' } }] },
      ],
    });
    assert.equal(r.status, 200);
    assert.equal(r.json.model, 'haiku');
    assert.equal(r.json.choices[0].message.content, 'plain answer');
    assert.equal(r.json.usage.prompt_tokens, 15);
    const last = calls.at(-1);
    assert.equal(last.model, 'haiku');
    assert.equal(last.systemPrompt, 'Be brief');
    assert.equal(last.prompt, 'hi');
    assert.equal(last.jsonSchema, null);
  });

  it('turns a forced tool call into --json-schema and returns tool_calls', async () => {
    const schema = { type: 'object', properties: { nodes: { type: 'array' } }, required: ['nodes'] };
    const r = await chat({
      model: 'haiku',
      messages: [{ role: 'user', content: 'map these files' }],
      tools: [{ type: 'function', function: { name: 'record_graph', parameters: schema } }],
      tool_choice: { type: 'function', function: { name: 'record_graph' } },
    });
    assert.equal(r.status, 200);
    const choice = r.json.choices[0];
    assert.equal(choice.finish_reason, 'tool_calls');
    assert.equal(choice.message.tool_calls[0].function.name, 'record_graph');
    assert.deepEqual(JSON.parse(choice.message.tool_calls[0].function.arguments), { nodes: [{ id: 'a' }] });
    assert.deepEqual(calls.at(-1).jsonSchema, schema);
  });

  it('reports a usage limit as 429', async () => {
    const r = await chat({ messages: [{ role: 'user', content: 'fail' }] });
    assert.equal(r.status, 429);
    assert.match(r.json.error.message, /usage limit/);
  });

  it('reports an ordinary model failure as 502, even when it says "generate"', async () => {
    const r = await chat({ messages: [{ role: 'user', content: 'fail generate' }] });
    assert.equal(r.status, 502);
    assert.equal(r.json.error.message, 'Failed to generate a response');
  });

  it('flattens multi-turn conversations and picks structured targets', () => {
    const { systemPrompt, prompt } = flattenMessagesForClaude([
      { role: 'system', content: 'S' },
      { role: 'user', content: 'a' },
      { role: 'assistant', content: null, tool_calls: [{ function: { name: 't', arguments: '{}' } }] },
      { role: 'tool', content: 'r' },
    ]);
    assert.equal(systemPrompt, 'S');
    assert.match(prompt, /\[USER\]\na[\s\S]*\[TOOL CALL t\] \{\}[\s\S]*\[TOOL RESULT\]\nr/);
    assert.equal(structuredTarget({ tools: [], response_format: { type: 'json_object' } }), null);
    assert.equal(
      structuredTarget({ response_format: { type: 'json_schema', json_schema: { schema: { type: 'object' } } } }).kind,
      'json_schema',
    );
    const tools = [{ function: { name: 'x' } }];
    assert.equal(structuredTarget({ tools, tool_choice: 'none' }), null);
    assert.equal(structuredTarget({ tools }), null);
    assert.equal(structuredTarget({ tools, tool_choice: 'auto' }), null);
    assert.equal(structuredTarget({ tools, tool_choice: 'required' }).name, 'x');
    assert.equal(structuredTarget({ tools, tool_choice: { type: 'function', function: { name: 'x' } } }).name, 'x');
  });

  it('sends every message role and content shape to the runner as one prompt', async () => {
    const r = await chat({
      messages: [
        { role: 'system', content: 'S' },
        { role: 'developer', content: [{ type: 'text', text: 'D1' }, 'D2'] },
        { role: 'user', content: [{ type: 'text', text: 'a' }, { type: 'image_url' }, 'b'] },
        { role: 'assistant', content: null, tool_calls: [{ function: { name: 't', arguments: '{"x":1}' } }] },
        { role: 'tool', content: [{ type: 'text', text: 'r' }] },
        { role: 'assistant', content: 'done' },
        { role: 'user', content: { k: 1 } },
      ],
    });
    assert.equal(r.status, 200);
    const last = calls.at(-1);
    assert.equal(last.systemPrompt, 'S\n\nD1D2');
    assert.equal(
      last.prompt,
      [
        '[USER]\nab',
        '[PREVIOUS ASSISTANT REPLY]\n[TOOL CALL t] {"x":1}',
        '[TOOL RESULT]\nr',
        '[PREVIOUS ASSISTANT REPLY]\ndone',
        '[USER]\n{"k":1}',
      ].join('\n\n'),
    );
  });

  it('limits how many claude calls run at once', async () => {
    const limit = createLimiter(2);
    let active = 0;
    let peak = 0;
    await Promise.all(
      Array.from({ length: 6 }, () =>
        limit(async () => {
          active += 1;
          peak = Math.max(peak, active);
          await new Promise((r) => setTimeout(r, 10));
          active -= 1;
        }),
      ),
    );
    assert.equal(peak, 2);
  });
});

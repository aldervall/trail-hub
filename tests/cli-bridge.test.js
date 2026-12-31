import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, join } from 'node:path';
import {
  checkBridgeExposure,
  createBridgeServer,
  flattenMessagesToPrompt,
  loadBridgeConfig,
  modelQuotaGroup,
  parseAgyModels,
  parseAgyUsage,
} from '../scripts/cli-bridge.js';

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
        if (args[0] === 'models') {
          return [
            'Fetching available models...',
            'gemini-4-neon-medium\tGemini 4 Neon (Medium)',
            'claude-sonnet-5-5-medium\tClaude Sonnet 5.5 (Medium)',
            'gpt-oss-120b-medium\tGPT OSS 120B (Medium)',
          ].join('\n');
        }
        if (args.includes('--print=/usage')) {
          return [
            'Gemini Models\tWeekly Limit Remaining\t69%\t2026-12-04T08:10:14Z',
            'Gemini Models\tFive Hour Limit Remaining\t0%\t2026-11-28T21:48:24Z',
            'Claude and GPT models\tWeekly Limit Remaining\t81%\t1970-01-01T00:00:00Z',
            'Claude and GPT models\tFive Hour Limit Remaining\t63%\t1970-01-01T00:00:00Z',
          ].join('\n');
        }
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

  it('answers 400 to a malformed URL and keeps serving', async () => {
    const bad = await fetch(`${baseUrl}//`);
    assert.equal(bad.status, 400);

    const h = await fetch(`${baseUrl}/health`);
    assert.equal(h.status, 200);
  });

  it('answers 413 to a body over 2 MB without running a CLI, and keeps serving', async () => {
    lastCall = null;
    const res = await fetch(`${baseUrl}/agy/v1/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer bridge-secret-123',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        messages: [{ role: 'user', content: 'x'.repeat(2 * 1024 * 1024 + 1) }],
      }),
    });
    assert.equal(res.status, 413);
    const data = await res.json();
    assert.equal(data.error.message, 'Payload too large');
    assert.equal(lastCall, null);

    const h = await fetch(`${baseUrl}/health`);
    assert.equal(h.status, 200);
  });

  it('answers 400 to a body that is not valid JSON, without running a CLI', async () => {
    lastCall = null;
    const res = await fetch(`${baseUrl}/agy/v1/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer bridge-secret-123',
        'Content-Type': 'application/json',
      },
      body: '{bad',
    });
    assert.equal(res.status, 400);
    const data = await res.json();
    assert.equal(data.error.message, 'Invalid JSON');
    assert.equal(lastCall, null);
  });

  it('answers 502 when the CLI run fails', async () => {
    const failing = createBridgeServer({
      token: 'bridge-secret-123',
      agyBin: '/mock/agy',
      claudeBin: '/mock/claude',
      defaultAgyModel: 'gemini-4-neon-medium',
      runner: async () => {
        throw new Error('CLI crashed');
      },
    });
    await new Promise((resolve) => failing.listen(0, '127.0.0.1', resolve));
    try {
      const res = await fetch(
        `http://127.0.0.1:${failing.address().port}/agy/v1/chat/completions`,
        {
          method: 'POST',
          headers: {
            Authorization: 'Bearer bridge-secret-123',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
        },
      );
      assert.equal(res.status, 502);
      const data = await res.json();
      assert.equal(data.error.message, 'CLI crashed');
    } finally {
      await new Promise((resolve) => failing.close(resolve));
    }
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

  it('answers 413 to a prompt too long for one CLI argument, without running a CLI', async () => {
    for (const route of ['agy', 'claude']) {
      lastCall = null;
      const res = await fetch(`${baseUrl}/${route}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer bridge-secret-123',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          messages: [{ role: 'user', content: 'x'.repeat(200 * 1024) }],
        }),
      });
      assert.equal(res.status, 413);
      const data = await res.json();
      assert.match(data.error.message, /Prompt too long/);
      assert.equal(lastCall, null);
    }
  });

  it('still runs the CLI for a prompt that just fits in one argument', async () => {
    const content = 'x'.repeat(128 * 1024 - 16 - '[USER]\n'.length);
    for (const route of ['agy', 'claude']) {
      lastCall = null;
      const res = await fetch(`${baseUrl}/${route}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer bridge-secret-123',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ messages: [{ role: 'user', content }] }),
      });
      assert.equal(res.status, 200);
      assert.equal(lastCall.bin, `/mock/${route}`);
      assert.ok(lastCall.args.some((a) => a.endsWith(`[USER]\n${content}`)));
    }
  });

  it('runs each CLI in its own temp directory and removes it afterwards', async () => {
    const binDir = mkdtempSync(join(tmpdir(), 'trail-fake-bin-'));
    const fakeBin = join(binDir, 'fake-cli');
    writeFileSync(fakeBin, '#!/bin/sh\npwd -P\n', { mode: 0o755 });
    const realServer = createBridgeServer({
      token: 'bridge-secret-123',
      agyBin: fakeBin,
      claudeBin: fakeBin,
    });
    await new Promise((resolve) => realServer.listen(0, '127.0.0.1', resolve));
    try {
      for (const route of ['agy', 'claude']) {
        const res = await fetch(
          `http://127.0.0.1:${realServer.address().port}/${route}/v1/chat/completions`,
          {
            method: 'POST',
            headers: {
              Authorization: 'Bearer bridge-secret-123',
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
          },
        );
        assert.equal(res.status, 200);
        const cwd = (await res.json()).choices[0].message.content;
        assert.equal(dirname(cwd), realpathSync(tmpdir()));
        assert.ok(basename(cwd).startsWith('trail-cli-'));
        assert.equal(existsSync(cwd), false);
      }
    } finally {
      await new Promise((resolve) => realServer.close(resolve));
      rmSync(binDir, { recursive: true, force: true });
    }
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

  it('lists real agy models (like /model) grouped by quota bucket', async () => {
    const res = await fetch(`${baseUrl}/agy/v1/models`, {
      headers: { Authorization: 'Bearer bridge-secret-123' },
    });
    assert.equal(res.status, 200);
    const { data } = await res.json();
    assert.deepEqual(
      data.map((m) => m.id),
      ['gemini-4-neon-medium', 'claude-sonnet-5-5-medium', 'gpt-oss-120b-medium'],
    );
    assert.equal(data[0].group, 'Gemini Models');
    assert.equal(data[1].group, 'Claude and GPT models');
    assert.equal(data[2].group, 'Claude and GPT models');
    assert.equal(data[1].label, 'Claude Sonnet 5.5 (Medium)');
  });

  it('exposes agy /usage quota (5h + weekly) and runs it with slash commands enabled', async () => {
    const res = await fetch(`${baseUrl}/agy/v1/usage`, {
      headers: { Authorization: 'Bearer bridge-secret-123' },
    });
    assert.equal(res.status, 200);
    const usage = await res.json();
    assert.ok(!lastCall.args.includes('--disable-slash-commands'));
    const gemini = usage.groups.find((g) => g.group === 'Gemini Models');
    assert.equal(gemini.five_hour.remaining_pct, 0);
    assert.equal(gemini.weekly.remaining_pct, 69);
    assert.equal(gemini.weekly.resets_at, '2026-12-04T08:10:14Z');
    const claude = usage.groups.find((g) => g.group === 'Claude and GPT models');
    assert.equal(claude.five_hour.remaining_pct, 63);
    assert.equal(claude.five_hour.resets_at, null); // 1970 epoch means "no reset reported"

    const unauth = await fetch(`${baseUrl}/agy/v1/usage`);
    assert.equal(unauth.status, 401);
  });

  it('maps models to quota buckets and parses raw agy output', () => {
    assert.equal(modelQuotaGroup('gemini-3.8-flash-low'), 'Gemini Models');
    assert.equal(modelQuotaGroup('claude-opus-5-5-high'), 'Claude and GPT models');
    assert.equal(modelQuotaGroup('gpt-oss-120b-medium'), 'Claude and GPT models');
    assert.equal(parseAgyModels('Fetching available models...\n').length, 0);
    assert.equal(parseAgyUsage('garbage\nGemini Models\tWeekly Limit Remaining\t50%\t').length, 1);
  });
});

describe('loadBridgeConfig binary lookup', () => {
  // These fixed paths are checked before PATH, so a CLI installed there would decide the result.
  const hostCli = ['/usr/local/bin/agy', '/usr/local/bin/claude'].find((p) => existsSync(p));
  const skip = hostCli ? `${hostCli} exists on this host and wins over PATH` : false;
  let root;
  let env;

  before(() => {
    root = mkdtempSync(join(tmpdir(), 'cli-bridge-'));
    mkdirSync(join(root, 'empty'));
    mkdirSync(join(root, 'bin'));
    for (const name of ['agy', 'claude']) {
      writeFileSync(join(root, 'bin', name), '#!/bin/sh\n', { mode: 0o755 });
    }
    env = { HOME: join(root, 'empty') };
  });

  after(() => {
    rmSync(root, { recursive: true, force: true });
  });

  async function health(config) {
    const server = createBridgeServer({ ...config, token: 'x' });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    try {
      const res = await fetch(`http://127.0.0.1:${server.address().port}/health`);
      return await res.json();
    } finally {
      server.close();
    }
  }

  it('finds a CLI that is only on PATH, and health reports it', { skip }, async () => {
    const PATH = [join(root, 'empty'), join(root, 'bin')].join(delimiter);
    const config = loadBridgeConfig({ ...env, PATH });
    assert.equal(config.claudeBin, join(root, 'bin', 'claude'));
    assert.equal(config.agyBin, join(root, 'bin', 'agy'));
    const h = await health(config);
    assert.equal(h.claude_available, true);
    assert.equal(h.agy_available, true);
  });

  it('falls back to the bare name when there is no binary, and health reports false', { skip }, async () => {
    const config = loadBridgeConfig({ ...env, PATH: join(root, 'empty') });
    assert.equal(config.claudeBin, 'claude');
    assert.equal(config.agyBin, 'agy');
    const h = await health(config);
    assert.equal(h.claude_available, false);
    assert.equal(h.agy_available, false);
  });
});

describe('checkBridgeExposure', () => {
  it('refuses to start without a token on any interface', () => {
    for (const host of ['0.0.0.0', '::', '', '172.17.0.1', '127.0.0.1']) {
      const r = checkBridgeExposure({ host, token: '' });
      assert.equal(r.ok, false, host);
      assert.match(r.message, /without CLI_BRIDGE_TOKEN/);
    }
  });
  it('is silent when a token is set', () => {
    assert.deepEqual(checkBridgeExposure({ host: '0.0.0.0', token: 'x' }), { ok: true });
  });
});

describe('a bridge created without a token', () => {
  it('fails closed: every API call is unauthorized, health still answers', async () => {
    const server = createBridgeServer({ token: '', agyBin: '/mock/agy', claudeBin: '/mock/claude', runner: async () => 'should not run' });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      assert.equal((await fetch(`${base}/health`)).status, 200);
      for (const [path, init] of [
        ['/claude/v1/models', {}],
        ['/agy/v1/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"messages":[{"role":"user","content":"hi"}]}' }],
      ]) {
        assert.equal((await fetch(`${base}${path}`, init)).status, 401, path);
        assert.equal((await fetch(`${base}${path}`, { ...init, headers: { ...(init.headers || {}), authorization: 'Bearer ' } })).status, 401, path);
      }
    } finally {
      server.close();
    }
  });
});

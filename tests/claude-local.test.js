import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  PROVIDER_PRESETS,
  callAiModel,
  fetchProviderModels,
  isLocalClaude,
  runLocalClaude,
} from '../src/ai.js';

const local = { provider_type: 'claude-code', base_url: 'local', model: 'haiku' };

describe('Claude Code CLI in the hub container (setup-token)', () => {
  it('defaults to the in-container CLI with Haiku', () => {
    assert.equal(PROVIDER_PRESETS['claude-code'].defaultBaseUrl, 'local');
    assert.equal(PROVIDER_PRESETS['claude-code'].defaultModel, 'haiku');
    assert.equal(isLocalClaude(local), true);
    assert.equal(isLocalClaude({ ...local, base_url: '' }), true);
    assert.equal(isLocalClaude({ ...local, base_url: 'http://host.docker.internal:3411/claude/v1' }), false);
    assert.equal(isLocalClaude({ ...local, provider_type: 'anthropic' }), false);
  });

  it('lists the Claude model aliases without a network call', async () => {
    const models = await fetchProviderModels(local, '', () => {
      throw new Error('no fetch expected');
    });
    assert.deepEqual(models.map((m) => m.id), ['haiku', 'sonnet', 'opus']);
  });

  it('passes the provider key as the token, and the system prompt and turns', async () => {
    let seen;
    const text = await callAiModel(
      local,
      'sk-ant-oat01-test',
      {
        systemPrompt: 'Be brief',
        messages: [
          { role: 'user', content: 'hi' },
          { role: 'assistant', content: 'hello' },
          { role: 'user', content: 'again' },
        ],
        claudeRunner: async (opts) => {
          seen = opts;
          return 'ok';
        },
      },
      () => {
        throw new Error('no fetch expected');
      },
    );
    assert.equal(text, 'ok');
    assert.equal(seen.token, 'sk-ant-oat01-test');
    assert.equal(seen.model, 'haiku');
    assert.equal(seen.systemPrompt, 'Be brief');
    assert.match(seen.prompt, /\[USER\]\nhi[\s\S]*\[PREVIOUS ASSISTANT REPLY\]\nhello[\s\S]*\[USER\]\nagain/);
  });

  it('runs the claude binary with the token in its env and the prompt on stdin', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'trail-claude-'));
    const bin = join(dir, 'claude');
    writeFileSync(
      bin,
      `#!/usr/bin/env node
let input = '';
process.stdin.on('data', (c) => { input += c; });
process.stdin.on('end', () => {
  process.stdout.write(JSON.stringify({ args: process.argv.slice(2), token: process.env.CLAUDE_CODE_OAUTH_TOKEN, input }));
});
`,
    );
    chmodSync(bin, 0o755);
    try {
      const out = JSON.parse(
        await runLocalClaude({ systemPrompt: 'sys', prompt: 'x'.repeat(200_000), model: 'haiku', token: 'tok', timeoutMs: 10_000, bin }),
      );
      assert.equal(out.token, 'tok');
      assert.equal(out.input.length, 200_000);
      assert.ok(out.args.includes('-p'));
      assert.deepEqual(out.args.slice(out.args.indexOf('--model'), out.args.indexOf('--model') + 2), ['--model', 'haiku']);
      assert.deepEqual(out.args.slice(out.args.indexOf('--system-prompt'), out.args.indexOf('--system-prompt') + 2), ['--system-prompt', 'sys']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('says how to sign in when there is no token', async () => {
    const saved = { oauth: process.env.CLAUDE_CODE_OAUTH_TOKEN, key: process.env.ANTHROPIC_API_KEY };
    delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
    delete process.env.ANTHROPIC_API_KEY;
    try {
      await assert.rejects(runLocalClaude({ prompt: 'hi', timeoutMs: 1000, bin: '/nonexistent' }), /setup-token/);
    } finally {
      if (saved.oauth !== undefined) process.env.CLAUDE_CODE_OAUTH_TOKEN = saved.oauth;
      if (saved.key !== undefined) process.env.ANTHROPIC_API_KEY = saved.key;
    }
  });
});

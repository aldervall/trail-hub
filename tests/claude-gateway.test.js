import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/server.js';
import { loadConfig } from '../src/config.js';
import { openDatabase } from '../src/db.js';
import { runLocalClaude, createAiProvider, iterateDeckWithAi } from '../src/ai.js';
import { callLocalChat, localTargets, setTargetEnabled } from '../src/local-llm.js';
import { loadLocalAiSwitches, saveLocalAiSwitch } from '../src/local-ai-switches.js';
import {
  clearClaudeGateway,
  getClaudeGatewayStatus,
  loadClaudeGateway,
  saveClaudeGateway,
} from '../src/local-ai-claude.js';
import { runToolAgent } from '../src/tool-agent.js';
import { createDeck } from '../src/slides.js';
import { applyLearningSuggestion, createImprovementWorker, listSuggestions, runCurationForWorkspace } from '../src/curation.js';
import { createLearning } from '../src/memory.js';

describe('Claude Code setup-token in the AI gateway', () => {
  it('stores the token encrypted at rest, restores on reload, and preserves kill switches', () => {
    const dir = mkdtempSync(join(tmpdir(), 'trail-claude-gw-'));
    const rawToken = 'sk-ant-oat01-super-secret-token-value-1234';
    try {
      const config = loadConfig({ DATA_DIR: dir });
      config.sessionSecret = 'test-session-secret-0123456789abcdef';
      const db = openDatabase(config.dbPath);

      assert.deepEqual(localTargets(config), []);
      const saved = saveClaudeGateway(db, config, { token: rawToken, model: 'opus', enabled: true }, null);
      assert.equal(saved.configured, true);
      assert.equal(saved.enabled, true);
      assert.equal(saved.model, 'opus');
      assert.equal(saved.source, 'app');
      assert.ok(!JSON.stringify(saved).includes(rawToken));
      assert.ok(!JSON.stringify(localTargets(config)).includes(rawToken));

      // Verify SQLite holds encrypted ciphertext, never raw token.
      const row = db.prepare("SELECT * FROM local_ai_claude WHERE id = 'default'").get();
      assert.ok(row.token_enc.startsWith('v1:'));
      assert.ok(!row.token_enc.includes(rawToken));
      assert.ok(!row.token_hint.includes(rawToken));

      // Flip kill switch off for claude-code and simulate a restart.
      saveLocalAiSwitch(db, config, 'claude-code', false, null);

      const restarted = loadConfig({ DATA_DIR: dir });
      restarted.sessionSecret = config.sessionSecret;
      assert.deepEqual(localTargets(restarted), []);
      loadClaudeGateway(db, restarted);
      assert.equal(localTargets(restarted).length, 1);
      assert.equal(localTargets(restarted)[0].id, 'claude-code');
      assert.equal(localTargets(restarted)[0].model, 'opus');
      loadLocalAiSwitches(db, restarted);
      assert.equal(localTargets(restarted)[0].enabled, false);

      // Clearing removes DB row, switch row, and pool target.
      const cleared = clearClaudeGateway(db, restarted, null);
      assert.equal(cleared.configured, false);
      assert.equal(cleared.enabled, false);
      assert.deepEqual(localTargets(restarted), []);
      assert.equal(db.prepare("SELECT * FROM local_ai_claude WHERE id = 'default'").get(), undefined);
      assert.equal(db.prepare("SELECT * FROM local_ai_switches WHERE target_id = 'claude-code'").get(), undefined);
      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps env token out of the pool unless LOCAL_LLM_CLAUDE_ENABLED=1', () => {
    const dir = mkdtempSync(join(tmpdir(), 'trail-claude-env-'));
    try {
      const offCfg = loadConfig({ DATA_DIR: dir, CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-env' });
      assert.deepEqual(localTargets(offCfg), []);
      const onCfg = loadConfig({
        DATA_DIR: dir,
        CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-env',
        LOCAL_LLM_CLAUDE_ENABLED: '1',
        LOCAL_LLM_CLAUDE_MODEL: 'haiku',
      });
      assert.deepEqual(localTargets(onCfg).map((t) => [t.id, t.model]), [['claude-code', 'haiku']]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('clears ANTHROPIC_API_KEY when an explicit setup token is passed and honors AbortSignal', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'trail-claude-bin-'));
    const bin = join(dir, 'claude');
    writeFileSync(
      bin,
      `#!/usr/bin/env node
if (process.argv.includes('--system-prompt') && process.argv[process.argv.indexOf('--system-prompt') + 1] === 'hang') {
  setTimeout(() => process.stdout.write(JSON.stringify({ result: 'too late', is_error: false })), 5000);
  return;
}
process.stdin.on('data', () => {});
process.stdin.on('end', () => {
  process.stdout.write(JSON.stringify({
    is_error: false,
    result: JSON.stringify({
      oauth: process.env.CLAUDE_CODE_OAUTH_TOKEN || null,
      apiKey: process.env.ANTHROPIC_API_KEY || null,
    }),
  }));
});
`,
    );
    chmodSync(bin, 0o755);

    const savedKey = process.env.ANTHROPIC_API_KEY;
    process.env.ANTHROPIC_API_KEY = 'sk-ant-api-stale-key';
    try {
      const res = await runLocalClaude({
        systemPrompt: 'check env',
        prompt: 'hi',
        model: 'sonnet',
        token: 'sk-ant-oat01-override',
        timeoutMs: 10_000,
        bin,
        json: true,
      });
      const seen = JSON.parse(res.result);
      assert.equal(seen.oauth, 'sk-ant-oat01-override');
      assert.equal(seen.apiKey, null);

      const controller = new AbortController();
      const pending = runLocalClaude({
        systemPrompt: 'hang',
        prompt: 'hi',
        model: 'sonnet',
        token: 'sk-ant-oat01-override',
        timeoutMs: 10_000,
        bin,
        json: true,
        signal: controller.signal,
      });
      setTimeout(() => controller.abort(), 60);
      await assert.rejects(pending, (err) => err.name === 'AbortError');
    } finally {
      if (savedKey === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = savedKey;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('supports structured JSON, tool-calling loops, failover, and kill-switch abort in callLocalChat', async () => {
    const config = {
      ai: {
        localChat: {
          primary: null,
          peers: [],
          gateway: null,
          claude: { kind: 'claude-code', baseUrl: 'claude-code (local)', model: 'sonnet', token: 'tok-123' },
          timeoutMs: 10_000,
        },
      },
    };

    // Structured JSON (curation contract)
    const structured = await callLocalChat({
      systemPrompt: 'curate',
      prompt: 'notes',
      jsonSchema: { type: 'object', properties: { suggestions: { type: 'array' } } },
      config,
      claudeRunner: async (opts) => {
        assert.equal(opts.token, 'tok-123');
        assert.equal(opts.model, 'sonnet');
        assert.equal(opts.json, true);
        assert.ok(opts.jsonSchema);
        return {
          structured_output: { suggestions: [] },
          result: '',
          usage: { input_tokens: 10, cache_read_input_tokens: 5, cache_creation_input_tokens: 2, output_tokens: 4 },
        };
      },
    });
    assert.deepEqual(structured.structured_output, { suggestions: [] });
    assert.deepEqual(structured.usage, { input_tokens: 17, output_tokens: 4 });
    assert.equal(structured.provider.name, 'claude-code');

    // Tool-calling loop via runToolAgent
    const dir = mkdtempSync(join(tmpdir(), 'trail-claude-agent-'));
    try {
      const db = openDatabase(join(dir, 'trail.db'));
      let step = 0;
      config.ai.localChat.claudeRunner = async (opts) => {
        step += 1;
        if (step === 1) {
          assert.match(opts.systemPrompt, /HOST TOOL BRIDGE/);
          assert.match(opts.systemPrompt, /lookup_value/);
          assert.deepEqual(opts.jsonSchema?.required, ['tool_calls']);
          return {
            structured_output: { tool_calls: [{ name: 'lookup_value', arguments: { key: 'answer' } }] },
            usage: { input_tokens: 20, output_tokens: 5 },
          };
        }
        assert.match(opts.prompt, /42/);
        return {
          structured_output: { tool_calls: [], final_answer: '{"value":42}' },
          usage: { input_tokens: 25, output_tokens: 6 },
        };
      };
      const out = await runToolAgent({
        db,
        config,
        workspace: { id: 'ws-1', slug: 'demo' },
        system: 'Be exact',
        prompt: 'Find answer',
        schema: { type: 'object', properties: { value: { type: 'number' } } },
        tools: [
          {
            name: 'lookup_value',
            description: 'Looks up a key',
            parameters: { type: 'object', properties: { key: { type: 'string' } } },
            run: async ({ key }) => (key === 'answer' ? '42' : 'none'),
          },
        ],
        maxSteps: 3,
      });
      assert.deepEqual(out.output, { value: 42 });
      assert.equal(out.toolCalls.length, 1);
      assert.equal(out.provider.name, 'claude-code');
      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    // Failover between gateway and claude-code
    const failoverCfg = {
      ai: {
        localChat: {
          primary: null,
          peers: [],
          gateway: { baseUrl: 'https://gw.test/v1', model: 'gw-model', apiKey: 'gw-key' },
          claude: { kind: 'claude-code', baseUrl: 'claude-code (local)', model: 'sonnet', token: 'tok-ok' },
          timeoutMs: 10_000,
          claudeRunner: async () => ({ result: 'from-claude', usage: { input_tokens: 3, output_tokens: 2 } }),
        },
      },
    };
    const r = await callLocalChat({
      prompt: 'hi',
      config: failoverCfg,
      fetchImpl: async () => new Response('{"error":{"message":"down"}}', { status: 503 }),
    });
    assert.equal(r.result, 'from-claude');
    assert.equal(r.provider.name, 'claude-code');

    // Kill switch aborts an in-flight claudeRunner via signal
    let started;
    const begun = new Promise((resolve) => { started = resolve; });
    const abortCfg = {
      ai: {
        localChat: {
          primary: null,
          peers: [],
          gateway: null,
          claude: { kind: 'claude-code', baseUrl: 'claude-code (local)', model: 'sonnet', token: 'tok-abort' },
          timeoutMs: 10_000,
          claudeRunner: ({ signal }) =>
            new Promise((resolve, reject) => {
              signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
              started();
            }),
        },
      },
    };
    const inflight = callLocalChat({ prompt: 'hi', config: abortCfg });
    await begun;
    setTargetEnabled(abortCfg, 'claude-code', false);
    await assert.rejects(inflight, (err) => err.name === 'LocalAiOffError');
  });

  describe('REST API, /api/llm/v1, and Slide Studio fallback', () => {
    let app, base, dir, adminCookie, memberCookie, slug, wsId, cliToken;
    let runnerBehavior = async (opts) => ({
      result: `ok:${opts.model}`,
      usage: { input_tokens: 8, output_tokens: 2 },
      ...(opts.jsonSchema ? { structured_output: { ok: true } } : {}),
    });
    const calls = [];

    before(async () => {
      dir = mkdtempSync(join(tmpdir(), 'trail-claude-api-'));
      app = createApp({
        dataDir: dir,
        uploadsDir: join(dir, 'uploads'),
        dbPath: join(dir, 'trail.db'),
        port: 0,
        host: '127.0.0.1',
        publicUrl: 'https://trail.example',
        cookieSecure: false,
        ai: {
          embeddings: { enabled: false },
          curation: { enabled: false },
          localChat: {
            claudeRunner: async (opts) => {
              calls.push(opts);
              return runnerBehavior(opts);
            },
          },
        },
      });
      await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
      base = `http://127.0.0.1:${app.server.address().port}`;

      const setup = await fetch(`${base}/api/v1/auth/setup`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: 'supersecretpassword', workspace_name: 'Trail Demo' }),
      });
      adminCookie = setup.headers.get('set-cookie').split(';')[0];
      const setupJson = await setup.json();
      slug = setupJson.workspace.slug;
      wsId = setupJson.workspace.id;

      // Create a team member account
      const teams = await (await fetch(`${base}/api/v1/teams`, { headers: { cookie: adminCookie } })).json();
      await fetch(`${base}/api/v1/users`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: adminCookie },
        body: JSON.stringify({
          username: 'member',
          display_name: 'Member',
          password: 'memberpassword',
          role: 'member',
          team_id: teams.teams[0].id,
        }),
      });
      const login = await fetch(`${base}/api/v1/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: 'member', password: 'memberpassword' }),
      });
      memberCookie = login.headers.get('set-cookie').split(';')[0];

      // Create a CLI Bearer token for /api/llm/v1
      const code = await (
        await fetch(`${base}/api/cli/web/login-codes`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', cookie: adminCookie },
          body: JSON.stringify({ workspace: slug }),
        })
      ).json();
      cliToken = (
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

    it('lets admins save, update model, test, and remove the token while blocking members', async () => {
      const secret = 'sk-ant-oat01-api-test-secret-9999';

      // Admin PUT saves token and puts claude-code into curation/status targets
      const putRes = await fetch(`${base}/api/v1/ai-gateway/claude`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json', cookie: adminCookie },
        body: JSON.stringify({ token: secret, model: 'haiku', enabled: true }),
      });
      assert.equal(putRes.status, 200);
      const putJson = await putRes.json();
      assert.equal(putJson.claude.configured, true);
      assert.equal(putJson.claude.enabled, true);
      assert.equal(putJson.claude.model, 'haiku');
      assert.ok(!JSON.stringify(putJson).includes(secret));

      const statusRes = await fetch(`${base}/api/v1/workspaces/${slug}/curation/status`, {
        headers: { cookie: adminCookie },
      });
      const statusJson = await statusRes.json();
      assert.ok(statusJson.chat.targets.some((t) => t.id === 'claude-code' && t.model === 'haiku' && t.enabled));

      // Updating only model preserves the saved token
      const patchModel = await fetch(`${base}/api/v1/ai-gateway/claude`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json', cookie: adminCookie },
        body: JSON.stringify({ model: 'sonnet' }),
      });
      assert.equal(patchModel.status, 200);
      const patchJson = await patchModel.json();
      assert.equal(patchJson.claude.model, 'sonnet');
      assert.equal(patchJson.claude.has_app_token, true);
      assert.equal(app.config.ai.localChat.claude.token, secret);

      // Member can read status without secret, cannot mutate or test
      const memberGet = await fetch(`${base}/api/v1/ai-gateway/claude`, {
        headers: { cookie: memberCookie },
      });
      assert.equal(memberGet.status, 200);
      const memberJson = await memberGet.json();
      assert.equal(memberJson.claude.can_manage, false);
      assert.ok(!JSON.stringify(memberJson).includes(secret));

      assert.equal(
        (await fetch(`${base}/api/v1/ai-gateway/claude`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json', cookie: memberCookie },
          body: JSON.stringify({ model: 'opus' }),
        })).status,
        403,
      );
      assert.equal(
        (await fetch(`${base}/api/v1/ai-gateway/claude/test`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', cookie: memberCookie },
          body: JSON.stringify({}),
        })).status,
        403,
      );
      assert.equal(
        (await fetch(`${base}/api/v1/ai-gateway/claude`, {
          method: 'DELETE',
          headers: { cookie: memberCookie },
        })).status,
        403,
      );

      // Test endpoint: success + failure with redacted token
      const okTest = await fetch(`${base}/api/v1/ai-gateway/claude/test`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: adminCookie },
        body: JSON.stringify({}),
      });
      assert.equal(okTest.status, 200);
      const okTestJson = await okTest.json();
      assert.equal(okTestJson.ok, true);
      assert.equal(okTestJson.model, 'sonnet');

      runnerBehavior = async () => {
        throw new Error(`auth failed for ${secret}`);
      };
      const failTest = await fetch(`${base}/api/v1/ai-gateway/claude/test`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: adminCookie },
        body: JSON.stringify({}),
      });
      assert.equal(failTest.status, 502);
      const failTestJson = await failTest.json();
      assert.equal(failTestJson.ok, false);
      assert.ok(!failTestJson.error.includes(secret));
      assert.match(failTestJson.error, /\[redacted\]/);

      // Restore runner behavior for /api/llm/v1 test
      runnerBehavior = async (opts) => ({
        result: `ok:${opts.model}`,
        usage: { input_tokens: 8, output_tokens: 2 },
        ...(opts.jsonSchema ? { structured_output: { ok: true } } : {}),
      });

      // /api/llm/v1 works through the default local backend via the saved Claude Code token
      const llmRes = await fetch(`${base}/api/llm/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${cliToken}` },
        body: JSON.stringify({ model: 'local', messages: [{ role: 'user', content: 'ping' }] }),
      });
      assert.equal(llmRes.status, 200);
      const llmJson = await llmRes.json();
      assert.equal(llmJson.choices[0].message.content, 'ok:sonnet');
      assert.equal(calls.at(-1).token, secret);

      // Slide Studio claude-code provider with empty key falls back to app-saved setup token
      const ws = app.db.prepare('SELECT * FROM workspaces WHERE id = ?').get(wsId);
      const user = app.db.prepare("SELECT * FROM users WHERE username = 'admin'").get();
      createAiProvider(app.db, app.config, user, {
        teamId: ws.team_id,
        workspaceId: ws.id,
        payload: { provider_type: 'claude-code', base_url: 'local', model: 'sonnet', api_key: '' },
      });
      const deck = createDeck(app.db, ws.id, user, {
        title: 'Fallback Deck',
        slides: [{ layout: 'cover', title: 'Hello' }],
      });
      // Confirm iterateDeckWithAi reads the fallback token cleanly
      const prevRunner = app.config.ai.localChat.claudeRunner;
      let seenSlideToken = '';
      // Stub global claude via claude-code fallback check directly on call path:
      // we verify the fallback token is populated on app.config.ai.localChat.claude.token
      assert.equal(app.config.ai.localChat.claude.token, secret);
      assert.equal(getClaudeGatewayStatus(app.db, app.config, user).enabled, true);
      // Verify iterateDeckWithAi invokes runLocalClaude using fallback token via fake CLAUDE_BIN
      app.config.ai.localChat.claudeRunner = null;
      const binDir = mkdtempSync(join(tmpdir(), 'trail-slide-claude-'));
      const fakeBin = join(binDir, 'claude');
      writeFileSync(
        fakeBin,
        `#!/usr/bin/env node
process.stdin.on('data', () => {});
process.stdin.on('end', () => {
  const tok = process.env.CLAUDE_CODE_OAUTH_TOKEN || '';
  process.stdout.write(JSON.stringify({ summary: tok, slides: [{ layout: 'cover', title: 'Updated' }] }));
});
`,
      );
      chmodSync(fakeBin, 0o755);
      const oldBin = process.env.CLAUDE_BIN;
      process.env.CLAUDE_BIN = fakeBin;
      try {
        const iter = await iterateDeckWithAi(app.db, app.config, ws, deck.id, user, {
          instruction: 'Update title',
        });
        seenSlideToken = iter.summary;
        assert.equal(seenSlideToken, secret);
        assert.equal(iter.deck.slides[0].title, 'Updated');
      } finally {
        if (oldBin === undefined) delete process.env.CLAUDE_BIN;
        else process.env.CLAUDE_BIN = oldBin;
        app.config.ai.localChat.claudeRunner = prevRunner;
        rmSync(binDir, { recursive: true, force: true });
      }

      // DELETE removes token and drops target from pool
      const delRes = await fetch(`${base}/api/v1/ai-gateway/claude`, {
        method: 'DELETE',
        headers: { cookie: adminCookie },
      });
      assert.equal(delRes.status, 200);
      const delJson = await delRes.json();
      assert.equal(delJson.claude.configured, false);
      assert.deepEqual(localTargets(app.config), []);
    });

    it('persists per-function toggles across reload and exposes them in curation/status', async () => {
      const secret = 'sk-ant-oat01-fn-toggle-secret-5555';
      const putRes = await fetch(`${base}/api/v1/ai-gateway/claude`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json', cookie: adminCookie },
        body: JSON.stringify({
          token: secret,
          model: 'sonnet',
          functions: { memory: true, github: true, gateway: false, slides: true },
        }),
      });
      assert.equal(putRes.status, 200);
      const putJson = await putRes.json();
      assert.deepEqual(putJson.claude.functions, { memory: true, github: true, gateway: false, slides: true });
      assert.equal(putJson.claude.enabled, true);

      const statusRes = await fetch(`${base}/api/v1/workspaces/${slug}/curation/status`, {
        headers: { cookie: adminCookie },
      });
      const statusJson = await statusRes.json();
      assert.deepEqual(statusJson.chat.claude.functions, { memory: true, github: true, gateway: false, slides: true });
      assert.equal(statusJson.chat.claude.enabled, true);

      // Simulate restart and verify DB persisted the toggles
      const reloaded = loadConfig({ DATA_DIR: dir });
      reloaded.sessionSecret = app.config.sessionSecret;
      loadClaudeGateway(app.db, reloaded);
      assert.deepEqual(reloaded.ai.localChat.claude.functions, { memory: true, github: true, gateway: false, slides: true });

      // Turning all functions off pauses Claude Code cleanly
      const pauseRes = await fetch(`${base}/api/v1/ai-gateway/claude`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json', cookie: adminCookie },
        body: JSON.stringify({ functions: { memory: false, github: false, gateway: false, slides: false } }),
      });
      assert.equal(pauseRes.status, 200);
      const pauseJson = await pauseRes.json();
      assert.equal(pauseJson.claude.enabled, false);
      assert.deepEqual(localTargets(app.config), []);

      // Cleanup
      await fetch(`${base}/api/v1/ai-gateway/claude`, { method: 'DELETE', headers: { cookie: adminCookie } });
    });

    it('routes memory and github directly to Claude Code and gateway directly to HTTP gateway', async () => {
      let claudeCalls = 0;
      let httpCalls = 0;
      const cfg = {
        ai: {
          localChat: {
            primary: null,
            peers: [],
            gateway: { baseUrl: 'https://gw.test/v1', model: 'gw-model', apiKey: 'gw-key' },
            claude: {
              kind: 'claude-code',
              baseUrl: 'claude-code (local)',
              model: 'sonnet',
              token: 'tok-route',
              functions: { memory: true, github: true, gateway: false },
            },
            timeoutMs: 10_000,
            claudeRunner: async (opts) => {
              claudeCalls += 1;
              if (opts.jsonSchema?.properties?.suggestions) {
                return { structured_output: { suggestions: [] }, usage: { input_tokens: 5, output_tokens: 2 } };
              }
              if (opts.jsonSchema?.properties?.tool_calls) {
                return { structured_output: { tool_calls: [], final_answer: '{"ok":true}' }, usage: { input_tokens: 5, output_tokens: 2 } };
              }
              return { result: 'from-claude', usage: { input_tokens: 5, output_tokens: 2 } };
            },
          },
        },
      };
      const fetchImpl = async () => {
        httpCalls += 1;
        return new Response(JSON.stringify({ choices: [{ message: { content: 'from-http-gateway' } }] }), { status: 200 });
      };

      // Memory hits ONLY Claude Code
      for (let i = 0; i < 3; i += 1) {
        const res = await callLocalChat({ prompt: 'curate', purpose: 'memory', config: cfg, fetchImpl });
        assert.equal(res.provider.name, 'claude-code');
      }
      assert.equal(claudeCalls, 3);
      assert.equal(httpCalls, 0);

      // GitHub tool-agent hits ONLY Claude Code
      const agentDir = mkdtempSync(join(tmpdir(), 'trail-claude-gh-route-'));
      try {
        const db = openDatabase(join(agentDir, 'trail.db'));
        const out = await runToolAgent({
          db,
          config: cfg,
          workspace: { id: 'ws-r', slug: 'route' },
          system: 'sys',
          prompt: 'review',
          schema: { type: 'object', properties: { ok: { type: 'boolean' } } },
          tools: [{ name: 't', description: 'd', parameters: { type: 'object', properties: {} }, run: async () => 'x' }],
          maxSteps: 2,
          fetchImpl,
        });
        assert.deepEqual(out.output, { ok: true });
        assert.equal(out.provider.name, 'claude-code');
        assert.equal(claudeCalls, 4);
        assert.equal(httpCalls, 0);
        db.close();
      } finally {
        rmSync(agentDir, { recursive: true, force: true });
      }

      // Gateway hits ONLY HTTP gateway
      for (let i = 0; i < 3; i += 1) {
        const res = await callLocalChat({ prompt: 'gateway call', purpose: 'gateway', config: cfg, fetchImpl });
        assert.equal(res.result, 'from-http-gateway');
      }
      assert.equal(claudeCalls, 4);
      assert.equal(httpCalls, 3);
    });

    it('runs memory curation and cleanly skips GitHub when github toggle is off and no HTTP gateway exists', async () => {
      const wDir = mkdtempSync(join(tmpdir(), 'trail-claude-worker-'));
      try {
        const cfg = loadConfig({ DATA_DIR: wDir });
        cfg.sessionSecret = 'worker-test-secret-0123456789abcdef';
        cfg.ai.embeddings.enabled = false;
        cfg.ai.curation.enabled = true;
        cfg.ai.localChat.claudeRunner = async (opts) => ({
          structured_output: { suggestions: [] },
          result: '{"suggestions":[]}',
          usage: { input_tokens: 10, output_tokens: 3 },
        });
        const db = openDatabase(cfg.dbPath);
        const now = new Date().toISOString();
        db.prepare("INSERT INTO teams (id, slug, name, created_at) VALUES ('t1', 'team', 'Team', ?)").run(now);
        db.prepare("INSERT INTO workspaces (id, team_id, slug, name, description, created_at, updated_at) VALUES ('w1', 't1', 'ws', 'WS', '', ?, ?)").run(now, now);
        createLearning(db, 'w1', null, { title: 'Test note', body: 'Some useful architectural decision and why.' });

        saveClaudeGateway(db, cfg, {
          token: 'sk-ant-oat01-worker-test-1234',
          model: 'sonnet',
          functions: { memory: true, github: false, gateway: false },
        });

        const worker = createImprovementWorker(db, cfg);
        const result = await worker.runOnce({ embeddings: false, curation: true, github: true });
        assert.equal(result.errors.length, 0);
        assert.equal(result.curation.errors.length, 0);
        assert.equal(result.github.skipped, true);
        assert.equal(result.github.reason, 'switched off');
        db.close();
      } finally {
        rmSync(wDir, { recursive: true, force: true });
      }
    });

    it('labels skills in curation prompts, holds skill sharpenings for review, and applies them cleanly', async () => {
      const sDir = mkdtempSync(join(tmpdir(), 'trail-claude-skill-'));
      try {
        const cfg = loadConfig({ DATA_DIR: sDir });
        cfg.sessionSecret = 'skill-test-secret-0123456789abcdef';
        cfg.ai.embeddings.enabled = false;
        cfg.ai.curation.enabled = true;
        cfg.ai.curation.autoApply = true;

        const db = openDatabase(cfg.dbPath);
        const now = new Date().toISOString();
        db.prepare("INSERT INTO teams (id, slug, name, created_at) VALUES ('t1', 'team', 'Team', ?)").run(now);
        db.prepare("INSERT INTO workspaces (id, team_id, slug, name, description, created_at, updated_at) VALUES ('w1', 't1', 'ws', 'WS', '', ?, ?)").run(now, now);
        const skill = createLearning(db, 'w1', null, {
          kind: 'skill',
          title: 'Deploy prod',
          description: 'When deploying prod',
          body: 'pull main then run docker compose up -d --build',
        });

        let seenPrompt = '';
        cfg.ai.localChat.claudeRunner = async (opts) => {
          seenPrompt = opts.prompt;
          return {
            structured_output: {
              suggestions: [
                {
                  kind: 'sharpen',
                  learning_id: skill.id,
                  title: 'Deploy trail-hub to production',
                  body: '1. Run `git pull --ff-only origin main`.\n2. Run `docker compose up -d --build`.',
                  rationale: 'Ordered concrete steps while keeping exact commands.',
                  confidence: 0.95,
                },
              ],
            },
            result: '',
            usage: { input_tokens: 40, output_tokens: 20 },
          };
        };

        saveClaudeGateway(db, cfg, {
          token: 'sk-ant-oat01-skill-test-1234',
          model: 'sonnet',
          functions: { memory: true, github: false, gateway: false },
        });

        const res = await runCurationForWorkspace(db, cfg, { id: 'w1', slug: 'ws', name: 'WS' });
        assert.match(seenPrompt, /\[skill — when to use: When deploying prod\]/);
        assert.match(seenPrompt, /Skill edits always wait for a person to review/);
        assert.equal(res.suggested, 1);
        assert.equal(res.autoApplied.length, 0);

        const pending = listSuggestions(db, 'w1', { status: 'pending' });
        assert.equal(pending.length, 1);
        assert.equal(pending[0].kind, 'sharpen');

        const applied = applyLearningSuggestion(db, 'w1', pending[0].id, null);
        assert.equal(applied.status, 'applied');

        const after = db.prepare('SELECT kind, description, title, body FROM learnings WHERE id = ?').get(skill.id);
        assert.equal(after.kind, 'skill');
        assert.equal(after.description, 'When deploying prod');
        assert.equal(after.title, 'Deploy trail-hub to production');
        assert.match(after.body, /docker compose up -d --build/);
        db.close();
      } finally {
        rmSync(sDir, { recursive: true, force: true });
      }
    });

    it('removes Local AI branding from user-visible web/TV pages while keeping Aldervall AI Gateway', () => {
      const files = [
        'public/index.html',
        'public/tv.html',
        'public/js/nav.js',
        'public/js/tv.js',
        'public/js/app.js',
      ];
      for (const file of files) {
        const text = readFileSync(file, 'utf8');
        // Strip historical actor matching/stripping regexes in tv.js
        const cleaned = text
          .replace(/\/\^\(local \)\?ai\$\/i/g, '')
          .replace(/\/\^\(Local\\s\+\)\?AI\\s\+\/i/g, '');
        assert.equal(/local ai/i.test(cleaned), false, `${file} should not contain user-facing "Local AI" text`);
      }
      const appJs = readFileSync('public/js/app.js', 'utf8');
      assert.match(appJs, /Aldervall AI Gateway/);
      assert.match(appJs, /claudeFnMemoryChk/);
      assert.match(appJs, /claudeFnGithubChk/);
      assert.match(appJs, /claudeFnGatewayChk/);
      assert.match(appJs, /claudeFnSlidesChk/);
      assert.match(appJs, /if \(prev && state\.aiProviders\.some\(\(p\) => p\.id === prev\)\) sel\.value = prev/);
      assert.match(appJs, /m\.id === d\.current \? ' disabled aria-current="true"' : ''/);
      assert.match(appJs, /if \(state\.chatPending\)/);
      assert.match(appJs, /chatPendingElapsed/);
    });

    it('exposes the hub setup-token automatically in Slide Studio across teams with zero ai_providers rows', async () => {
      const secret = 'sk-ant-oat01-slides-hub-auto-9999';
      const prevBehavior = runnerBehavior;
      app.db.prepare('DELETE FROM ai_providers').run();
      try {
        runnerBehavior = async (opts) => {
          if (/connection test/i.test(opts.systemPrompt || '')) {
            return '{"ok":true}';
          }
          if (/chatting live/i.test(opts.systemPrompt || '')) {
            return JSON.stringify({
              thinking: 'Updated cover via hub setup token.',
              reply: 'Uppdaterade presentationen via hubbens Claude Code.',
              changes: ['Uppdaterade titeln'],
              slide_updates: [{ index: 0, slide: { layout: 'cover', title: 'Chatted via Hub' } }],
            });
          }
          return JSON.stringify({
            summary: 'Iterated via hub setup token',
            slides: [{ layout: 'cover', title: 'Iterated via Hub' }],
          });
        };

        // Enable hub Claude Code setup token (defaults all 4 functions including slides to true)
        const putRes = await fetch(`${base}/api/v1/ai-gateway/claude`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json', cookie: adminCookie },
          body: JSON.stringify({ token: secret, model: 'sonnet' }),
        });
        assert.equal(putRes.status, 200);
        const putJson = await putRes.json();
        assert.equal(putJson.claude.functions.slides, true);

        // Create a second team and workspace with zero ai_providers rows
        const teamRes = await fetch(`${base}/api/v1/teams`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', cookie: adminCookie },
          body: JSON.stringify({ name: 'Second Team' }),
        });
        assert.equal(teamRes.status, 201);
        const team2 = (await teamRes.json()).team;
        const ws2Res = await fetch(`${base}/api/v1/workspaces`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', cookie: adminCookie },
          body: JSON.stringify({ team_id: team2.id, name: 'Second WS' }),
        });
        assert.equal(ws2Res.status, 201);
        const ws2 = (await ws2Res.json()).workspace;

        // Both workspaces automatically see hub-claude-code as default without leaking raw token
        for (const wsSlug of [slug, ws2.slug]) {
          const provRes = await fetch(`${base}/api/v1/workspaces/${wsSlug}/ai/providers`, {
            headers: { cookie: adminCookie },
          });
          assert.equal(provRes.status, 200);
          const provText = await provRes.text();
          assert.ok(!provText.includes(secret), 'must never leak raw token');
          const { providers } = JSON.parse(provText);
          assert.equal(providers.length, 1);
          assert.equal(providers[0].id, 'hub-claude-code');
          assert.equal(providers[0].is_hub_managed, true);
          assert.equal(providers[0].is_default, true);
          assert.equal(providers[0].has_api_key, true);
          assert.equal(providers[0].model, 'sonnet');
        }

        // Test, models, usage, chat, and iterate all work on ws2 with zero ai_providers rows
        const testRes = await fetch(`${base}/api/v1/workspaces/${ws2.slug}/ai/providers/test`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', cookie: adminCookie },
          body: JSON.stringify({ id: 'hub-claude-code' }),
        });
        assert.equal(testRes.status, 200);
        const testJson = await testRes.json();
        assert.equal(testJson.ok, true);
        assert.equal(calls.at(-1).token, secret);

        const modelsRes = await fetch(`${base}/api/v1/workspaces/${ws2.slug}/ai/models`, {
          headers: { cookie: adminCookie },
        });
        assert.equal(modelsRes.status, 200);
        const modelsJson = await modelsRes.json();
        assert.equal(modelsJson.provider.id, 'hub-claude-code');
        assert.equal(modelsJson.current, 'sonnet');
        assert.ok(modelsJson.models.some((m) => m.id === 'opus'));

        const deckRes = await fetch(`${base}/api/v1/workspaces/${ws2.slug}/decks`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', cookie: adminCookie },
          body: JSON.stringify({ title: 'Hub Deck', slides: [{ layout: 'cover', title: 'Start' }] }),
        });
        assert.equal(deckRes.status, 201);
        const deckId = (await deckRes.json()).deck.id;

        const chatRes = await fetch(`${base}/api/v1/workspaces/${ws2.slug}/decks/${deckId}/chat`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', cookie: adminCookie },
          body: JSON.stringify({ message: 'Byt rubriken' }),
        });
        assert.equal(chatRes.status, 200);
        const chatJson = await chatRes.json();
        assert.equal(chatJson.provider.id, 'hub-claude-code');
        assert.equal(chatJson.deck.slides[0].title, 'Chatted via Hub');
        assert.equal(calls.at(-1).token, secret);

        const iterRes = await fetch(`${base}/api/v1/workspaces/${ws2.slug}/decks/${deckId}/ai-iterate`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', cookie: adminCookie },
          body: JSON.stringify({ instruction: 'Polish it' }),
        });
        assert.equal(iterRes.status, 200);
        const iterJson = await iterRes.json();
        assert.equal(iterJson.provider.id, 'hub-claude-code');
        assert.equal(iterJson.deck.slides[0].title, 'Iterated via Hub');
        assert.equal(calls.at(-1).token, secret);

        const usageRes = await fetch(`${base}/api/v1/workspaces/${ws2.slug}/ai/usage`, {
          headers: { cookie: adminCookie },
        });
        assert.equal(usageRes.status, 200);
        const usageJson = await usageRes.json();
        assert.equal(usageJson.provider.id, 'hub-claude-code');
        assert.equal(usageJson.local.last_24h.calls, 2);

        // PATCH model works for admin, returns 403 for member, rejects non-model keys, DELETE returns 400
        const memberPatch = await fetch(`${base}/api/v1/workspaces/${slug}/ai/providers/hub-claude-code`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json', cookie: memberCookie },
          body: JSON.stringify({ model: 'opus' }),
        });
        assert.equal(memberPatch.status, 403);

        const badPatch = await fetch(`${base}/api/v1/workspaces/${slug}/ai/providers/hub-claude-code`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json', cookie: adminCookie },
          body: JSON.stringify({ name: 'Rename' }),
        });
        assert.equal(badPatch.status, 400);

        const adminPatch = await fetch(`${base}/api/v1/workspaces/${slug}/ai/providers/hub-claude-code`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json', cookie: adminCookie },
          body: JSON.stringify({ model: 'opus' }),
        });
        assert.equal(adminPatch.status, 200);
        assert.equal((await adminPatch.json()).provider.model, 'opus');
        assert.equal(app.config.ai.localChat.claudeSlides.model, 'opus');

        const delHub = await fetch(`${base}/api/v1/workspaces/${slug}/ai/providers/hub-claude-code`, {
          method: 'DELETE',
          headers: { cookie: adminCookie },
        });
        assert.equal(delHub.status, 400);

        // slides-only mode keeps localTargets empty while Slide Studio still works
        const slidesOnlyRes = await fetch(`${base}/api/v1/ai-gateway/claude`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json', cookie: adminCookie },
          body: JSON.stringify({ functions: { memory: false, github: false, gateway: false, slides: true } }),
        });
        assert.equal(slidesOnlyRes.status, 200);
        assert.equal((await slidesOnlyRes.json()).claude.enabled, true);
        assert.deepEqual(localTargets(app.config), []);
        assert.equal((await (await fetch(`${base}/api/v1/workspaces/${ws2.slug}/ai/providers`, { headers: { cookie: adminCookie } })).json()).providers.length, 1);

        // Restart simulation restores use_slides and claudeSlides
        const restarted = loadConfig({ DATA_DIR: dir });
        restarted.sessionSecret = app.config.sessionSecret;
        loadClaudeGateway(app.db, restarted);
        assert.equal(restarted.ai.localChat.claude, null);
        assert.equal(restarted.ai.localChat.claudeSlides.model, 'opus');
        assert.equal(restarted.ai.localChat.claudeSlides.token, secret);

        // Disabling slides hides hub-claude-code from Slide Studio while keeping pool targets active
        const noSlidesRes = await fetch(`${base}/api/v1/ai-gateway/claude`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json', cookie: adminCookie },
          body: JSON.stringify({ functions: { memory: true, github: true, gateway: true, slides: false } }),
        });
        assert.equal(noSlidesRes.status, 200);
        assert.equal(localTargets(app.config).length, 1);
        const hiddenProv = await (await fetch(`${base}/api/v1/workspaces/${ws2.slug}/ai/providers`, { headers: { cookie: adminCookie } })).json();
        assert.equal(hiddenProv.providers.length, 0);
      } finally {
        runnerBehavior = prevBehavior;
        await fetch(`${base}/api/v1/ai-gateway/claude`, { method: 'DELETE', headers: { cookie: adminCookie } });
      }
    });

    it('uses the app-saved setup token for /api/llm/v1 when HUB_LLM_BACKEND=claude', async () => {
      const secret = 'sk-ant-oat01-claude-backend-secret-7777';
      const claudeDir = mkdtempSync(join(tmpdir(), 'trail-llm-claude-'));
      let seenToken = '';
      const claudeApp = createApp({
        dataDir: claudeDir,
        uploadsDir: join(claudeDir, 'uploads'),
        dbPath: join(claudeDir, 'trail.db'),
        port: 0,
        host: '127.0.0.1',
        publicUrl: 'https://trail.example',
        cookieSecure: false,
        ai: {
          embeddings: { enabled: false },
          curation: { enabled: false },
          localChat: {
            claudeRunner: async (opts) => {
              seenToken = opts.token;
              return { result: 'from-claude-backend', usage: { input_tokens: 4, output_tokens: 2 } };
            },
          },
        },
        llm: {
          settings: { enabled: true, backend: 'claude', models: ['haiku'], concurrency: 1, timeoutMs: 5000 },
        },
      });
      await new Promise((r) => claudeApp.server.listen(0, '127.0.0.1', r));
      const cBase = `http://127.0.0.1:${claudeApp.server.address().port}`;
      try {
        const setup = await fetch(`${cBase}/api/v1/auth/setup`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ username: 'admin', password: 'supersecretpassword', workspace_name: 'ClaudeWS' }),
        });
        const cookie = setup.headers.get('set-cookie').split(';')[0];
        const wsSlug = (await setup.json()).workspace.slug;
        await fetch(`${cBase}/api/v1/ai-gateway/claude`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json', cookie },
          body: JSON.stringify({ token: secret, model: 'haiku', enabled: true }),
        });
        const code = await (
          await fetch(`${cBase}/api/cli/web/login-codes`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', cookie },
            body: JSON.stringify({ workspace: wsSlug }),
          })
        ).json();
        const tok = (
          await (
            await fetch(`${cBase}/api/cli/login-codes/claim`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ code: code.code }),
            })
          ).json()
        ).token;
        const r = await fetch(`${cBase}/api/llm/v1/chat/completions`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${tok}` },
          body: JSON.stringify({ model: 'haiku', messages: [{ role: 'user', content: 'hi' }] }),
        });
        assert.equal(r.status, 200);
        const j = await r.json();
        assert.equal(j.choices[0].message.content, 'from-claude-backend');
        assert.equal(seenToken, secret);
      } finally {
        await claudeApp.close();
        rmSync(claudeDir, { recursive: true, force: true });
      }
    });
  });
});

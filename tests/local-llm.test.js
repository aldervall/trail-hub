import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PROVIDER_PRESETS, callAiModel } from '../src/ai.js';
import { loadConfig } from '../src/config.js';
import { LocalAiOffError, allTargetsOff, callLocalChat, hasTargetFor, localTargets, orderedTargets, parseJsonObject, repairJson, setTargetEnabled } from '../src/local-llm.js';

describe('tolerant JSON from the small local model', () => {
  const good = '{"summary":"s","findings":[{"path":"a.js","line":1,"title":"t"},{"path":"b.js","line":2,"title":"u"}]}';

  it('leaves valid JSON and fenced JSON alone', () => {
    assert.deepEqual(parseJsonObject(good).findings.length, 2);
    assert.deepEqual(parseJsonObject('```json\n' + good + '\n```').summary, 's');
    // Findings often quote code: a code block inside the answer is not the wrapper.
    const quoting = { findings: [{ body: 'Use:\n```js\nif (x) { return null; }\n```', confidence: 0.93 }] };
    const json = JSON.stringify(quoting);
    for (const reply of [json, '```json\n' + json + '\n```', 'Here:\n```json\n' + json + '\n```\nDone {ok}.', 'See ```js\nf({a})\n``` then ' + json]) {
      assert.deepEqual(parseJsonObject(reply), quoting);
    }
  });

  it('keeps the finished findings when the answer is cut off mid-list', () => {
    const cut = good.slice(0, good.indexOf('"b.js"') - 1); // second element is half written
    const parsed = parseJsonObject(cut);
    assert.equal(parsed.summary, 's');
    assert.deepEqual(parsed.findings, [{ path: 'a.js', line: 1, title: 't' }]);
  });

  it('keeps the finished findings when the answer ends right after an element', () => {
    const cut = good.slice(0, good.indexOf('},{') + 1); // ...{"title":"t"}  (array and object left open)
    assert.equal(parseJsonObject(cut).findings.length, 1);
  });

  it('fixes a closer of the wrong kind and a trailing comma', () => {
    assert.equal(parseJsonObject('{"findings":[{"a":1},{"a":2}}').findings.length, 2);
    assert.equal(parseJsonObject('{"findings":[{"a":1},{"a":2},').findings.length, 2);
    assert.equal(repairJson('{"findings":[{"a":1},'), '{"findings":[{"a":1}]}');
  });

  it('does not count brackets inside strings', () => {
    const parsed = parseJsonObject('{"findings":[{"body":"use } and ] and \\" carefully"},{"body":"half');
    assert.deepEqual(parsed.findings, [{ body: 'use } and ] and " carefully' }]);
  });

  it('keeps a finished array when the answer is cut off before any closing brace', () => {
    assert.deepEqual(parseJsonObject('{"tags":["a","b"],"summ'), { tags: ['a', 'b'] });
  });

  it('gives up when nothing complete is left', () => {
    assert.equal(repairJson('{"summary":"half'), null);
    assert.throws(() => parseJsonObject('{"summary":"half'), /Local model did not return a JSON object/);
    assert.throws(() => parseJsonObject('no object here'), /Local model did not return a JSON object/);
  });

  it('names finish reason and the tail of the answer when parsing fails', async () => {
    const body = { choices: [{ finish_reason: 'length', message: { content: '{"summary":"half' } }] };
    const fetchImpl = async () => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    await assert.rejects(
      callLocalChat({ prompt: 'x', jsonSchema: { type: 'object' }, config: { ai: { localChat: { primary: { baseUrl: 'http://a.test/v1', model: 'm' } } } }, fetchImpl }),
      /finish: length, 16 chars, ends "\{"summary":"half"/,
    );
  });
});

describe('round-robin across equivalent local servers', () => {
  const cfg = {
    ai: {
      localChat: {
        primary: { baseUrl: 'http://a/v1', model: 'm' },
        peers: [{ baseUrl: 'http://b/v1', model: 'm' }],
      },
    },
  };
  const hosts = (n) => orderedTargets(cfg, n).map((t) => t.baseUrl.slice(7, 8));

  it('starts each call on the next server of the pool', () => {
    assert.deepEqual(hosts(0), ['a', 'b']);
    assert.deepEqual(hosts(1), ['b', 'a']);
    assert.deepEqual(hosts(2), ['a', 'b']);
  });

  it('uses just the primary when there are no peers', () => {
    const plain = { ai: { localChat: { primary: cfg.ai.localChat.primary } } };
    assert.deepEqual(orderedTargets(plain, 5).map((t) => t.baseUrl), ['http://a/v1']);
  });

  for (const check of [false, true]) {
    it(`alternates the first server ${check ? 'when hasTargetFor runs before each call' : 'over consecutive calls'}`, async () => {
      const first = [];
      const fetchImpl = async (url) => {
        first.push(url.slice(7, 8));
        return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), { status: 200 });
      };
      for (let i = 0; i < 4; i += 1) {
        if (check) assert.equal(hasTargetFor(cfg, 'memory'), true);
        await callLocalChat({ prompt: 'hi', purpose: 'memory', config: cfg, fetchImpl });
      }
      assert.equal(first.length, 4);
      assert.notEqual(first[0], first[1]);
      assert.deepEqual(first.slice(2), first.slice(0, 2));
    });
  }

  it('spreads real calls across the servers and fails over when one is down', async () => {
    const seen = [];
    const fetchImpl = async (url) => {
      seen.push(url);
      if (url.startsWith('http://b/')) throw new Error('down');
      return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), { status: 200 });
    };
    for (let i = 0; i < 4; i += 1) {
      const r = await callLocalChat({ prompt: 'hi', config: cfg, fetchImpl });
      assert.equal(r.provider.baseUrl, 'http://a/v1'); // b is down, a answers every time
    }
    assert.ok(seen.some((u) => u.startsWith('http://b/')), 'the peer was tried');
  });
});

describe('kill switches for the local models', () => {
  const makeConfig = () => ({
    ai: {
      localChat: {
        primary: { baseUrl: 'http://a/v1', model: 'm' },
        peers: [{ baseUrl: 'http://b/v1', model: 'm' }],
      },
    },
  });
  const ok = () => new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), { status: 200 });

  it('lists the models with ids and whether each one is on', () => {
    const cfg = makeConfig();
    assert.deepEqual(localTargets(cfg).map((t) => [t.id, t.role, t.enabled]), [['primary', 'primary', true], ['peer-1', 'peer', true]]);
    setTargetEnabled(cfg, 'peer-1', false);
    assert.deepEqual(localTargets(cfg).map((t) => t.enabled), [true, false]);
    assert.equal(allTargetsOff(cfg), false);
  });

  it('never calls a model that is switched off, and the others keep working', async () => {
    const cfg = makeConfig();
    setTargetEnabled(cfg, 'primary', false);
    const seen = [];
    for (let i = 0; i < 4; i += 1) {
      const r = await callLocalChat({ prompt: 'hi', config: cfg, fetchImpl: async (url) => (seen.push(url), ok()) });
      assert.equal(r.provider.baseUrl, 'http://b/v1');
    }
    assert.ok(seen.every((u) => u.startsWith('http://b/')));
    setTargetEnabled(cfg, 'primary', true);
    const used = new Set();
    for (let i = 0; i < 4; i += 1) used.add((await callLocalChat({ prompt: 'hi', config: cfg, fetchImpl: async () => ok() })).provider.baseUrl);
    assert.equal(used.size, 2, 'both models take calls again');
  });

  it('refuses with LocalAiOffError when every model is off, without touching the network', async () => {
    const cfg = makeConfig();
    setTargetEnabled(cfg, 'all', false);
    assert.equal(allTargetsOff(cfg), true);
    let called = false;
    await assert.rejects(
      callLocalChat({ prompt: 'hi', config: cfg, fetchImpl: async () => ((called = true), ok()) }),
      (err) => err instanceof LocalAiOffError && err.status === 503,
    );
    assert.equal(called, false);
    setTargetEnabled(cfg, 'all', true);
    assert.equal((await callLocalChat({ prompt: 'hi', config: cfg, fetchImpl: async () => ok() })).result, 'ok');
  });

  it('aborts the request a model is answering when it is switched off', async () => {
    const cfg = makeConfig();
    cfg.ai.localChat.peers = [];
    let started;
    const begun = new Promise((r) => (started = r));
    const fetchImpl = (url, init) =>
      new Promise((resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(init.signal.reason));
        started();
      });
    const call = callLocalChat({ prompt: 'hi', config: cfg, fetchImpl });
    await begun;
    setTargetEnabled(cfg, 'all', false);
    await assert.rejects(call, (err) => err instanceof LocalAiOffError);
  });

  it('rejects a model id that does not exist', () => {
    assert.throws(() => setTargetEnabled(makeConfig(), 'peer-9', false), /Unknown local model/);
  });
});

describe('AI gateway', () => {
  const env = { DATA_DIR: mkdtempSync(join(tmpdir(), 'trail-gateway-')), LOCAL_LLM_PRIMARY_URL: 'http://a/v1', LOCAL_LLM_PRIMARY_MODEL: 'm', LOCAL_LLM_PEER_URLS: 'http://b/v1' };
  const ok = () => new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), { status: 200 });

  it('is the only server built in: no env means an empty pool, a key alone means just the gateway', () => {
    const dir = mkdtempSync(join(tmpdir(), 'trail-gateway-'));
    assert.deepEqual(localTargets(loadConfig({ DATA_DIR: dir })), []);
    assert.deepEqual(localTargets(loadConfig({ DATA_DIR: dir, LOCAL_LLM_GATEWAY_API_KEY: 'k' })).map((t) => t.id), ['gateway']);
  });

  it('stays out of the pool without a key', () => {
    assert.deepEqual(localTargets(loadConfig(env)).map((t) => t.id), ['primary', 'peer-1']);
  });

  it('gets its key, which no other server or status answer sees', async () => {
    const cfg = loadConfig({ ...env, LOCAL_LLM_GATEWAY_API_KEY: ' secret-key ' });
    const targets = localTargets(cfg);
    assert.equal(targets[2].id, 'gateway');
    assert.equal(targets[2].baseUrl, 'https://ai.aldervall.se/v1');
    assert.equal(targets[2].model, 'qwen4-35b-a3b-balanced');
    assert.ok(!JSON.stringify(targets).includes('secret-key'));
    const seen = new Map();
    for (let i = 0; i < 3; i += 1) {
      await callLocalChat({ prompt: 'hi', config: cfg, fetchImpl: async (url, init) => (seen.set(url, init.headers.Authorization), ok()) });
    }
    assert.deepEqual(Object.fromEntries(seen), {
      'http://a/v1/chat/completions': undefined,
      'http://b/v1/chat/completions': undefined,
      'https://ai.aldervall.se/v1/chat/completions': 'Bearer secret-key',
    });
  });

  it('can be switched off, and fails over when it refuses the key', async () => {
    const cfg = loadConfig({ ...env, LOCAL_LLM_GATEWAY_API_KEY: 'k' });
    const fetchImpl = async (url) => url.startsWith('https://ai.') ? new Response('{"error":{"message":"Invalid API key provided."}}', { status: 401 }) : ok();
    for (let i = 0; i < 3; i += 1) assert.equal((await callLocalChat({ prompt: 'hi', config: cfg, fetchImpl })).result, 'ok');
    setTargetEnabled(cfg, 'gateway', false);
    assert.equal(localTargets(cfg)[2].enabled, false);
  });

  it('works as a slide studio provider with its key', async () => {
    const preset = PROVIDER_PRESETS['aldervall-gateway'];
    let call;
    const text = await callAiModel(
      { provider_type: 'aldervall-gateway', base_url: preset.defaultBaseUrl, model: preset.defaultModel }, 'k',
      { systemPrompt: 's', userPrompt: 'u' }, async (url, init) => ((call = { url, auth: init.headers.Authorization }), ok()),
    );
    assert.equal(text, 'ok');
    assert.deepEqual(call, { url: 'https://ai.aldervall.se/v1/chat/completions', auth: 'Bearer k' });
  });
});

describe('a model server that does not answer', () => {
  const ok = () => new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), { headers: { 'content-type': 'application/json' } });
  const setup = (fail) => {
    const cfg = { ai: { localChat: { primary: { baseUrl: 'http://dead', model: 'm' }, peers: [{ baseUrl: 'http://b', model: 'm' }], timeoutMs: 40 } } };
    const hits = { dead: 0, b: 0 };
    const state = { fail };
    const fetchImpl = async (url, init) => {
      const name = new URL(url).hostname;
      hits[name] += 1;
      return state.fail[name] ? state.fail[name](init) : ok();
    };
    return { cfg, hits, state, call: () => callLocalChat({ prompt: 'x', config: cfg, fetchImpl }) };
  };
  const hang = (init) => new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(Object.assign(new Error('x'), { name: 'AbortError' }))));
  const refuse = async () => {
    throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
  };

  for (const [name, how] of [['times out', hang], ['refuses the connection', refuse]]) {
    it(`goes last for a while when it ${name}, but stays in the pool`, async () => {
      const { cfg, hits, state, call } = setup({ dead: how });
      for (let i = 0; i < 8; i += 1) assert.equal((await call()).result, 'ok');
      assert.equal(hits.dead, 1, 'tried once, then only when the others fail');
      assert.equal(localTargets(cfg).filter((t) => t.enabled).length, 2);
      state.fail = { b: refuse };
      assert.equal((await call()).provider.baseUrl, 'http://dead', 'it is still there to fall back on');
    });
  }

  it('takes its turn again after five minutes', async (t) => {
    const { hits, state, call } = setup({ dead: refuse });
    for (let i = 0; i < 2; i += 1) await call();
    state.fail = {};
    const later = Date.now() + 5 * 60_000 + 1;
    t.mock.method(Date, 'now', () => later);
    const before = hits.dead;
    for (let i = 0; i < 4; i += 1) await call();
    assert.equal(hits.dead - before, 2);
  });

  it('keeps its turn after an answer that is only wrong', async () => {
    const { hits, call } = setup({ dead: async () => new Response('{"error":{"message":"bad"}}', { status: 400 }) });
    for (let i = 0; i < 4; i += 1) await call();
    assert.equal(hits.dead, 2);
  });
});

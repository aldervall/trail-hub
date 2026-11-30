import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { LocalAiOffError, allTargetsOff, callLocalChat, localTargets, orderedTargets, parseJsonObject, repairJson, setTargetEnabled } from '../src/local-llm.js';

describe('tolerant JSON from the small local model', () => {
  const good = '{"summary":"s","findings":[{"path":"a.js","line":1,"title":"t"},{"path":"b.js","line":2,"title":"u"}]}';

  it('leaves valid JSON and fenced JSON alone', () => {
    assert.deepEqual(parseJsonObject(good).findings.length, 2);
    assert.deepEqual(parseJsonObject('```json\n' + good + '\n```').summary, 's');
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
  });

  it('does not count brackets inside strings', () => {
    const parsed = parseJsonObject('{"findings":[{"body":"use } and ] and \\" carefully"},{"body":"half');
    assert.deepEqual(parsed.findings, [{ body: 'use } and ] and " carefully' }]);
  });

  it('gives up when nothing complete is left', () => {
    assert.equal(repairJson('{"summary":"half'), null);
    assert.throws(() => parseJsonObject('{"summary":"half'));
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

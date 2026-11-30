import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { callLocalChat, orderedTargets, parseJsonObject, repairJson } from '../src/local-llm.js';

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
        fallback: { baseUrl: 'http://f/v1', model: 'f' },
      },
    },
  };
  const hosts = (n) => orderedTargets(cfg, n).map((t) => t.baseUrl.slice(7, 8));

  it('starts each call on the next server and keeps the fallback last', () => {
    assert.deepEqual(hosts(0), ['a', 'b', 'f']);
    assert.deepEqual(hosts(1), ['b', 'a', 'f']);
    assert.deepEqual(hosts(2), ['a', 'b', 'f']);
  });

  it('behaves like the old primary-then-fallback chain without peers', () => {
    const plain = { ai: { localChat: { primary: cfg.ai.localChat.primary, fallback: cfg.ai.localChat.fallback } } };
    assert.deepEqual(orderedTargets(plain, 5).map((t) => t.baseUrl), ['http://a/v1', 'http://f/v1']);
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

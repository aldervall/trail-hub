import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { callLocalChat, parseJsonObject, repairJson } from '../src/local-llm.js';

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

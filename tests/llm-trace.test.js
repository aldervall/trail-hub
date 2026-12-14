import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { onLlmEvent, runWithLlmContext, traceCall } from '../src/llm-trace.js';
import { callLocalChat } from '../src/local-llm.js';
import { createLiveHub } from '../src/live.js';
import { openDatabase } from '../src/db.js';
import { createUserWithStarterWorkspace } from '../src/auth.js';

const collect = () => {
  const events = [];
  const off = onLlmEvent((e) => events.push(e));
  return { events, off };
};

const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });

describe('model-call tracing', () => {
  it('reports start and end with the project and task from the context', () => {
    const { events, off } = collect();
    runWithLlmContext({ workspaceId: 'w1', workspaceSlug: 'widget', task: 'review PR #7' }, () => {
      const t = traceCall({ model: 'gemma4:e2b-16k', endpoint: 'http://10.10.0.7:11434/v1/chat/completions', effort: 'low', prompt: 'Review\n this   diff' });
      t.end({ outputTokens: 120, promptTokens: 50, finish: 'stop', response: 'looks fine' });
      t.end({ ok: false }); // a second end is ignored
    });
    off();
    assert.deepEqual(events.map((e) => e.type), ['llm_start', 'llm_end']);
    const [start, end] = events;
    assert.equal(start.workspace_slug, 'widget');
    assert.equal(start.task, 'review PR #7');
    assert.equal(start.host, '10.10.0.7:11434');
    assert.equal(start.prompt_excerpt, 'Review this diff');
    assert.equal(end.ok, true);
    assert.equal(end.response_excerpt, 'looks fine');
    assert.equal(end.output_tokens, 120);
    assert.equal(end.id, start.id);
  });

  it('passes on what a thinking model reasoned, clipped and with secrets hidden', async () => {
    const { events, off } = collect();
    const config = { ai: { localChat: { primary: { baseUrl: 'http://a.test/v1', model: 'qwen4' }, peers: [] } } };
    const reasoning = `The user wants a review. ${'Check the diff line by line. '.repeat(40)}`;
    const fetchImpl = async () => json({ choices: [{ message: { content: 'ok', reasoning_content: reasoning }, finish_reason: 'stop' }] });
    await runWithLlmContext({ workspaceId: 'w1', workspaceSlug: 'widget' }, () => callLocalChat({ prompt: 'hi', config, fetchImpl }));
    const secret = traceCall({});
    secret.end({ thinking: 'use token ghp_' + 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8' });
    off();
    const end = events.find((e) => e.type === 'llm_end' && e.workspace_slug === 'widget');
    assert.match(end.thinking_excerpt, /^The user wants a review\. Check the diff/);
    assert.ok(end.thinking_excerpt.length <= 421, 'clipped');
    assert.match(events.at(-1).thinking_excerpt, /^\[hidden/);
    const quiet = collect();
    await callLocalChat({ prompt: 'hi', config, fetchImpl: async () => json({ choices: [{ message: { content: 'ok' } }] }) });
    quiet.off();
    assert.equal(quiet.events.at(-1).thinking_excerpt, '', 'no reasoning, no block');
  });

  it('carries the repo and file a call is about', () => {
    const { events, off } = collect();
    runWithLlmContext({ workspaceId: 'w1', repo: 'acme/widget', path: 'src/db.js', task: 'audit src/db.js' }, () => traceCall({ model: 'm' }).end());
    off();
    assert.deepEqual(events.map((e) => [e.repo, e.path]), [['acme/widget', 'src/db.js'], ['acme/widget', 'src/db.js']]);
  });

  it('clips long text and hides anything that looks like a secret', () => {
    const { events, off } = collect();
    const t = traceCall({ prompt: 'x'.repeat(1000) });
    t.end({ response: 'token = ghp_' + 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8' });
    off();
    assert.ok(events[0].prompt_excerpt.length <= 241);
    assert.match(events[1].response_excerpt, /^\[hidden/);
  });

  it('traces each endpoint attempt, so a failure before the next server shows as two calls', async () => {
    const { events, off } = collect();
    const config = { ai: { localChat: { primary: { baseUrl: 'http://a.test/v1', model: 'm1' }, peers: [{ baseUrl: 'http://b.test/v1', model: 'm2' }] } } };
    // Round-robin picks which server goes first, so fail whichever one that is.
    let calls = 0;
    const fetchImpl = async () => {
      calls += 1;
      return calls === 1
        ? json({ error: { message: 'busy' } }, 503)
        : json({ choices: [{ finish_reason: 'stop', message: { content: 'ok' } }], usage: { prompt_tokens: 3, completion_tokens: 1 } });
    };
    await runWithLlmContext({ workspaceId: 'w1', task: 'curating memories' }, () => callLocalChat({ prompt: 'hi', config, fetchImpl }));
    off();
    const ends = events.filter((e) => e.type === 'llm_end');
    assert.deepEqual(ends.map((e) => [e.ok, e.fallback]), [[false, false], [true, true]]);
    assert.notEqual(ends[0].model, ends[1].model);
    assert.match(ends[0].error, /busy/);
    assert.equal(ends[1].task, 'curating memories');
  });
});

describe('live hub: model calls', () => {
  const db = openDatabase(':memory:');
  const { workspace } = createUserWithStarterWorkspace(db, { username: 'a', password: 'passw0rd-long-enough', displayName: 'A' });
  const hub = createLiveHub(db);

  const connect = (workspaceIds, verbose) => {
    const writes = [];
    const res = new EventEmitter();
    res.writeHead = () => {};
    res.flushHeaders = () => {};
    res.write = (chunk) => writes.push(String(chunk));
    res.end = () => {};
    const req = new EventEmitter();
    hub.subscribe(req, res, { userId: 'u', workspaceIds, verbose });
    const frames = () =>
      writes.join('').split('\n\n').filter((f) => f.includes('event:')).map((f) => ({
        event: /event: (\S+)/.exec(f)[1],
        data: JSON.parse(/data: (.*)/.exec(f)[1]),
      }));
    return { frames, close: () => res.emit('close') };
  };

  it('streams calls to the project, shows excerpts only in verbose mode, and stores nothing', async () => {
    const plain = connect([workspace.id], false);
    const verbose = connect([workspace.id], true);
    const other = connect(['someone-elses'], true);
    const before = db.prepare('SELECT COUNT(*) AS c FROM memory_events').get().c;

    await runWithLlmContext({ workspaceId: workspace.id, workspaceSlug: workspace.slug, task: 'audit src/a.js' }, async () => {
      const t = traceCall({ model: 'm', endpoint: 'http://x.test/v1', prompt: 'SELECT secret code here' });
      const late = connect([workspace.id], false); // joins mid-call: hello lists the running call
      assert.equal(late.frames().find((f) => f.event === 'hello').data.llm_active.length, 1);
      late.close();
      t.end({ response: 'the model says hi' });
    });

    const names = (c) => c.frames().filter((f) => f.event.startsWith('llm_')).map((f) => f.event);
    assert.deepEqual(names(plain), ['llm_start', 'llm_end']);
    assert.deepEqual(names(other), [], 'another project never sees it');

    const plainEnd = plain.frames().find((f) => f.event === 'llm_end').data;
    assert.equal(plainEnd.task, 'audit src/a.js');
    assert.ok(!('prompt_excerpt' in plainEnd) && !('response_excerpt' in plainEnd), 'no text without verbose');
    assert.ok(!JSON.stringify(plain.frames()).includes('SELECT secret'));

    assert.equal(verbose.frames().find((f) => f.event === 'llm_start').data.prompt_excerpt, 'SELECT secret code here');
    assert.equal(verbose.frames().find((f) => f.event === 'llm_end').data.response_excerpt, 'the model says hi');

    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM memory_events').get().c, before, 'not persisted');
    assert.equal(connect([workspace.id], true).frames().find((f) => f.event === 'hello').data.llm_active.length, 0, 'finished calls are not listed');
    [plain, verbose, other].forEach((c) => c.close());
  });
});

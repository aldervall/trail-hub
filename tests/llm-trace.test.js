import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { LIVE_TAIL, excerpt, onLlmEvent, runWithLlmContext, tail, traceCall } from '../src/llm-trace.js';
import { callLocalChat, readChatReply } from '../src/local-llm.js';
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

  it('keeps the live tail hidden after the start of a secret has scrolled out of the window', () => {
    const body = 'MIIEvQIBADANBgkqhkiG9w0B '.repeat(40);
    const text = `Here it is: -----BEGIN ${'PRIVATE'} KEY----- ${body}`;
    assert.ok(body.length > LIVE_TAIL);
    assert.deepEqual(tail(text, LIVE_TAIL), { text: '', length: text.length, hidden: true });
    assert.deepEqual(tail('all fine here', 4), { text: 'here', length: 13, hidden: false });
  });

  it('hides an excerpt whose clip edge cuts a token short', () => {
    const text = 'use this token now: ghp_' + 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8';
    assert.match(excerpt(text, 30), /^\[hidden/);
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

/** A streamed (SSE) chat reply, sent in small chunks with pauses, like a real server. */
const sse = (deltas, { usage = null, pauseMs = 0, extra = [] } = {}) => {
  const lines = [
    ': keep-alive',
    ...deltas.map((d) => `data: ${JSON.stringify({ choices: [{ delta: d.delta || {}, finish_reason: d.finish || null }] })}`),
    ...extra,
    ...(usage ? [`data: ${JSON.stringify({ choices: [], usage })}`] : []),
    'data: [DONE]',
  ];
  const enc = new TextEncoder();
  const body = new ReadableStream({
    async start(controller) {
      for (const line of lines) {
        const text = `${line}\n\n`;
        // Split mid-line so the reader must join chunks.
        controller.enqueue(enc.encode(text.slice(0, 7)));
        controller.enqueue(enc.encode(text.slice(7)));
        if (pauseMs) await new Promise((r) => setTimeout(r, pauseMs));
      }
      controller.close();
    },
  });
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
};

describe('streamed replies', () => {
  it('joins thinking, answer, tool-call pieces and usage into one reply', async () => {
    const seen = [];
    const data = await readChatReply(
      sse(
        [
          { delta: { reasoning_content: 'The user ' } },
          { delta: { reasoning_content: 'wants a search.' } },
          { delta: { tool_calls: [{ index: 0, id: 'c1', type: 'function', function: { name: 'search_memories', arguments: '{"que' } }] } },
          { delta: { tool_calls: [{ index: 0, function: { arguments: 'ry":"deploy"}' } }] } },
          { delta: { content: 'Searching' } },
          { delta: { content: ' now.' }, finish: 'tool_calls' },
        ],
        { usage: { prompt_tokens: 30, completion_tokens: 12 } },
      ),
      (soFar) => seen.push(soFar),
    );
    const message = data.choices[0].message;
    assert.equal(message.reasoning_content, 'The user wants a search.');
    assert.equal(message.content, 'Searching now.');
    assert.deepEqual(message.tool_calls, [{ id: 'c1', type: 'function', function: { name: 'search_memories', arguments: '{"query":"deploy"}' } }]);
    assert.equal(data.choices[0].finish_reason, 'tool_calls');
    assert.deepEqual(data.usage, { prompt_tokens: 30, completion_tokens: 12 });
    assert.deepEqual(seen.at(-1), { thinking: 'The user wants a search.', text: 'Searching now.' });
  });

  it('reads a plain JSON reply from a server that does not stream, and reports a mid-stream error', async () => {
    const plain = await readChatReply(json({ choices: [{ message: { content: 'ok' } }] }));
    assert.equal(plain.choices[0].message.content, 'ok');
    const broken = await readChatReply(sse([{ delta: { content: 'par' } }], { extra: ['data: {"error":{"message":"the engine ended"}}'] }));
    assert.deepEqual(broken, { error: { message: 'the engine ended' } });
  });

  it('asks to stream, sends live progress a few times a second, and fails over on a mid-stream error', async () => {
    const { events, off } = collect();
    const bodies = [];
    const config = { ai: { localChat: { primary: { baseUrl: 'http://a.test/v1', model: 'qwen4' }, peers: [] } } };
    const words = Array.from({ length: 12 }, (_, i) => ({ delta: { reasoning_content: `step ${i}. ` } }));
    const fetchImpl = async (url, init) => {
      bodies.push(JSON.parse(init.body));
      return sse([...words, { delta: { content: '{"ok":true}' }, finish: 'stop' }], { pauseMs: 60 });
    };
    const out = await runWithLlmContext({ workspaceId: 'w1', workspaceSlug: 'widget', task: 'curating memories' }, () =>
      callLocalChat({ prompt: 'hi', jsonSchema: { type: 'object' }, config, fetchImpl }),
    );
    off();
    assert.equal(bodies[0].stream, true);
    assert.deepEqual(bodies[0].stream_options, { include_usage: true });
    assert.deepEqual(out.structured_output, { ok: true });
    const deltas = events.filter((e) => e.type === 'llm_delta');
    assert.ok(deltas.length >= 2 && deltas.length <= 6, `throttled, got ${deltas.length}`);
    assert.equal(deltas[0].workspace_slug, 'widget');
    assert.equal(deltas[0].phase, 'thinking');
    assert.match(deltas.at(-1).thinking_tail, /step \d+\. $/);
    // The TV appends only what is new: the length grows and the tail is its end.
    const lens = deltas.map((d) => d.thinking_len);
    assert.ok(lens.every((n, i) => i === 0 || n > lens[i - 1]), 'length only grows');
    const all = words.map((w) => w.delta.reasoning_content).join('');
    for (const d of deltas) assert.ok(all.slice(0, d.thinking_len).endsWith(d.thinking_tail), 'tail is the end of the text so far');
    assert.match(events.find((e) => e.type === 'llm_end').thinking_excerpt, /^step 0\. step 1\./);

    const failed = collect();
    await assert.rejects(
      callLocalChat({ prompt: 'hi', config, fetchImpl: async () => sse([{ delta: { content: 'x' } }], { extra: ['data: {"error":{"message":"GPU fatal"}}'] }) }),
      /GPU fatal/,
    );
    failed.off();
    assert.equal(failed.events.find((e) => e.type === 'llm_end').ok, false);

    const noStream = [];
    await callLocalChat({
      prompt: 'hi',
      config: { ai: { localChat: { ...config.ai.localChat, stream: false } } },
      fetchImpl: async (u, init) => (noStream.push(JSON.parse(init.body)), json({ choices: [{ message: { content: 'ok' } }] })),
    });
    assert.equal(noStream[0].stream, undefined, 'LOCAL_LLM_STREAM=0 turns it off');
  });

  it('keeps waiting past timeoutMs while thinking tokens keep streaming', async () => {
    const config = { ai: { localChat: { primary: { baseUrl: 'http://a.test/v1', model: 'qwen4' }, peers: [] } } };
    const words = Array.from({ length: 6 }, (_, i) => ({ delta: { reasoning_content: `thought ${i} ` } }));
    const fetchImpl = async () =>
      sse([...words, { delta: { content: 'done' }, finish: 'stop' }], { pauseMs: 50 }); // 7 * 50ms = 350ms > 130ms
    const out = await callLocalChat({ prompt: 'hi', timeoutMs: 130, maxTimeoutMs: 1000, config, fetchImpl });
    assert.equal(out.result, 'done');
  });

  it('aborts with idle timeout when a stream stalls (keep-alive only) and preserves partial thinking', async () => {
    const { events, off } = collect();
    const config = { ai: { localChat: { primary: { baseUrl: 'http://a.test/v1', model: 'qwen4' }, peers: [] } } };
    const enc = new TextEncoder();
    const fetchImpl = async () => {
      let timer;
      const body = new ReadableStream({
        start(controller) {
          controller.enqueue(enc.encode(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: 'half thought' } }] })}\n\n`));
          timer = setInterval(() => {
            try {
              controller.enqueue(enc.encode(': keep-alive\n\n'));
            } catch {
              clearInterval(timer);
            }
          }, 30);
        },
        cancel() {
          clearInterval(timer);
        },
      });
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    };
    await assert.rejects(
      callLocalChat({ prompt: 'hi', timeoutMs: 120, maxTimeoutMs: 1000, config, fetchImpl }),
      /timeout after 120ms/,
    );
    off();
    const end = events.find((e) => e.type === 'llm_end');
    assert.equal(end.ok, false);
    assert.equal(end.thinking_excerpt, 'half thought');
  });

  it('aborts at maxTimeoutMs even when deltas keep arriving', async () => {
    const config = { ai: { localChat: { primary: { baseUrl: 'http://a.test/v1', model: 'qwen4' }, peers: [] } } };
    const enc = new TextEncoder();
    const fetchImpl = async () => {
      let timer;
      const body = new ReadableStream({
        start(controller) {
          timer = setInterval(() => {
            try {
              controller.enqueue(enc.encode(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: 'loop ' } }] })}\n\n`));
            } catch {
              clearInterval(timer);
            }
          }, 35);
        },
        cancel() {
          clearInterval(timer);
        },
      });
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    };
    await assert.rejects(
      callLocalChat({ prompt: 'hi', timeoutMs: 120, maxTimeoutMs: 220, config, fetchImpl }),
      /max timeout after 220ms/,
    );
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

  it('streams live thinking to the project; the answer text only in verbose mode', async () => {
    const plain = connect([workspace.id], false);
    const verbose = connect([workspace.id], true);
    await runWithLlmContext({ workspaceId: workspace.id, workspaceSlug: workspace.slug, task: 'review PR #7' }, async () => {
      const t = traceCall({ model: 'qwen4' });
      t.progress({ thinking: 'The diff adds eval', text: '' });
      t.progress({ thinking: 'too soon, throttled', text: '' });
      await new Promise((r) => setTimeout(r, 300));
      t.progress({ thinking: 'The diff adds eval on input.', text: '{"summary":' });
      const late = connect([workspace.id], false); // joins mid-call: sees the thinking so far
      const running = late.frames().find((f) => f.event === 'hello').data.llm_active[0];
      assert.equal(running.thinking_tail, 'The diff adds eval on input.');
      assert.ok(!('response_tail' in running));
      late.close();
      t.end({ response: 'done' });
    });
    const deltas = (c) => c.frames().filter((f) => f.event === 'llm_delta').map((f) => f.data);
    assert.deepEqual(deltas(plain).map((d) => d.thinking_tail), ['The diff adds eval', 'The diff adds eval on input.']);
    assert.ok(deltas(plain).every((d) => !('response_tail' in d)), 'no answer text without verbose');
    assert.equal(deltas(verbose).at(-1).response_tail, '{"summary":');
    assert.equal(deltas(verbose).at(-1).phase, 'writing');
    [plain, verbose].forEach((c) => c.close());
  });
});

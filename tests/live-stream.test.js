import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../src/db.js';
import { createLiveHub } from '../src/live.js';
import { createApp } from '../src/server.js';

const BEAT = 15_000;

class FakeRes extends EventEmitter {
  constructor() {
    super();
    this.text = '';
    this.writableLength = 0;
    this.ended = false;
  }
  writeHead() {}
  write(chunk) {
    this.text += chunk;
    return true;
  }
  end() {
    this.ended = true;
    this.emit('close');
  }
  destroy() {
    this.destroyed = true;
    this.emit('close');
  }
  events(name) {
    return this.text
      .split('\n\n')
      .filter((f) => f.includes(`event: ${name}\n`))
      .map((f) => ({ sseId: /^id: (.*)$/m.exec(f)?.[1], ...JSON.parse(/^data: (.*)$/m.exec(f)[1]) }));
  }
}

describe('live stream', () => {
  let db;
  let hub;
  beforeEach(() => {
    mock.timers.enable({ apis: ['setInterval', 'Date'], now: Date.parse('2026-12-28T10:00:00Z') });
    db = openDatabase(':memory:');
    const now = new Date().toISOString();
    db.prepare("INSERT INTO teams (id, slug, name, created_at) VALUES ('t', 't', 'T', ?)").run(now);
    db.prepare("INSERT INTO workspaces (id, team_id, slug, name, created_at, updated_at) VALUES ('w', 't', 'one', 'One', ?, ?)").run(now, now);
    hub = createLiveHub(db);
  });
  afterEach(() => {
    hub.close();
    mock.timers.reset();
  });
  const record = (tool, summary) => {
    mock.timers.setTime(Date.now() + 5);
    return hub.recordEvent({ workspaceId: 'w', tool, summary });
  };
  const open = (options = {}) => {
    const res = new FakeRes();
    hub.subscribe(new EventEmitter(), res, { userId: 'u', workspaceIds: ['w'], ...options });
    return res;
  };

  it('says hello with the beat, then sends one every 15 seconds', () => {
    const res = open();
    assert.equal(res.events('hello')[0].heartbeat_ms, BEAT);
    mock.timers.tick(BEAT * 2);
    const beats = res.events('heartbeat');
    assert.equal(beats.length, 2);
    assert.equal(beats[1].at, new Date().toISOString());
  });

  it('replays the newest 50 missed events, oldest first and marked', () => {
    const anchor = record('get_context', 'e0');
    for (let i = 1; i <= 120; i += 1) record('get_context', `e${i}`);
    const replayed = open({ lastEventId: anchor.id }).events('memory_event');
    assert.deepEqual(replayed.map((e) => e.summary), Array.from({ length: 50 }, (_, i) => `e${71 + i}`));
    assert.ok(replayed.every((e) => e.replay === true));
  });

  it('still replays when the last event the page saw is gone, and loses none from the same millisecond', () => {
    const live = open();
    record('ai_tool', 'step');
    const [{ sseId }] = live.events('memory_event');
    assert.ok(!('replay' in live.events('memory_event')[0]));
    hub.recordEvent({ workspaceId: 'w', tool: 'get_context', summary: 'same moment' });
    for (let i = 0; i < 60; i += 1) record('ai_tool', `later ${i}`);
    record('get_context', 'useful');
    assert.equal(db.prepare("SELECT 1 FROM memory_events WHERE summary = 'step'").get(), undefined);
    const replayed = open({ lastEventId: sseId }).events('memory_event');
    assert.equal(replayed.length, 50);
    assert.equal(replayed.at(-1).summary, 'useful');

    const first = record('get_context', 'first');
    hub.recordEvent({ workspaceId: 'w', tool: 'get_context', summary: 'second, same moment' });
    assert.deepEqual(open({ lastEventId: first.id }).events('memory_event').map((e) => e.summary), ['second, same moment']);
  });

  it('keeps tool steps from pushing out useful events', () => {
    record('save_learning', 'KEEP');
    for (let i = 0; i < 300; i += 1) record('ai_tool', `step ${i}`);
    const count = (where) => db.prepare(`SELECT COUNT(*) AS c FROM memory_events WHERE ${where}`).get().c;
    assert.equal(count("tool = 'ai_tool'"), 50);
    assert.equal(count("tool = 'save_learning'"), 1);
    const [{ history }] = open().events('hello');
    assert.equal(history.filter((e) => e.tool === 'ai_tool').length, 8);
    assert.equal(history.at(-1).summary, 'KEEP');
    for (let i = 0; i < 40; i += 1) record('get_context', `c${i}`);
    const [hello] = open().events('hello');
    assert.equal(hello.history.length, 30);
    assert.equal(hello.history[0].summary, 'c39');
  });

  it('drops a viewer that does not read, and only that one', () => {
    const slow = open();
    const fine = open();
    slow.writableLength = 1024 * 1024 + 1;
    record('get_context', 'x');
    assert.equal(slow.destroyed, true);
    assert.equal(hub.subscriberCount, 1);
    assert.equal(fine.events('memory_event').length, 1);
  });

  it('ends the stream when the viewer is no longer allowed, and not when the check itself breaks', () => {
    let answer = () => true;
    const res = open({ stillAllowed: () => answer() });
    mock.timers.tick(BEAT);
    assert.equal(res.ended, false);
    answer = () => {
      throw new Error('database is locked');
    };
    mock.timers.tick(BEAT);
    assert.equal(res.ended, false);
    answer = () => false;
    mock.timers.tick(BEAT);
    assert.equal(res.ended, true);
    assert.equal(hub.subscriberCount, 0);
  });
});

describe('live stream sign-in', () => {
  it('stays open for valid sessions and device tokens, and ends on expiry or a changed project list', async () => {
    mock.timers.enable({ apis: ['setInterval'] });
    const dir = mkdtempSync(join(tmpdir(), 'trail-live-stream-'));
    const app = createApp({ port: 0, host: '127.0.0.1', dataDir: dir, dbPath: join(dir, 't.db'), uploadsDir: join(dir, 'u'), adminUsername: '', adminPassword: '', cookieSecure: false, ai: { embeddings: { enabled: false }, curation: { enabled: false } } });
    try {
      await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
      const base = `http://127.0.0.1:${app.server.address().port}`;
      const post = (path, body, headers = {}) => fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
      const setup = await post('/api/v1/auth/setup', { username: 'admin', password: 'supersecretpassword', workspace_name: 'One' });
      const cookie = setup.headers.get('set-cookie').split(';')[0];
      const { token } = await (await post('/api/v1/tokens', { name: 'TV', workspace: 'one' }, { cookie })).json();
      const stream = async (headers, workspace = 'all') => {
        const res = await fetch(`${base}/api/v1/live/stream?workspace=${workspace}`, { headers });
        const state = { ended: false };
        state.done = (async () => {
          for await (const chunk of res.body) void chunk;
          state.ended = true;
        })().catch(() => {});
        return state;
      };
      const beat = async () => {
        mock.timers.tick(BEAT);
        await new Promise((r) => setTimeout(r, 60));
      };

      const session = await stream({ cookie });
      const device = await stream({ authorization: `Bearer ${token}` });
      const single = await stream({ cookie }, 'one');
      await beat();
      assert.deepEqual([session.ended, device.ended, single.ended], [false, false, false]);

      assert.equal((await post('/api/v1/workspaces', { name: 'Two' }, { cookie })).status, 201);
      await beat();
      assert.deepEqual([session.ended, device.ended, single.ended], [true, true, false], 'a new project ends the all-projects streams only');

      app.db.prepare("UPDATE sessions SET expires_at = '2000-01-01T00:00:00.000Z'").run();
      const again = await stream({ authorization: `Bearer ${token}` });
      await beat();
      assert.deepEqual([single.ended, again.ended], [true, false]);
      app.db.prepare('DELETE FROM api_tokens').run();
      await beat();
      assert.equal(again.ended, true);

      // Taken away through the hub itself: at once, without waiting for a beat.
      const signIn = async () => (await post('/api/v1/auth/login', { username: 'admin', password: 'supersecretpassword' })).headers.get('set-cookie').split(';')[0];
      const [mine, laptop] = [await signIn(), await signIn()];
      const phone = await (await post('/api/v1/tokens', { name: 'Phone', workspace: 'one' }, { cookie: mine })).json();
      const { tokens } = await (await fetch(`${base}/api/v1/tokens`, { headers: { cookie: mine } })).json();
      const kept = await stream({ cookie: mine }, 'one');
      const two = await stream({ cookie: mine }, 'two');
      const loggedOut = await stream({ cookie: laptop }, 'one');
      const removed = await stream({ authorization: `Bearer ${phone.token}` }, 'one');
      const del = (path) => fetch(base + path, { method: 'DELETE', headers: { cookie: mine } });
      const soon = () => new Promise((r) => setTimeout(r, 60));
      await post('/api/v1/auth/logout', {}, { cookie: laptop });
      await soon();
      assert.deepEqual([loggedOut.ended, removed.ended, two.ended], [true, false, false]);
      assert.equal((await del(`/api/v1/tokens/${tokens.find((t) => t.name === 'Phone').id}`)).status, 200);
      await soon();
      assert.deepEqual([removed.ended, two.ended], [true, false]);
      assert.equal((await del('/api/v1/workspaces/two')).status, 200);
      await soon();
      assert.deepEqual([two.ended, kept.ended], [true, false]);
    } finally {
      await app.close();
      rmSync(dir, { recursive: true, force: true });
      mock.timers.reset();
    }
  });
});

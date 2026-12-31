import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/server.js';
import { normalizeLoginCode, generateLoginCode } from '../src/cli-api.js';

describe('Trail CLI API (/api/cli)', () => {
  let app, base, dir, cookie, slug;

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), 'trail-cli-test-'));
    app = createApp({
      dataDir: dir,
      uploadsDir: join(dir, 'uploads'),
      dbPath: join(dir, 'trail.db'),
      port: 0,
      host: '127.0.0.1',
      publicUrl: 'https://trail.aldervall.se',
      cookieSecure: false,
    });
    await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${app.server.address().port}`;
    const setup = await fetch(`${base}/api/v1/auth/setup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'niklas', password: 'supersecretpassword', workspace_name: 'Small Hours' }),
    });
    cookie = setup.headers.get('set-cookie').split(';')[0];
    slug = (await setup.json()).workspace.slug;
  });

  after(async () => {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const call = async (method, path, body, headers = {}) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { 'content-type': 'application/json', ...headers },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, json: await res.json().catch(() => null) };
  };

  it('normalizes login codes', () => {
    const c = generateLoginCode();
    assert.match(c, /^TRL-[A-Z0-9]{4}(-[A-Z0-9]{4}){3}$/);
    assert.equal(normalizeLoginCode(c.toLowerCase().replaceAll('-', '')), c);
    assert.equal(normalizeLoginCode('trl_abc'), null);
  });

  it('trades a one-time login code for a workspace token, once', async () => {
    assert.equal((await call('POST', '/api/cli/web/login-codes', { workspace: slug })).status, 401);
    const made = await call('POST', '/api/cli/web/login-codes', { workspace: slug }, { cookie });
    assert.equal(made.status, 201);

    assert.equal((await call('POST', '/api/cli/login-codes/claim', { code: 'nope' })).status, 400);
    const ok = await call('POST', '/api/cli/login-codes/claim', { code: made.json.code });
    assert.equal(ok.status, 200);
    assert.match(ok.json.token, /^trl_/);
    assert.equal(ok.json.workspace.slug, slug);
    assert.equal((await call('POST', '/api/cli/login-codes/claim', { code: made.json.code })).status, 410);

    const me = await call('GET', '/api/cli/me', null, { authorization: `Bearer ${ok.json.token}` });
    assert.equal(me.status, 200);
    assert.equal(me.json.workspace.slug, slug);
  });

  it('browser handoff: register, pending, approve, claim once', async () => {
    const state = 'state-' + 'x'.repeat(30);
    const reg = await call('POST', '/api/cli/handoffs', { state, repo: { key: 'github.com/a/b', name: 'b' }, repos: [] });
    assert.equal(reg.status, 200);
    assert.match(reg.json.url, /\/connect\?state=/);
    assert.equal((await call('POST', '/api/cli/handoffs/claim', { state })).status, 202);
    assert.equal((await call('POST', '/api/cli/handoffs/claim', { state: 'unknown' })).status, 404);

    const ap = await call('POST', '/api/cli/web/handoffs/approve', { state, workspace: slug }, { cookie });
    assert.equal(ap.status, 200);
    const got = await call('POST', '/api/cli/handoffs/claim', { state });
    assert.equal(got.status, 200);
    assert.match(got.json.token, /^trl_/);
    assert.equal((await call('POST', '/api/cli/handoffs/claim', { state })).status, 410);
  });

  it('adds a repo and syncs learnings idempotently', async () => {
    const code = (await call('POST', '/api/cli/web/login-codes', { workspace: slug }, { cookie })).json.code;
    const { token } = (await call('POST', '/api/cli/login-codes/claim', { code })).json;
    const auth = { authorization: `Bearer ${token}` };

    const added = await call('POST', '/api/cli/repos', { key: 'github.com/x/small-hours', name: 'small-hours' }, auth);
    assert.equal(added.json.repos[0].key, 'github.com/x/small-hours');

    const payload = {
      repo: { key: 'github.com/x/small-hours', name: 'small-hours' },
      learnings: [{ path: '.trail/learnings/a.md', title: 'A thing', body: 'Why it works this way.', hash: 'h1', author: 'n' }],
    };
    assert.equal((await call('PUT', '/api/cli/learnings', payload, auth)).json.added, 1);
    assert.equal((await call('PUT', '/api/cli/learnings', payload, auth)).json.added, 0);
    const me = await call('GET', '/api/cli/me', null, auth);
    assert.equal(me.json.repos[0].learnings, 1);
    const gone = await call('PUT', '/api/cli/learnings', { ...payload, learnings: [], removed: ['.trail/learnings/a.md'] }, auth);
    assert.equal(gone.json.learnings, 0);
    assert.equal((await call('GET', '/api/cli/me')).status, 401);
  });

  it('keeps one repo per project: the first sync claims it, another repo is refused', async () => {
    const code = (await call('POST', '/api/cli/web/login-codes', { workspace: slug }, { cookie })).json.code;
    const { token } = (await call('POST', '/api/cli/login-codes/claim', { code })).json;
    const auth = { authorization: `Bearer ${token}` };
    // The earlier test synced github.com/x/small-hours first: that is this project's repo now.
    const ws = (await call('GET', `/api/v1/workspaces/${slug}`, null, { cookie })).json.workspace;
    assert.equal(ws.project_repo, 'x/small-hours');
    assert.deepEqual(ws.repos, ['x/small-hours']);

    const other = { key: 'github.com/x/side-tool', name: 'side-tool' };
    const added = await call('POST', '/api/cli/repos', other, auth);
    assert.equal(added.status, 409);
    assert.match(added.json.error, /syncs x\/small-hours only, one repo per project\. Make a project for x\/side-tool/);
    const pushed = await call('PUT', '/api/cli/learnings', { repo: other, learnings: [{ path: '.trail/learnings/s.md', title: 'S', body: 'b', hash: 'h' }] }, auth);
    assert.equal(pushed.status, 409);
    const keys = (await call('GET', '/api/cli/me', null, auth)).json.repos.map((r) => r.key);
    assert.deepEqual(keys, ['github.com/x/small-hours']);
    // Its own repo, spelled another way, is still fine.
    assert.equal((await call('POST', '/api/cli/repos', { key: 'small-hours', name: 'small-hours' }, auth)).status, 200);
  });

  it('never revives a merged memory from an unchanged file, and keeps one copy per file whatever the repo tag', async () => {
    const code = (await call('POST', '/api/cli/web/login-codes', { workspace: slug }, { cookie })).json.code;
    const { token } = (await call('POST', '/api/cli/login-codes/claim', { code })).json;
    const auth = { authorization: `Bearer ${token}` };
    const note = { path: '.trail/learnings/merge-me.md', title: 'Merge me', body: 'A note the memory check will merge.', hash: 'm1', author: 'n' };
    const push = (repo, learnings) => call('PUT', '/api/cli/learnings', { repo, learnings }, auth);
    assert.equal((await push({ key: 'github.com/x/small-hours', name: 'small-hours' }, [note])).json.added, 1);
    // The same file under another spelling of the project's repo is the same memory, not a second copy.
    const again = await push({ key: 'small-hours', name: 'small-hours' }, [note]);
    assert.equal(again.json.added, 0);
    const copies = () => app.db.prepare("SELECT id, status FROM learnings WHERE cli_path = '.trail/learnings/merge-me.md'").all();
    assert.equal(copies().length, 1);

    // A memory check merges it away; the next sync of the unchanged file leaves it merged.
    app.db.prepare("UPDATE learnings SET status = 'superseded' WHERE id = ?").run(copies()[0].id);
    assert.equal((await push({ key: 'github.com/x/small-hours', name: 'small-hours' }, [note])).json.updated, 0);
    assert.equal(copies()[0].status, 'superseded');
    // An edited file is news: it comes back.
    assert.equal((await push({ key: 'github.com/x/small-hours', name: 'small-hours' }, [{ ...note, body: 'Edited.', hash: 'm2' }])).json.updated, 1);
    assert.equal(copies()[0].status, 'active');
  });

  it('revives a removed memory when its unchanged file is restored, but not one a memory check archived', async () => {
    const code = (await call('POST', '/api/cli/web/login-codes', { workspace: slug }, { cookie })).json.code;
    const { token } = (await call('POST', '/api/cli/login-codes/claim', { code })).json;
    const auth = { authorization: `Bearer ${token}` };
    const repo = { key: 'github.com/x/small-hours', name: 'small-hours' };
    const note = { path: '.trail/learnings/restore-me.md', title: 'Restore me', body: 'A note that is deleted and restored.', hash: 'r1', author: 'n' };
    const push = (body) => call('PUT', '/api/cli/learnings', { repo, learnings: [], ...body }, auth);
    const rows = () => app.db.prepare('SELECT id, status FROM learnings WHERE cli_path = ?').all(note.path);

    assert.equal((await push({ learnings: [note] })).json.added, 1);
    await push({ removed: [note.path] });
    assert.equal(rows()[0].status, 'archived');
    // The same path and hash again: the file is back, so the memory is too, as the same row.
    const restored = await push({ learnings: [note] });
    assert.equal(restored.json.added, 0);
    assert.equal(restored.json.updated, 1);
    assert.equal(rows().length, 1);
    assert.equal(rows()[0].status, 'active');

    // A memory check archives it: the unchanged file leaves it archived.
    app.db.prepare("UPDATE learnings SET status = 'archived' WHERE id = ?").run(rows()[0].id);
    assert.equal((await push({ learnings: [note] })).json.updated, 0);
    assert.equal(rows()[0].status, 'archived');
  });

  it('answers trail team in the shape the CLI prints, from synced learnings and reported uses', async () => {
    const code = (await call('POST', '/api/cli/web/login-codes', { workspace: slug }, { cookie })).json.code;
    const { token } = (await call('POST', '/api/cli/login-codes/claim', { code })).json;
    const auth = { authorization: `Bearer ${token}` };
    const repo = 'github.com/x/small-hours';
    const team = async (q = `?days=7&repo=${encodeURIComponent(repo)}`) => (await call('GET', `/api/cli/team${q}`, null, auth)).json;
    app.db.prepare('DELETE FROM learnings').run();

    const empty = await team();
    assert.deepEqual([empty.people, empty.sessions, empty.new_learnings, empty.reused], [0, 0, 0, 0]);
    assert.deepEqual([empty.members, empty.overlaps], [[], []]);

    const note = (name, author) => ({ path: `.trail/learnings/${name}.md`, title: name, body: 'Why.', hash: name, author, touches: ['src/a.js'] });
    await call('PUT', '/api/cli/learnings', { repo: { key: repo, name: 'small-hours' }, learnings: [note('one', 'Ana'), note('two', 'Bo')] }, auth);
    const use = { repo, kind: 'search', asker: 'Bo', session: 's1', file_count: 1, shown_paths: ['one'], shown_authors: ['Ana'], at: new Date().toISOString() };
    const old = { ...use, session: 's0', at: new Date(Date.now() - 30 * 86400_000).toISOString() };
    const events = [use, { ...use, kind: 'check' }, old, { ...use, repo: 'github.com/x/other' }, { ...use, at: 'never' }, null];
    assert.equal((await call('POST', '/api/cli/activity', { events }, auth)).json.stored, 3);
    // A batch sent again counts once.
    assert.equal((await call('POST', '/api/cli/activity', { events }, auth)).json.stored, 0);

    const t = await team();
    assert.equal(t.workspace, 'Small Hours');
    assert.equal(t.repo, 'small-hours');
    assert.deepEqual([t.people, t.sessions, t.new_learnings, t.reused], [2, 1, 2, 1]);
    assert.deepEqual(t.members, [
      { name: 'Ana', learnings: 1, reused: 1, topics: ['a.js'] },
      { name: 'Bo', learnings: 1, reused: 0, topics: ['a.js'] },
    ]);
    assert.deepEqual(t.overlaps, [{ kind: 'file', text: 'Ana and Bo have new learnings about src/a.js' }]);
    assert.match(t.url, /#workspace=/);
    assert.equal((await team('?days=60')).sessions, 2);
  });

  it('lists CLI devices with kind and IP, and renames them', async () => {
    const code = (await call('POST', '/api/cli/web/login-codes', { workspace: slug }, { cookie })).json.code;
    const { token } = (await call('POST', '/api/cli/login-codes/claim', { code })).json;
    await call('GET', '/api/cli/me', null, { authorization: `Bearer ${token}` });
    const list = (await call('GET', '/api/v1/tokens', null, { cookie })).json.tokens;
    const dev = list.find((t) => token.startsWith(t.prefix));
    assert.equal(dev.kind, 'cli');
    assert.equal(dev.last_ip, '127.0.0.1');
    assert.equal(dev.default_workspace_name, 'Small Hours');
    assert.ok(dev.name);

    assert.equal((await call('PATCH', `/api/v1/tokens/${dev.id}`, { name: '' }, { cookie })).status, 400);
    const ren = await call('PATCH', `/api/v1/tokens/${dev.id}`, { name: 'Niklas laptop' }, { cookie });
    assert.equal(ren.status, 200);
    const after = (await call('GET', '/api/v1/tokens', null, { cookie })).json.tokens.find((t) => t.id === dev.id);
    assert.equal(after.name, 'Niklas laptop');
    assert.equal((await call('PATCH', '/api/v1/tokens/nope', { name: 'x' }, { cookie })).status, 404);
  });
});

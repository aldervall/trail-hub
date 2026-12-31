import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/server.js';
import { loadConfig } from '../src/config.js';
import { createLearning, listLearnings } from '../src/memory.js';
import { LocalAiOffError, callLocalChat, parseJsonObject } from '../src/local-llm.js';
import { loadLocalAiSwitches } from '../src/local-ai-switches.js';
import { embedTexts, indexLearnings, rankLearningsSemantic } from '../src/embeddings.js';
import {
  applyLearningSuggestion,
  curationSettings,
  acceptPending,
  createImprovementWorker,
  dismissLearningSuggestion,
  listSuggestions,
  revertLearningSuggestion,
  runCurationForWorkspace,
  runSemanticPass,
} from '../src/curation.js';

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });

function embeddingVector(text) {
  const t = String(text || '').toLowerCase();
  if (/zebra/.test(t)) return [1, 0, 0];
  if (/lynx/.test(t)) return [0, 1, 0];
  if (/ocelot/.test(t)) return [0, 0.85, 0.53];
  if (/coffee/.test(t)) return [0, 1, 1];
  if (/deploy|guide/.test(t)) return [1, 0, 1];
  return [0, 0, 1];
}

describe('Continuous improvement with self-hosted local AI', () => {
  let app;
  let base;
  let dir;
  let cookie;
  let token;
  let ws;
  let user;
  let deploy;
  let coffee;
  let curationReply = () => ({});

  const fetchImpl = async (url, init = {}) => {
    const target = String(url);
    if (target.includes('/embeddings')) {
      const body = JSON.parse(init.body || '{}');
      const input = Array.isArray(body.input) ? body.input : [body.input];
      return json({
        data: input.map((text, index) => ({ index, embedding: embeddingVector(text) })),
      });
    }
    if (target.includes('/chat/completions')) {
      const body = JSON.parse(init.body || '{}');
      const combined = (body.messages || []).map((m) => m.content).join('\n');
      const content = combined.includes('You improve the memory notes')
        ? JSON.stringify(curationReply(combined))
        : 'local answer';
      return json({
        choices: [{ message: { content } }],
        usage: { prompt_tokens: 4, completion_tokens: 2 },
      });
    }
    throw new Error(`Unexpected fetch to ${target}`);
  };

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), 'trail-local-ai-test-'));
    app = createApp({
      dataDir: dir,
      uploadsDir: join(dir, 'uploads'),
      dbPath: join(dir, 'trail.db'),
      port: 0,
      host: '127.0.0.1',
      publicUrl: 'http://localhost:3400',
      cookieSecure: false,
      fetchImpl,
      llm: {
        settings: {
          enabled: true,
          backend: 'local',
          models: ['gemma4:e2b'],
          concurrency: 2,
          timeoutMs: 5000,
        },
      },
      ai: {
        localChat: {
          primary: { baseUrl: 'http://primary.test/v1', model: 'gemma4:e2b' },
          peers: [{ baseUrl: 'http://peer.test/v1', model: 'Gemma-4-E2B-it-GGUF' }],
          timeoutMs: 2000,
        },
        embeddings: {
          enabled: true,
          baseUrl: 'http://embed.test/v1',
          model: 'snowflake-arctic-embed2:latest',
          timeoutMs: 2000,
          batchSize: 8,
          intervalMs: 600000,
        },
        curation: { enabled: true, intervalMs: 3_600_000, batchSize: 20 },
      },
    });
    await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${app.server.address().port}`;

    const setup = await fetch(`${base}/api/v1/auth/setup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        username: 'niklas',
        password: 'supersecretpassword',
        workspace_name: 'Local AI Test',
      }),
    });
    cookie = setup.headers.get('set-cookie').split(';')[0];
    const { workspace } = await setup.json();
    ws = app.db.prepare('SELECT * FROM workspaces WHERE id = ?').get(workspace.id);
    user = app.db.prepare('SELECT * FROM users LIMIT 1').get();

    const code = await (
      await fetch(`${base}/api/cli/web/login-codes`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie },
        body: JSON.stringify({ workspace: workspace.slug }),
      })
    ).json();
    token = (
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

  it('moves on to the peer server when the primary fails', async () => {
    const seen = [];
    const payloads = [];
    const chainFetch = async (url, init) => {
      const target = String(url);
      seen.push(target);
      payloads.push(JSON.parse(init.body));
      if (target.includes('primary.test')) return json({ error: { message: 'offline' } }, 503);
      return json({
        choices: [{ message: { content: '```json\n{"ok":true}\n```' } }],
        usage: { prompt_tokens: 3, completion_tokens: 1 },
      });
    };
    const result = await callLocalChat({
      prompt: 'hello',
      jsonSchema: { type: 'object', properties: { ok: { type: 'boolean' } } },
      config: app.config,
      fetchImpl: chainFetch,
    });
    // Round-robin picks the starting server; either way the peer is what answers.
    assert.match(seen.at(-1), /peer\.test\/v1\/chat\/completions/);
    assert.equal(result.provider.baseUrl, 'http://peer.test/v1');
    assert.deepEqual(result.structured_output, { ok: true });
    assert.equal(result.provider.model, 'Gemma-4-E2B-it-GGUF');
    // JSON calls skip Gemma 4 thinking so a small context window still fits the answer.
    assert.ok(payloads.every((p) => p.reasoning_effort === 'none'));
    assert.deepEqual(parseJsonObject('```json\n{"a":1}\n```'), { a: 1 });
  });

  it('indexes learnings locally and re-ranks by meaning', async () => {
    deploy = createLearning(app.db, ws.id, user, {
      title: 'Deployment guide',
      body: 'notes',
      source: 'test',
    });
    coffee = createLearning(app.db, ws.id, user, {
      title: 'Coffee guide',
      body: 'notes',
      source: 'test',
    });
    app.db.prepare('UPDATE learnings SET reuse_count = 100 WHERE id = ?').run(coffee.id);

    const vectors = await embedTexts(['guide'], { config: app.config, fetchImpl });
    assert.deepEqual(vectors, [[1, 0, 1]]);
    const indexed = await indexLearnings(app.db, app.config, { workspaceId: ws.id, fetchImpl });
    assert.equal(indexed.indexed, 2);

    const items = listLearnings(app.db, ws.id, { status: 'active' });
    const lexicalFirst = items[0].id;
    assert.equal(lexicalFirst, coffee.id);
    const ranked = await rankLearningsSemantic(items, 'guide', {
      db: app.db,
      config: app.config,
      workspaceId: ws.id,
      limit: 10,
      fetchImpl,
    });
    assert.equal(ranked[0].id, deploy.id);
  });

  it('exposes local settings and semantic search through the API', async () => {
    const status = await (
      await fetch(`${base}/api/v1/workspaces/${ws.slug}/curation/status`, { headers: { cookie } })
    ).json();
    assert.equal(status.embeddings.model, 'snowflake-arctic-embed2:latest');
    assert.equal(status.chat.primary.model, 'gemma4:e2b');
    assert.equal(status.chat.peers[0].model, 'Gemma-4-E2B-it-GGUF');
    assert.equal(status.curation.batchSize, 20);
    assert.equal(status.curation.promptChars, 9000);
    assert.equal(status.github.maxPRsPerPass, 3);
    assert.equal(status.github.sweepIntervalMs, 3_600_000);

    const search = await (
      await fetch(`${base}/api/v1/workspaces/${ws.slug}/learnings?q=guide`, { headers: { cookie } })
    ).json();
    assert.equal(search.learnings[0].id, deploy.id);
  });

  it('serves trail build --deep from the local chain', async () => {
    const res = await fetch(`${base}/api/llm/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ model: 'whatever', messages: [{ role: 'user', content: 'hi' }] }),
    });
    const result = await res.json();
    assert.equal(res.status, 200, JSON.stringify(result));
    assert.equal(result.model, 'gemma4:e2b');
    assert.equal(result.choices[0].message.content, 'local answer');
  });

  it('with auto-apply off, proposes reviewable suggestions and applies them explicitly', async () => {
    const manual = { ...app.config, ai: { ...app.config.ai, curation: { ...app.config.ai.curation, autoApply: false } } };
    // Put coffee first deliberately: this test exercises explicit application,
    // not the curation batch's timestamp-dependent ordering.
    app.db.prepare('UPDATE learnings SET last_curated_at = ? WHERE id = ?').run('2000-01-01', coffee.id);
    app.db.prepare('UPDATE learnings SET last_curated_at = ? WHERE id = ?').run('2000-01-02', deploy.id);
    let run = 0;
    curationReply = (prompt) => {
      run += 1;
      // The second pass proposes a different note, not a no-op rewrite of the
      // deployment note that was just applied.
      const target = run === 1 ? deploy : coffee;
      assert.ok(prompt.includes(`id=${target.id}`), 'the target note is in the curation batch');
      return {
        suggestions: [
          {
            kind: 'sharpen',
            learning_id: target.id,
            title: run === 1 ? 'Clear deployment guide' : 'Clear coffee guide',
            body: 'A sharper body with the same facts.',
            rationale: `Clearer wording (pass ${run})`,
          },
        ],
      };
    };

    const first = await runCurationForWorkspace(app.db, manual, ws, { fetchImpl });
    assert.equal(first.suggested, 1);
    const pending = listSuggestions(app.db, ws.id, { status: 'pending' });
    assert.equal(pending.length, 1);
    assert.equal(pending[0].learning_id, deploy.id);

    const applied = applyLearningSuggestion(app.db, ws.id, pending[0].id, user);
    assert.equal(applied.status, 'applied');
    const updated = app.db.prepare('SELECT title FROM learnings WHERE id = ?').get(deploy.id);
    assert.equal(updated.title, 'Clear deployment guide');

    const second = await runCurationForWorkspace(app.db, manual, ws, { fetchImpl });
    assert.equal(second.suggested, 1);
    const next = listSuggestions(app.db, ws.id, { status: 'pending' })[0];
    assert.ok(next);
    assert.equal(next.learning_id, coffee.id);
    assert.equal(dismissLearningSuggestion(app.db, ws.id, next.id), true);
    assert.equal(listSuggestions(app.db, ws.id, { status: 'pending' }).length, 0);
  });

  it('runs a full improvement pass from the API', async () => {
    const res = await fetch(`${base}/api/v1/workspaces/${ws.slug}/curation/run`, {
      method: 'POST',
      headers: { cookie },
    });
    assert.equal(res.status, 200);
    const result = await res.json();
    assert.ok(result.curation.inspected >= 2);
    assert.ok(result.embeddings.indexed >= 0);
  });

  it('runs one guarded pass across every project and exposes worker status', async () => {
    curationReply = () => ({ suggestions: [] });
    const worker = createImprovementWorker(app.db, app.config, { fetchImpl });
    const result = await worker.runOnce();
    assert.deepEqual(result.errors, []);
    assert.ok(result.embeddings.workspaces >= 1);
    assert.ok(result.curation.workspaces >= 1);

    const status = worker.status();
    assert.equal(status.runs, 1);
    assert.equal(status.consecutiveFailures, 0);
    assert.ok(status.lastRunAt);

    const res = await fetch(`${base}/api/v1/workspaces/${ws.slug}/curation/status`, {
      headers: { cookie },
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.ok(body.worker);
    assert.equal(body.worker.runs, app.improvements.status().runs);
  });
  describe('self-improving loop', () => {
    let lab;
    const makeWs = async (name) => {
      const res = await fetch(`${base}/api/v1/workspaces`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie },
        body: JSON.stringify({ name }),
      });
      const body = await res.json();
      assert.equal(res.status, 201, JSON.stringify(body));
      return app.db.prepare('SELECT id, slug, name FROM workspaces WHERE id = ?').get(body.workspace.id);
    };
    const note = (wsRow, title, extra = {}) =>
      createLearning(app.db, wsRow.id, user, { title, body: `${title} body text`, source: 'test', ...extra });
    const statusOf = (id) => app.db.prepare('SELECT status FROM learnings WHERE id = ?').get(id).status;

    it('rotates through every note instead of re-reading the same batch', async () => {
      const rot = await makeWs('Rotation Lab');
      const ids = ['apple', 'birch', 'cedar', 'delta', 'ember'].map((w) => note(rot, `${w} rotation`, { body: `Only about ${w}` }).id);
      const config = { ...app.config, ai: { ...app.config.ai, curation: { ...app.config.ai.curation, batchSize: 2 } } };
      curationReply = () => ({ suggestions: [] });
      const seen = new Set();
      for (let pass = 0; pass < 3; pass += 1) {
        const result = await runCurationForWorkspace(app.db, config, rot, { fetchImpl });
        result.inspectedIds.forEach((id) => seen.add(id));
      }
      assert.deepEqual([...seen].sort(), [...ids].sort());
    });

    it('links related memories automatically and can undo the link', async () => {
      lab = await makeWs('Semantic Lab');
      const lynx = note(lab, 'Lynx cache rules');
      const ocelot = note(lab, 'Ocelot cache warmup');
      await indexLearnings(app.db, app.config, { workspaceId: lab.id, fetchImpl });
      const semantic = runSemanticPass(app.db, app.config, lab);
      assert.equal(semantic.links.length, 1);
      const link = app.db
        .prepare('SELECT * FROM learning_links WHERE workspace_id = ? AND relation = ?')
        .get(lab.id, 'relates_to');
      assert.ok(link);
      assert.deepEqual([link.from_id, link.to_id].sort(), [lynx.id, ocelot.id].sort());

      const row = listSuggestions(app.db, lab.id, { status: 'auto_applied' }).find((x) => x.kind === 'link');
      assert.ok(revertLearningSuggestion(app.db, lab.id, row.id, user));
      assert.equal(app.db.prepare('SELECT COUNT(*) AS c FROM learning_links WHERE id = ?').get(link.id).c, 0);
      // A reverted link is never proposed again.
      assert.equal(runSemanticPass(app.db, app.config, lab).links.length, 0);
    });

    it('auto-merges confirmed near-duplicates and reverts exactly', async () => {
      const keep = note(lab, 'Zebra deploy checklist');
      const drop = note(lab, 'Zebra deploy steps');
      app.db.prepare('UPDATE learnings SET reuse_count = 5 WHERE id = ?').run(keep.id);
      await indexLearnings(app.db, app.config, { workspaceId: lab.id, fetchImpl });
      const semantic = runSemanticPass(app.db, app.config, lab);
      assert.deepEqual(semantic.mergeHints.map((h) => [h.learning_id, h.duplicate_of]), [[drop.id, keep.id]]);

      let prompt = '';
      curationReply = (text) => {
        prompt = text;
        return {
          suggestions: [
            { kind: 'merge', learning_id: drop.id, duplicate_of: keep.id, rationale: 'Same checklist', confidence: 0.96 },
          ],
        };
      };
      const result = await runCurationForWorkspace(app.db, app.config, lab, {
        fetchImpl,
        mergeHints: semantic.mergeHints,
        vectors: semantic.vectors,
      });
      assert.match(prompt, /near-duplicates/);
      assert.equal(result.autoApplied.length, 1);
      assert.equal(statusOf(drop.id), 'superseded');

      const row = listSuggestions(app.db, lab.id, { status: 'auto_applied' }).find((x) => x.kind === 'merge');
      assert.ok(revertLearningSuggestion(app.db, lab.id, row.id, user));
      assert.equal(statusOf(drop.id), 'active');
      assert.equal(
        app.db.prepare("SELECT COUNT(*) AS c FROM learning_links WHERE to_id = ? AND relation = 'replaces'").get(drop.id).c,
        0,
      );
    });

    it('always applies sharpened notes, whatever the confidence, but never touches always-follow notes', async () => {
      const gate = await makeWs('Gate Lab');
      const plain = note(gate, 'Plain note');
      const guarded = note(gate, 'Guarded note', { always_follow: true });
      const shaky = note(gate, 'Shaky note');
      curationReply = () => ({
        suggestions: [
          { kind: 'sharpen', learning_id: plain.id, title: 'Plain note, sharper', body: 'Plain note body, clearer', rationale: 'clearer', confidence: 0.95 },
          { kind: 'sharpen', learning_id: guarded.id, title: 'Guarded, sharper', body: 'Guarded note body, clearer', rationale: 'clearer', confidence: 0.99 },
          { kind: 'sharpen', learning_id: shaky.id, title: 'Shaky, sharper', body: 'Shaky note body, clearer', rationale: 'maybe', confidence: 0.4 },
        ],
      });
      const result = await runCurationForWorkspace(app.db, app.config, gate, { fetchImpl });
      assert.deepEqual(result.autoApplied.map((a) => a.learning_id).sort(), [plain.id, shaky.id].sort());
      assert.equal(result.suggested, 1, 'only the always-follow note waits');
      assert.equal(app.db.prepare('SELECT title FROM learnings WHERE id = ?').get(shaky.id).title, 'Shaky, sharper', 'low confidence is applied too');
      assert.equal(app.db.prepare('SELECT title FROM learnings WHERE id = ?').get(plain.id).title, 'Plain note, sharper');
      assert.equal(app.db.prepare('SELECT title FROM learnings WHERE id = ?').get(guarded.id).title, 'Guarded note');

      const row = listSuggestions(app.db, gate.id, { status: 'auto_applied' }).find((r) => r.learning_id === plain.id);
      const res = await fetch(`${base}/api/v1/workspaces/${gate.slug}/curation/suggestions/${row.id}/revert`, {
        method: 'POST',
        headers: { cookie },
      });
      assert.equal(res.status, 200);
      const restored = app.db.prepare('SELECT title, body FROM learnings WHERE id = ?').get(plain.id);
      assert.equal(restored.title, 'Plain note');
      assert.equal(restored.body, 'Plain note body text');

      // A reverted change is not re-proposed during the cooldown.
      const again = await runCurationForWorkspace(app.db, app.config, gate, { fetchImpl });
      assert.equal(again.autoApplied.length, 0);
    });

    it('skips a project whose memory switch is off, and still checks the others', async () => {
      const off = await makeWs('Switched Off Lab');
      const on = await makeWs('Switched On Lab');
      const a = note(off, 'Quiet note');
      const b = note(on, 'Busy note');
      const url = `${base}/api/v1/workspaces/${off.slug}/curation`;
      const post = (body) => fetch(`${url}/project`, { method: 'POST', headers: { 'content-type': 'application/json', cookie }, body: JSON.stringify(body) });
      app.db.prepare("UPDATE users SET role = 'member'").run();
      const roles = app.db.prepare('SELECT team_id, user_id, role FROM team_members').all();
      app.db.prepare("UPDATE team_members SET role = 'member'").run();
      assert.equal((await post({ option: 'memory', enabled: false })).status, 403);
      for (const r of roles) app.db.prepare('UPDATE team_members SET role = ? WHERE team_id = ? AND user_id = ?').run(r.role, r.team_id, r.user_id);
      app.db.prepare("UPDATE users SET role = 'admin'").run();
      for (const body of [{}, { option: 'constructor', enabled: false }, { option: 'memory', enabled: 'no' }]) assert.equal((await post(body)).status, 400);
      assert.deepEqual((await (await post({ option: 'memory', enabled: false })).json()).project, { memory: false, issues: true });
      assert.equal((await (await fetch(`${url}/status`, { headers: { cookie } })).json()).project.memory, false);

      curationReply = () => ({ suggestions: [] });
      await createImprovementWorker(app.db, app.config, { fetchImpl }).curateAll();
      const seen = (id) => app.db.prepare('SELECT last_curated_at FROM learnings WHERE id = ?').get(id).last_curated_at;
      assert.ok(!seen(a.id));
      assert.ok(seen(b.id));

      // Pressing Check now still works.
      assert.equal((await fetch(`${url}/run`, { method: 'POST', headers: { cookie } })).status, 200);
      assert.ok(seen(a.id));
    });

    it('accepts waiting suggestions on its own, but leaves unsafe ones for a person', async () => {
      const lab = await makeWs('Accept Lab');
      const other = note(lab, 'Other note');
      const add = (kind, learning, extra = {}) => {
        const id = `${lab.id}-${kind}-${learning.id}`;
        app.db
          .prepare(
            `INSERT INTO learning_suggestions (id, workspace_id, learning_id, duplicate_of, kind, title, body, rationale, source_hash, status, created_by, created_at, updated_at, confidence)
             VALUES (?, ?, ?, ?, ?, ?, ?, 'r', ?, 'pending', 'local-curation', ?, ?, 0.1)`,
          )
          .run(id, lab.id, learning.id, extra.duplicate_of || null, kind, extra.title || '', extra.body || '', id, extra.at || '2999-01-01', '2999-01-01');
        return id;
      };
      const good = note(lab, 'Good note');
      const rule = note(lab, 'Rule note', { always_follow: true });
      const facts = note(lab, 'Fact note', { body: 'Wait 10 minutes then run `npm test`.' });
      const edited = note(lab, 'Edited note');
      const fresh = note(lab, 'Fresh note');
      const apart = note(lab, 'Unrelated note');
      const ok = add('sharpen', good, { title: 'Good note, clear', body: 'Good note body, clearer' });
      add('sharpen', rule, { title: 'Rule, clear', body: 'Rule note body, clearer' });
      const dropsFacts = add('sharpen', facts, { title: 'Fact note', body: 'Wait a while, then run the tests.' });
      add('sharpen', edited, { title: 'Edited, clear', body: 'Edited note body, clearer', at: '2000-01-01' });
      add('stale', fresh);
      add('merge', apart, { duplicate_of: other.id }); // no vectors: likeness unknown

      const post = (body) =>
        fetch(`${base}/api/v1/workspaces/${lab.slug}/curation/option`, { method: 'POST', headers: { 'content-type': 'application/json', cookie }, body: JSON.stringify(body) });
      app.db.prepare("UPDATE users SET role = 'member'").run();
      assert.equal((await post({ option: 'accept', value: 'off' })).status, 403);
      app.db.prepare("UPDATE users SET role = 'admin'").run();
      for (const body of [{}, { option: 'constructor', value: 'on' }, { option: 'accept', value: 'team' }, { option: 'issues', value: 'own' }]) assert.equal((await post(body)).status, 400);

      assert.equal((await post({ option: 'accept', value: 'off' })).status, 200);
      assert.deepEqual(acceptPending(app.db, app.config, lab), []);
      assert.equal((await post({ option: 'accept', value: 'on' })).status, 200);
      assert.deepEqual(acceptPending(app.db, app.config, lab).map((a) => a.id).sort(), [ok, dropsFacts].sort(), 'sharpened notes are always applied');
      assert.equal(listSuggestions(app.db, lab.id).length, 4, 'the always-follow note, the edited note, the young note and the unknown merge wait');
      assert.equal(app.db.prepare('SELECT title FROM learnings WHERE id = ?').get(good.id).title, 'Good note, clear');

      const undo = await fetch(`${base}/api/v1/workspaces/${lab.slug}/curation/suggestions/${ok}/revert`, { method: 'POST', headers: { cookie } });
      assert.equal(undo.status, 200);
      assert.equal(app.db.prepare('SELECT title FROM learnings WHERE id = ?').get(good.id).title, 'Good note');
    });

    it('stores AI events through the real live hub so TVs receive them', async () => {
      const liveWs = await makeWs('Live Lab');
      note(liveWs, 'Lynx live note');
      note(liveWs, 'Ocelot live note');
      curationReply = () => ({ suggestions: [] });
      const worker = createImprovementWorker(app.db, app.config, { fetchImpl, liveHub: app.liveHub });
      await worker.runWorkspace(liveWs);
      const rows = app.db
        .prepare("SELECT tool, actor_name, user_id FROM memory_events WHERE workspace_id = ? AND tool LIKE 'ai_%'")
        .all(liveWs.id);
      const tools = rows.map((r) => r.tool);
      for (const tool of ['ai_embedding', 'ai_working', 'ai_link', 'ai_improvement_done']) assert.ok(tools.includes(tool), tool);
      assert.ok(rows.every((r) => r.actor_name === 'Local AI' && r.user_id === null));
    });

    it('gives each project its best-ranked task once, then moves on', async () => {
      const rankWs = await makeWs('Rank Lab');
      note(rankWs, 'Puma ranked note');
      note(rankWs, 'Jaguar ranked note');
      // Every other project had its memory check just now, so only Rank Lab is due.
      const stamp = app.db.prepare(
        `INSERT INTO project_ai_tasks (workspace_id, task, last_run_at) VALUES (?, 'memory', ?)
         ON CONFLICT(workspace_id, task) DO UPDATE SET last_run_at = excluded.last_run_at`,
      );
      for (const w of app.db.prepare('SELECT id FROM workspaces WHERE id != ?').all(rankWs.id)) stamp.run(w.id, new Date().toISOString());
      const events = [];
      curationReply = () => ({ suggestions: [] });
      const worker = createImprovementWorker(app.db, app.config, { fetchImpl, liveHub: { recordEvent: (e) => events.push(e) } });

      const first = await worker.runOnce({ embeddings: false, ranked: true });
      assert.deepEqual(first.errors, []);
      assert.deepEqual(first.ranked.ran, [{ workspace: rankWs.slug, task: 'memory', repo: '' }]);
      const plan = events.find((e) => e.tool === 'ai_plan');
      assert.equal(plan.workspaceId, rankWs.id);
      assert.equal(plan.meta.intent, 'Planning');
      assert.equal(plan.meta.chosen, 'Improving memory');
      assert.match(plan.summary, /^Improving memory — 2 notes new or changed$/);
      assert.ok(events.some((e) => e.tool === 'ai_improvement_done' && e.workspaceId === rankWs.id));

      // Up next: the check just ran, so nothing is due for Rank Lab now.
      const row = worker.status().queue.find((q) => q.slug === rankWs.slug);
      assert.equal(row.task, 'memory');
      assert.equal(row.rank, null);
      assert.match(row.why, /^checked/);

      const second = await worker.runOnce({ embeddings: false, ranked: true });
      assert.deepEqual(second.ranked.ran, []);
    });

    it('keeps big projects inside the prompt budget and never rewrites a note it only saw part of', async () => {
      const big = await makeWs('Budget Lab');
      const long = note(big, 'Long frigate note', { body: `Frigate go2rtc restart notes. ${'Camera detail sentence. '.repeat(400)}` });
      const short = note(big, 'Short frigate note', { body: 'Restart go2rtc after RTSP drops.' });
      const config = { ...app.config, ai: { ...app.config.ai, curation: { ...app.config.ai.curation, promptChars: 2000 } } };
      let prompt = '';
      curationReply = (text) => {
        prompt = text;
        return {
          suggestions: [
            { kind: 'sharpen', learning_id: long.id, title: 'Long, sharper', body: 'Too short now', rationale: 'r', confidence: 0.99 },
            { kind: 'sharpen', learning_id: short.id, title: 'Short frigate note, sharper', body: 'Restart go2rtc after an RTSP drop.', rationale: 'r', confidence: 0.99 },
          ],
        };
      };
      const result = await runCurationForWorkspace(app.db, config, big, { fetchImpl });
      assert.ok(prompt.length < 6000, `prompt was ${prompt.length} chars`);
      assert.match(prompt, /…\(truncated\)/);
      assert.equal(prompt.match(/"properties":\{"suggestions"/g).length, 1, 'schema is sent once');
      assert.deepEqual(result.autoApplied.map((a) => a.learning_id), [short.id]);
      assert.equal(app.db.prepare('SELECT body FROM learnings WHERE id = ?').get(long.id).body.length > 5000, true);
    });


    it('publishes AI work to the right project with memory node ids for the TV', async () => {
      const events = [];
      const liveHub = { recordEvent: (e) => events.push(e) };
      const tvWs = await makeWs('TV Lab');
      const a = note(tvWs, 'Lynx metrics');
      const b = note(tvWs, 'Ocelot metrics');
      curationReply = () => ({ suggestions: [] });
      const worker = createImprovementWorker(app.db, app.config, { fetchImpl, liveHub });
      const before = worker.status().today.links; // today's numbers are the hub's, from every worker before this one
      const result = await worker.runWorkspace(tvWs);
      assert.equal(result.semantic.links, 1);
      assert.ok(events.length >= 3);
      assert.ok(events.every((e) => e.workspaceId === tvWs.id));
      const tools = events.map((e) => e.tool);
      for (const tool of ['ai_embedding', 'ai_working', 'ai_link', 'ai_improvement_done']) assert.ok(tools.includes(tool), tool);
      // Every event says what the AI is trying to do, in plain words, for the TV log.
      assert.ok(events.every((e) => e.meta?.intent), 'every AI event has an intent');
      assert.equal(events.find((e) => e.tool === 'ai_working').meta.intent, 'Improving memory');
      assert.equal(events.find((e) => e.tool === 'ai_link').meta.intent, 'Linking memories');
      const linkEvent = events.find((e) => e.tool === 'ai_link');
      assert.ok(linkEvent.nodeIds.includes(`mem:${a.id}`) && linkEvent.nodeIds.includes(`mem:${b.id}`));
      const status = worker.status();
      assert.equal(status.today.links - before, 1);
      assert.ok(status.recent.length >= 1);

      const ai = await (await fetch(`${base}/api/v1/ai/status`, { headers: { cookie } })).json();
      assert.equal(ai.models.embeddings, 'snowflake-arctic-embed2:latest');
      assert.ok(ai.embedded >= 2);
      assert.ok(ai.worker);
      assert.deepEqual(Object.keys(ai.worker.lanes), ['embeddings', 'memory', 'github']);
      assert.ok(ai.worker.projects.some((p) => p.slug === tvWs.slug && p.state && 'reason' in p));
      assert.equal(ai.worker.slow, false);
      assert.ok(!('last' in ai.worker) && !('works' in ai.worker));
      assert.equal(typeof ai.suggestions.pending, 'number');
      // All-time totals for the TV top bar.
      assert.ok(ai.totals.memories >= 2);
      assert.ok(ai.totals.embedded >= 2);
      assert.ok(ai.totals.links >= 1, 'auto links count');
      assert.ok(ai.totals.improved >= 1, 'auto-applied sharpen/merge count');
      assert.ok(ai.totals.improvedPct > 0 && ai.totals.improvedPct <= 100);
      assert.ok(ai.totals.reviewedPct > 0 && ai.totals.reviewedPct <= 100);
    });

    it('reads higher-effort curation settings from the environment', () => {
      const settings = curationSettings(
        loadConfig({
          CURATION_BATCH_SIZE: '50',
          CURATION_PROMPT_CHARS: '16000',
          CURATION_AUTO_CONFIDENCE: '0.85',
          CURATION_STALE_CONFIDENCE: '0.90',
          CURATION_LINK_THRESHOLD: '0.75',
          CURATION_MERGE_THRESHOLD: '0.92',
          CURATION_MAX_AUTO_PER_PASS: '10',
          CURATION_MAX_LINKS_PER_PASS: '20',
        }),
      );
      assert.equal(settings.batchSize, 50);
      assert.equal(settings.promptChars, 16000);
      assert.equal(settings.autoConfidence, 0.85);
      assert.equal(settings.staleConfidence, 0.9);
      assert.equal(settings.linkThreshold, 0.75);
      assert.equal(settings.mergeThreshold, 0.92);
      assert.equal(settings.maxAutoPerPass, 10);
      assert.equal(settings.maxLinksPerPass, 20);
    });
  });

  it('lets only an admin set how often the AI works, and remembers it', async () => {
    const url = `${base}/api/v1/workspaces/${ws.slug}/curation`;
    const post = (body) =>
      fetch(`${url}/schedule`, { method: 'POST', headers: { 'content-type': 'application/json', cookie }, body: JSON.stringify(body) });
    const status = async () => (await (await fetch(`${url}/status`, { headers: { cookie } })).json()).worker.schedules;

    const before = await status();
    assert.equal(before.memory.intervalMs, 3_600_000);
    assert.equal(before.memory.enabled, true);
    assert.equal(before.github.available, false); // no GitHub App in this test

    app.db.prepare("UPDATE users SET role = 'member'").run();
    assert.equal((await post({ target: 'memory', enabled: false })).status, 403);
    app.db.prepare("UPDATE users SET role = 'admin'").run();

    for (const body of [
      { target: 'other', enabled: true },
      { target: 'constructor', enabled: true },
      { target: 'memory' },
      { target: 'memory', enabled: 'no' },
      { target: 'memory', interval_minutes: 1 },
      { target: 'memory', interval_minutes: 99_999 },
      { target: 'memory', interval_minutes: '60' },
      { target: 'github', enabled: true },
    ]) assert.equal((await post(body)).status, 400, JSON.stringify(body));

    assert.equal((await post({ target: 'memory', interval_minutes: 180 })).status, 200);
    assert.equal((await status()).memory.intervalMs, 10_800_000);

    const off = (await (await post({ target: 'memory', enabled: false })).json()).schedules.memory;
    assert.equal(off.enabled, false);
    assert.equal(off.intervalMs, 10_800_000); // turning it off keeps the chosen time
    assert.equal(off.nextRunAt, null);

    // A restarted hub reads the saved choice.
    assert.equal(createImprovementWorker(app.db, app.config, { fetchImpl }).status().schedules.memory.enabled, false);

    const on = (await (await post({ target: 'memory', enabled: true, interval_minutes: 60 })).json()).schedules.memory;
    assert.equal(on.enabled, true);
    assert.ok(on.nextRunAt);
  });

  it('keeps memory and GitHub on separate timers, and obeys GitHub off', async () => {
    const config = { ...app.config, ai: { ...app.config.ai, embeddings: { enabled: false } }, github: { enabled: true, sweepIntervalMs: 900_000 } };
    const worker = createImprovementWorker(app.db, config, { fetchImpl, githubClient: {} });
    worker.start();
    try {
      for (let i = 0; i < 200 && !worker.status().schedules.github.nextRunAt; i++) await new Promise((r) => setTimeout(r, 10));
      const { memory, github } = worker.status().schedules;
      const wait = (s) => Date.parse(s.nextRunAt) - Date.parse(s.lastRunAt);
      assert.ok(wait(github) >= 900_000);
      assert.ok(wait(memory) >= 3_600_000);

      app.db.prepare("INSERT INTO local_ai_schedules (id, enabled, interval_ms, updated_at) VALUES ('github', 0, 900000, '')").run();
      worker.reschedule();
      assert.equal(worker.status().schedules.github.nextRunAt, null);
      assert.ok(worker.status().schedules.memory.nextRunAt);
      assert.equal(worker.enqueuePull('a/b', 1), 0);

      app.db.prepare("UPDATE local_ai_schedules SET enabled = 1, interval_ms = 7200000 WHERE id = 'github'").run();
      worker.reschedule();
      assert.equal(wait(worker.status().schedules.github), 7_200_000);
    } finally {
      worker.stop();
      app.db.prepare("DELETE FROM local_ai_schedules WHERE id = 'github'").run();
    }
  });

  it('lets only an admin switch local models off, remembers it, and pauses the worker', async () => {
    const url = `${base}/api/v1/workspaces/${ws.slug}/curation`;
    const post = (path, body) =>
      fetch(`${url}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', cookie }, body: JSON.stringify(body) });
    const status = async () => (await fetch(`${url}/status`, { headers: { cookie } })).json();

    assert.deepEqual((await status()).chat.targets.map((t) => [t.id, t.enabled]), [['primary', true], ['peer-1', true]]);

    app.db.prepare("UPDATE users SET role = 'member'").run();
    assert.equal((await post('/switch', { target: 'primary', enabled: false })).status, 403);
    app.db.prepare("UPDATE users SET role = 'admin'").run();

    assert.equal((await post('/switch', { target: 'primary', enabled: 'no' })).status, 400);
    assert.equal((await post('/switch', { target: 'peer-9', enabled: false })).status, 400);

    const off = await (await post('/switch', { target: 'primary', enabled: false })).json();
    assert.deepEqual(off.targets.map((t) => t.enabled), [false, true]);
    assert.equal(off.paused, false);

    // Saved in the database, so a restarted hub (fresh config) starts with it still off.
    const restarted = { ai: { localChat: { ...app.config.ai.localChat } } };
    loadLocalAiSwitches(app.db, restarted);
    assert.deepEqual((await status()).chat.targets.map((t) => t.enabled), [false, true]);
    assert.equal(app.db.prepare("SELECT enabled FROM local_ai_switches WHERE target_id = 'primary'").get().enabled, 0);

    const all = await (await post('/switch', { target: 'all', enabled: false })).json();
    assert.equal(all.paused, true);
    assert.equal((await status()).worker.chatPaused, true);
    assert.equal((await post('/run', {})).status, 409);
    await assert.rejects(callLocalChat({ prompt: 'hi', config: app.config, fetchImpl }), LocalAiOffError);
    const shared = await fetch(`${base}/api/llm/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ model: 'gemma4:e2b', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(shared.status, 503);

    assert.equal((await (await fetch(`${base}/api/v1/ai/status`, { headers: { cookie } })).json()).worker.state, 'paused');
    let woken = 0;
    const { wake } = app.improvements;
    app.improvements.wake = () => (woken++, wake());
    const back = await (await post('/switch', { target: 'all', enabled: true })).json();
    app.improvements.wake = wake;
    assert.equal(woken, 1, 'work that waited for the switch starts soon');
    assert.deepEqual(back.targets.map((t) => t.enabled), [true, true]);
    assert.equal((await status()).worker.chatPaused, false);
  });
});

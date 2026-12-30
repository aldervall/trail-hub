import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, createVerify, generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/server.js';
import { createUserWithStarterWorkspace } from '../src/auth.js';
import { createLearning } from '../src/memory.js';
import { appJwt, readState, signState, verifyWebhook } from '../src/github.js';
import { applyEdits, clipFileRange, commentableLines, createGitHubReviewer, folderCoverage, handoffMention, mentionFor, sweepFiles, alreadyReported } from '../src/github-review.js';
import { projectAiOptions, saveProjectAiOption } from '../src/ai-options.js';
import { loadConfig } from '../src/config.js';
import { onLlmEvent } from '../src/llm-trace.js';
import { createImprovementWorker } from '../src/curation.js';
import { summonFrom, syncRepos, handleGitHubSetup } from '../src/integrations-api.js';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const PEM = privateKey.export({ type: 'pkcs8', format: 'pem' });
const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });

describe('GitHub App: connect, review and sweep with the local AI', () => {
  let app;
  let base;
  let dir;
  let cookie;
  let ws;
  const reviews = [];
  const issues = [];
  const chats = [];
  const prs = [];
  const refs = [];
  const writes = [];
  const reactions = [];
  const comments = [];
  let fixIssuesOpen = false;
  let sweepCleanup = false;
  const pulls = new Map(); // number -> PR the fake API serves (merge gate tests)
  const ci = new Map(); // head sha -> { runs, statuses }
  const merges = [];
  const deletedRefs = [];
  const prComments = [];
  const openFixIssues = [
    {
      number: 12,
      title: '[local AI] SQL built from user input',
      body: 'SQL string is built from user input; use a prepared statement.',
      state: 'open',
      labels: [{ name: 'trail-local-ai' }],
      html_url: 'https://github.test/acme/widget/issues/12',
    },
    {
      number: 13,
      title: '[local AI] Timeout handling is unclear',
      body: 'The request path has no timeout and could hang forever.',
      state: 'open',
      labels: [{ name: 'trail-local-ai' }],
      html_url: 'https://github.test/acme/widget/issues/13',
    },
    {
      number: 14,
      title: '[local AI] Split the legacy module',
      body: 'Touches many files.',
      state: 'open',
      labels: [{ name: 'trail-local-ai' }, { name: 'cleanup' }, { name: 'needs-human' }],
      html_url: 'https://github.test/acme/widget/issues/14',
    },
  ];
  const github = {
    appId: '42',
    appSlug: 'trail-local-ai',
    privateKey: PEM,
    webhookSecret: 'whsec-test',
    apiUrl: 'https://api.github.test',
    webUrl: 'https://github.test',
    reviewConfidence: 0.85,
    issueConfidence: 0.9,
    maxInlineComments: 5,
    maxIssuesPerDay: 2,
    sweepFilesPerPass: 5,
    autoFix: true,
    fixConfidence: 0.9,
    maxFixesPerDay: 2,
    autoMerge: true,
    cleanupConfidence: 0.9,
    maxCleanupIssuesPerDay: 2,
    mention: '@niklas',
    publicUrl: 'http://localhost:3400',
    enabled: true,
  };

  const findingsFor = (text) => {
    if (text.includes('You change an open pull request')) {
      return {
        summary: 'Bound the id as asked.',
        can_fix: true,
        confidence: 0.95,
        patches: [{ path: 'src/db.js', content: 'const q = "SELECT * FROM t WHERE id=?";\ndb.exec(q, [id]);\n', explanation: 'Bind the id.' }],
      };
    }
    if (text.includes('You fix GitHub issues')) {
      if (text.includes('#13')) {
        return {
          summary: 'No safe fix found',
          can_fix: false,
          confidence: 0.4,
          handoff_reason: 'The timeout policy depends on product decisions.',
          patches: [],
        };
      }
      return {
        summary: 'Use a prepared statement for the id.',
        can_fix: true,
        confidence: 0.95,
        patches: [
          {
            path: 'src/db.js',
            content: 'const q = "SELECT * FROM t WHERE id=?";\ndb.exec(q, [id]);\n',
            explanation: 'Bind user input instead of concatenating it.',
          },
        ],
      };
    }
    if (text.includes('You audit files') && sweepCleanup) {
      return {
        summary: 'dead code',
        findings: [
          { kind: 'cleanup', scope: 'local', path: 'src/db.js', line: 1, severity: 'low', title: 'Remove unused helper oldQuery', body: '`oldQuery` is called nowhere.', confidence: 0.95 },
          { kind: 'cleanup', scope: 'wide', path: 'src/db.js', line: 2, severity: 'low', title: 'Remove the legacy db layer', body: 'Nothing imports it; removing it touches five files.', confidence: 0.95 },
          { kind: 'cleanup', scope: 'local', path: 'src/db.js', line: 3, severity: 'low', title: 'Remove unused constant LIMIT', body: '`LIMIT` is never read.', confidence: 0.95 },
        ],
      };
    }
    return text.includes('You audit files')
      ? { summary: 'file', findings: [{ path: 'src/db.js', line: 2, severity: 'high', title: 'SQL built from user input', body: 'Use a prepared statement.', confidence: 0.95 }] }
      : {
          summary: 'Adds a parser; one risky call.',
          findings: [
            { path: 'src/parse.js', line: 2, severity: 'high', title: 'eval on user input', body: 'eval runs attacker-controlled code.', confidence: 0.95 },
            { path: 'src/parse.js', line: 3, severity: 'medium', title: 'Unclear name', body: 'b is vague.', confidence: 0.5 },
            { path: 'src/parse.js', line: 99, severity: 'high', title: 'Unbounded parse recursion', body: 'Recursive parser has no depth limit.', confidence: 0.95 },
            { path: 'not/in/diff.js', line: 1, severity: 'high', title: 'Invented', body: 'Not part of the PR.', confidence: 0.99 },
          ],
        };
  };

  const fetchImpl = async (url, init = {}) => {
    const u = String(url);
    const method = init.method || 'GET';
    if (u.includes('/embeddings')) {
      const body = JSON.parse(init.body);
      return json({ data: body.input.map((_, index) => ({ index, embedding: [1, 0, 0] })) });
    }
    if (u.includes('/chat/completions')) {
      const body = JSON.parse(init.body);
      chats.push(body);
      const text = body.messages.map((m) => m.content || '').join('\n');
      const usedTool = body.messages.some((m) => m.role === 'tool');
      if (body.tools?.length && !usedTool) {
        return json({ choices: [{ message: { content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'search_memories', arguments: '{"query":"eval"}' } }] } }] });
      }
      return json({ choices: [{ message: { content: JSON.stringify(findingsFor(text)) } }] });
    }
    if (!u.startsWith('https://api.github.test')) throw new Error(`Unexpected fetch ${u}`);
    const path = u.slice('https://api.github.test'.length);
    if (path === '/app/installations/123/access_tokens') {
      assert.match(init.headers.Authorization, /^Bearer ey/);
      return json({ token: 'ghs_test', expires_at: new Date(Date.now() + 3_600_000).toISOString() });
    }
    assert.ok(/^Bearer (ghs_test|ey)/.test(init.headers.Authorization), `auth for ${path}`);
    if (path === '/app/installations/123') return json({ id: 123, account: { login: 'acme' } });
    if (path.startsWith('/installation/repositories')) {
      return json({ total_count: 1, repositories: [{ full_name: 'acme/widget', name: 'widget', default_branch: 'main' }] });
    }
    if (path.startsWith('/repos/acme/widget/pulls?')) return json([{ number: 7 }]);
    const pullMatch = path.match(/^\/repos\/acme\/widget\/pulls\/(\d+)$/);
    if (pullMatch && pulls.has(Number(pullMatch[1]))) return json(pulls.get(Number(pullMatch[1])));
    const mergeMatch = path.match(/^\/repos\/acme\/widget\/pulls\/(\d+)\/merge$/);
    if (mergeMatch && method === 'PUT') {
      merges.push({ number: Number(mergeMatch[1]), ...JSON.parse(init.body) });
      return json({ merged: true });
    }
    const reactionMatch = path.match(/^\/repos\/acme\/widget\/issues\/(?:comments\/(\d+)|(\d+))\/reactions$/);
    if (reactionMatch && method === 'POST') {
      reactions.push({ commentId: reactionMatch[1] || '', number: Number(reactionMatch[2] || 0), ...JSON.parse(init.body) });
      return json({ id: 1, content: 'eyes' });
    }
    // A person pushed to these: the AI must not close them and start over.
    if (/^\/repos\/acme\/widget\/pulls\/\d+\/commits/.test(path)) return json([{ author: { type: 'User' }, commit: { message: 'x' } }]);
    if (path.startsWith('/repos/acme/widget/compare/')) return json({ behind_by: 0 });
    const pullFilesMatch = path.match(/^\/repos\/acme\/widget\/pulls\/(\d+)\/files/);
    if (pullFilesMatch && pulls.has(Number(pullFilesMatch[1]))) return json([{ filename: 'src/db.js', patch: '@@ -1 +1 @@\n-a\n+b' }]);
    const checkMatch = path.match(/^\/repos\/acme\/widget\/commits\/([^/]+)\/(check-runs|status)/);
    if (checkMatch) {
      const state = ci.get(checkMatch[1]) || { runs: [], statuses: [] };
      return checkMatch[2] === 'status' ? json({ statuses: state.statuses }) : json({ total_count: state.runs.length, check_runs: state.runs });
    }
    if (path.startsWith('/repos/acme/widget/git/refs/heads/') && method === 'DELETE') {
      deletedRefs.push(path.slice('/repos/acme/widget/git/refs/heads/'.length));
      return new Response(null, { status: 204 });
    }
    const prCommentMatch = path.match(/^\/repos\/acme\/widget\/issues\/(\d+)\/comments$/);
    if (prCommentMatch && method === 'POST' && pulls.has(Number(prCommentMatch[1]))) {
      prComments.push({ number: Number(prCommentMatch[1]), ...JSON.parse(init.body) });
      return json({ html_url: `https://github.test${path}#issuecomment-9` });
    }
    if (path === '/repos/acme/widget/pulls/7') {
      return json({ number: 7, state: 'open', title: 'Add parser', body: 'Parses input', head: { sha: 'abc123' }, html_url: 'https://github.test/acme/widget/pull/7' });
    }
    if (path.startsWith('/repos/acme/widget/pulls/7/files')) {
      return json([{ filename: 'src/parse.js', patch: '@@ -1,2 +1,3 @@\n const a = 1;\n+eval(input);\n const b = 2;' }]);
    }
    if (path === '/repos/acme/widget/pulls/7/reviews' && method === 'POST') {
      reviews.push(JSON.parse(init.body));
      return json({ html_url: 'https://github.test/acme/widget/pull/7#pullrequestreview-1' });
    }
    if (path === '/repos/acme/widget/pulls' && method === 'POST') {
      prs.push(JSON.parse(init.body));
      return json({ number: 8, html_url: 'https://github.test/acme/widget/pull/8' });
    }
    if (path.startsWith('/repos/acme/widget/issues?') && method === 'GET') {
      return json(fixIssuesOpen && path.includes('state=open') ? openFixIssues : []);
    }
    if (/^\/repos\/acme\/widget\/issues\/(12|13)$/.test(path)) {
      return json(openFixIssues.find((i) => path.endsWith(`/${i.number}`)));
    }
    if (/^\/repos\/acme\/widget\/issues\/(12|13)\/comments$/.test(path) && method === 'POST') {
      comments.push(JSON.parse(init.body));
      return json({ html_url: `https://github.test${path}#issuecomment-1` });
    }
    if (path.startsWith('/repos/acme/widget/issues') && method === 'GET') return json([]);
    if (path === '/repos/acme/widget/issues' && method === 'POST') {
      issues.push(JSON.parse(init.body));
      return json({ html_url: `https://github.test/acme/widget/issues/${issues.length}` });
    }
    if (path.startsWith('/repos/acme/widget/git/trees/main')) {
      return json({ tree: [{ type: 'blob', path: 'src/db.js', size: 120 }, { type: 'blob', path: 'node_modules/x/index.js', size: 10 }] });
    }
    if (path.startsWith('/repos/acme/widget/git/ref/heads/')) {
      return path.endsWith('/main')
        ? json({ object: { sha: 'basesha123' } })
        : json({ message: 'Not Found' }, 404);
    }
    if (path === '/repos/acme/widget/git/refs' && method === 'POST') {
      refs.push(JSON.parse(init.body));
      return json({ ref: JSON.parse(init.body).ref });
    }
    if (path === '/repos/acme/widget/contents/src/db.js' && method === 'PUT') {
      writes.push(JSON.parse(init.body));
      return json({ content: { html_url: 'https://github.test/acme/widget/blob/trail-local-ai/src/db.js' } });
    }
    if (path.startsWith('/repos/acme/widget/contents/src/db.js')) {
      return json({ type: 'file', path: 'src/db.js', size: 60, sha: 's', content: Buffer.from('const q = "SELECT * FROM t WHERE id=" + id;\ndb.exec(q);\n').toString('base64') });
    }
    throw new Error(`Unhandled GitHub ${method} ${path}`);
  };

  const runGithubPass = async () => {
    for (let i = 0; i < 50; i += 1) {
      const result = await app.improvements.runOnce({ embeddings: false, curation: false });
      if (!result.skipped) return result;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error('worker stayed busy');
  };

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), 'trail-github-test-'));
    app = createApp({
      dataDir: dir,
      uploadsDir: join(dir, 'uploads'),
      dbPath: join(dir, 'trail.db'),
      port: 0,
      host: '127.0.0.1',
      publicUrl: 'http://localhost:3400',
      cookieSecure: false,
      sessionSecret: 'test-secret',
      fetchImpl,
      github,
      ai: {
        localChat: { peers: [], primary: { baseUrl: 'http://primary.test/v1', model: 'gemma4:e2b-16k' }, timeoutMs: 2000 },
        embeddings: { enabled: true, baseUrl: 'http://embed.test/v1', model: 'embed', timeoutMs: 2000, batchSize: 8 },
        curation: { enabled: false },
      },
    });
    await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${app.server.address().port}`;
    const setup = await fetch(`${base}/api/v1/auth/setup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'niklas', password: 'supersecretpassword', workspace_name: 'Widget' }),
    });
    cookie = setup.headers.get('set-cookie').split(';')[0];
    ws = (await setup.json()).workspace;
    const user = app.db.prepare('SELECT * FROM users LIMIT 1').get();
    createLearning(app.db, ws.id, user, { title: 'Never use eval', body: 'Do not use eval on input; parse explicitly.', kind: 'rule', source: 'test' });
  });

  after(async () => {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('signs an app JWT GitHub can verify, and signed state expires', () => {
    const [h, p, s] = appJwt(github).split('.');
    const verifier = createVerify('RSA-SHA256');
    verifier.update(`${h}.${p}`);
    assert.equal(verifier.verify(publicKey, Buffer.from(s, 'base64url')), true);
    assert.equal(JSON.parse(Buffer.from(p, 'base64url')).iss, '42');

    const state = signState('k', { workspaceId: 'w1', userId: 'u1' });
    const { issuedAt, ...who } = readState('k', state);
    assert.deepEqual(who, { workspaceId: 'w1', userId: 'u1' });
    assert.ok(Math.abs(issuedAt - Date.now()) < 5000);
    assert.equal(readState('other', state), null);
    assert.equal(readState('k', state, Date.now() + 11 * 60_000), null);
    assert.equal(readState('k', `${state.split('.')[0]}x.${state.split('.')[1]}`), null);
  });

  it('only accepts webhooks with a valid signature', async () => {
    const body = JSON.stringify({ action: 'opened', repository: { full_name: 'acme/widget' }, pull_request: { number: 7 }, installation: { id: 123 } });
    const bad = await fetch(`${base}/api/github/webhook`, {
      method: 'POST',
      headers: { 'x-github-event': 'pull_request', 'x-hub-signature-256': 'sha256=deadbeef' },
      body,
    });
    assert.equal(bad.status, 401);
    const sig = `sha256=${createHmac('sha256', 'whsec-test').update(body).digest('hex')}`;
    assert.equal(verifyWebhook('whsec-test', Buffer.from(body), sig), true);
    const good = await fetch(`${base}/api/github/webhook`, {
      method: 'POST',
      headers: { 'x-github-event': 'pull_request', 'x-hub-signature-256': sig },
      body,
    });
    assert.equal(good.status, 202);
    assert.equal((await good.json()).queued, 0, 'no project has the repo yet');
  });

  it('connects a project through the install redirect', async () => {
    const { url } = await (await fetch(`${base}/api/v1/workspaces/${ws.slug}/github/connect`, { method: 'POST', headers: { cookie } })).json();
    assert.match(url, /^https:\/\/github\.test\/apps\/trail-local-ai\/installations\/new\?state=/);
    const state = new URL(url).searchParams.get('state');

    const forged = await fetch(`${base}/api/v1/github/setup?installation_id=123&state=${encodeURIComponent(`${state}x`)}`, { headers: { cookie }, redirect: 'manual' });
    assert.match(forged.headers.get('location'), /github-error=/);

    const ok = await fetch(`${base}/api/v1/github/setup?installation_id=123&setup_action=install&state=${encodeURIComponent(state)}`, { headers: { cookie }, redirect: 'manual' });
    assert.equal(ok.status, 302);
    assert.match(ok.headers.get('location'), new RegExp(`#w=${ws.slug}&tab=integrations`));

    const status = await (await fetch(`${base}/api/v1/workspaces/${ws.slug}/github`, { headers: { cookie } })).json();
    assert.deepEqual(status.repos.map((r) => [r.full_name, r.review_prs, r.sweep]), [['acme/widget', true, false]]);
    assert.equal(status.installations[0].account_login, 'acme');
    const repoKey = app.db.prepare('SELECT key FROM workspace_repos WHERE workspace_id = ?').get(ws.id);
    assert.equal(repoKey.key, 'github.com/acme/widget');
  });

  it('lets a project owner connect only an installation they just set up or already manage', async () => {
    const owner = createUserWithStarterWorkspace(app.db, { username: 'outsider', password: 'outsiderpassword', role: 'member', teamName: 'Other team', workspaceName: 'Other project' });
    const user = { id: owner.user.id, role: 'member' };
    const wsId = app.db.prepare("SELECT id FROM workspaces WHERE name = 'Other project'").get().id;
    const connect = async (who, id, dates) => {
      const url = new URL(`http://hub/api/v1/github/setup?installation_id=${id}&state=${encodeURIComponent(signState('test-secret', { workspaceId: wsId, userId: who.id }))}`);
      let location = '';
      const res = { writeHead: (_, h) => (location = h.Location), end() {} };
      await handleGitHubSetup(app.db, app.config, res, url, who, { client: { getInstallation: async () => ({ id, account: { login: 'x' }, ...dates }), listInstallationRepos: async () => [] } });
      return decodeURIComponent(location);
    };
    const linked = (id) => Boolean(app.db.prepare('SELECT 1 FROM github_installations WHERE workspace_id = ? AND installation_id = ?').get(wsId, id));
    const old = { created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z' };

    assert.match(await connect(user, '123', old), /github-error=.*ask a hub admin/, "another team's installation, id typed by hand");
    assert.equal(linked('123'), false);
    assert.match(await connect(user, '777', { ...old, updated_at: new Date().toISOString() }), /tab=integrations/, 'changed on GitHub just now');
    assert.equal(linked('777'), true);
    assert.match(await connect(user, '777', old), /tab=integrations/, 'already on a project they manage');
    app.db.prepare('DELETE FROM github_installations WHERE workspace_id = ?').run(wsId);
  });

  it('stores a project AI brief and puts it in the review prompt', async () => {
    const r = await fetch(`${base}/api/v1/workspaces/${ws.slug}`, {
      method: 'PATCH',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ ai_brief: { prod_url: 'https://widget.example', prod_host: 'prod-1', prod_dir: '/opt/widget', instructions: 'Keep the public API stable.', extra: 'ignored' } }),
    });
    assert.equal(r.status, 200);
    const { workspace } = await r.json();
    assert.deepEqual(workspace.ai_brief, { prod_url: 'https://widget.example', prod_host: 'prod-1', prod_dir: '/opt/widget', instructions: 'Keep the public API stable.' });
    const again = await fetch(`${base}/api/v1/workspaces/${ws.slug}`, {
      method: 'PATCH',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ description: 'Widgets' }),
    });
    assert.equal((await again.json()).workspace.ai_brief.prod_dir, '/opt/widget', 'a PATCH without ai_brief keeps it');
  });

  it('reviews a PR once per commit with a COMMENT review and gated inline comments', async () => {
    const result = await runGithubPass();
    assert.deepEqual(result.errors, []);
    assert.equal(reviews.length, 1);
    const review = reviews[0];
    assert.equal(review.event, 'COMMENT');
    assert.equal(review.commit_id, 'abc123');
    assert.match(review.body, /Trail AI.*generated from \[trail\.aldervall\.se\]/);
    assert.doesNotMatch(review.body, /small|local model/);
    assert.match(review.body, /Never use eval/, 'team rule from checkDiffAgainstMemories is cited');
    assert.deepEqual(review.comments.map((c) => [c.path, c.line]), [['src/parse.js', 2]]);

    const findings = app.db.prepare("SELECT title, status, github_url FROM github_findings WHERE kind = 'pr_review' ORDER BY title").all();
    assert.deepEqual(findings.map((r) => [r.title, r.status]), [
      ['Unbounded parse recursion', 'posted'],
      ['Unclear name', 'pending'],
      ['eval on user input', 'posted'],
    ]);
    assert.equal(issues.length, 1, 'a confident non-inline finding opens an issue');
    assert.equal(issues[0].title, '[Trail AI] Unbounded parse recursion');
    assert.deepEqual(issues[0].labels, ['trail-local-ai']);
    assert.match(findings.find((r) => r.title === 'Unbounded parse recursion').github_url, /issues\/1/);
    assert.ok(chats.some((c) => c.messages.some((m) => m.role === 'tool' && m.name === 'search_memories')), 'the model used a tool');
    const events = app.db.prepare("SELECT tool FROM memory_events WHERE workspace_id = ? AND tool LIKE 'ai_%'").all(ws.id).map((r) => r.tool);
    assert.ok(events.includes('ai_github_review') && events.includes('ai_tool'));
    assert.equal(app.improvements.status().today.reviewed, 1);
    const reviewPrompt = chats.map((c) => c.messages[0].content).find((t) => t.startsWith('You review pull requests'));
    assert.match(reviewPrompt, /Code: GitHub acme\/widget, default branch main/);
    assert.match(reviewPrompt, /Production site: https:\/\/widget\.example/);
    assert.match(reviewPrompt, /Production server: prod-1, directory \/opt\/widget/);
    assert.match(reviewPrompt, /Team instructions: Keep the public API stable\./);
    assert.doesNotMatch(reviewPrompt, /Standing orders/, 'reviews get the context, not the orders');

    await runGithubPass();
    assert.equal(reviews.length, 1, 'same head commit is not reviewed twice');
  });

  it('sweeps files and opens an issue only for a confident, high-severity finding', async () => {
    const patch = await fetch(`${base}/api/v1/workspaces/${ws.slug}/github/repos`, {
      method: 'PATCH',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ full_name: 'acme/widget', sweep: true }),
    });
    assert.equal(patch.status, 200);
    const before = issues.length;
    await runGithubPass();
    assert.equal(issues.length, before + 1);
    const sweepIssue = issues[issues.length - 1];
    assert.equal(sweepIssue.title, '[Trail AI] SQL built from user input');
    const checked = app.db.prepare("SELECT COUNT(*) AS n FROM memory_events WHERE tool = 'ai_github_scan'").get().n;
    assert.ok(checked > 0);
    assert.equal(app.improvements.status().today.files, checked);
    assert.deepEqual(sweepIssue.labels, ['trail-local-ai']);
    const finding = app.db.prepare("SELECT status, github_url, path FROM github_findings WHERE kind = 'sweep'").get();
    assert.deepEqual({ ...finding }, { status: 'posted', github_url: 'https://github.test/acme/widget/issues/2', path: 'src/db.js' });

    await runGithubPass();
    assert.equal(issues.length, before + 1, 'sweep waits an hour and never repeats a finding');
  });

  it('fixes confident AI issues in a branch + PR and hands off the rest with an @mention', async () => {
    assert.equal(mentionFor({ github: { mention: '@niklas' } }, 'acme/widget'), '@niklas');
    assert.equal(mentionFor({ github: { mention: '@aldervall,@skogix' } }, 'acme/widget'), '@aldervall, @skogix');
    assert.equal(mentionFor({ github: { mention: 'aldervall, @skogix aldervall' } }, 'acme/widget'), '@aldervall, @skogix');
    assert.equal(mentionFor({ github: { mention: '' } }, 'acme/widget'), '@acme');

    fixIssuesOpen = true;
    await runGithubPass();

    assert.equal(prs.length, 1);
    assert.equal(prs[0].base, 'main');
    assert.match(prs[0].head, /^trail-local-ai\/issue-12-basesha/);
    assert.match(prs[0].body, /Fixes #12/);
    assert.match(prs[0].body, /@niklas/);
    assert.equal(refs.length, 1);
    assert.match(refs[0].ref, /^refs\/heads\/trail-local-ai\/issue-12-/);
    assert.equal(refs[0].sha, 'basesha123');
    assert.equal(writes.length, 1);
    assert.equal(writes[0].branch, prs[0].head);
    assert.equal(writes[0].sha, 's');
    assert.match(Buffer.from(writes[0].content, 'base64').toString('utf8'), /db\.exec\(q, \[id\]\)/);

    assert.equal(comments.length, 2);
    const fixComment = comments.find((c) => c.body.includes('pull/8'));
    const handoff = comments.find((c) => c.body.includes('Hand this to a coding AI'));
    for (const c of [fixComment, handoff]) assert.match(c.body, /Generated from \[trail\.aldervall\.se\]\(https:\/\/trail\.aldervall\.se\)<\/sub>$/);
    assert.ok(fixComment && handoff);
    assert.match(fixComment.body, /@niklas/);
    assert.match(handoff.body, /@niklas/);
    assert.match(handoff.body, /get_context/);
    assert.match(handoff.body, /Never push directly to main/);
    for (const step of [/trail callers <symbol> --depth 2/, /use_skill/, /check_diff/, /test that fails before the fix/, /Fixes #13/, /save_learning/]) {
      assert.match(handoff.body, step);
    }

    const fixFindings = app.db
      .prepare("SELECT ref, status FROM github_findings WHERE kind = 'issue_fix' ORDER BY ref")
      .all();
    assert.deepEqual(fixFindings.map((r) => [r.ref, r.status]), [
      ['issue#12', 'posted'],
      ['issue#13', 'handoff'],
    ]);
    assert.equal(app.improvements.status().today.fixes, 1);

    const systems = chats.map((c) => c.messages[0].content);
    const fixPrompt = systems.find((t) => t.startsWith('You fix GitHub issues'));
    assert.match(fixPrompt, /Standing orders: .*merged automatically once all CI checks pass.*remove old and unused code/);
    assert.match(fixPrompt, /Production site: https:\/\/widget\.example/);
    assert.match(systems.find((t) => t.startsWith('You audit files')), /Standing orders/);
    assert.match(prs[0].body, /merged automatically once every CI check passes/);
    assert.ok(!chats.some((c) => c.messages.some((m) => String(m.content || '').includes('Issue #14'))), 'needs-human issues are left to a person');

    await runGithubPass();
    assert.equal(prs.length, 1, 'an unchanged issue is not fixed twice');
    assert.equal(comments.length, 2);
  });

  /** Records the AI's own review of a commit, as reviewPull would. */
  const reviewed = (number, headSha, finding = null) => {
    const add = app.db.prepare(
      `INSERT INTO github_findings (id, workspace_id, repo, kind, ref, severity, title, confidence, status, source_hash, created_at, updated_at)
       VALUES (?, ?, 'acme/widget', ?, ?, ?, ?, ?, 'posted', ?, ?, ?)`,
    );
    const ts = new Date().toISOString();
    const ref = `pr#${number}@${headSha}`;
    add.run(`sum-${ref}`, ws.id, 'pr_summary', ref, 'low', 's', null, `sum-${ref}`, ts, ts);
    if (finding) add.run(`rev-${ref}`, ws.id, 'pr_review', ref, finding.severity, finding.title, finding.confidence, `rev-${ref}`, ts, ts);
  };

  it('merges its own fix PR only once every CI check passed', async () => {
    const old = new Date(Date.now() - 3_600_000).toISOString();
    const head = prs[0].head;
    const status = () => app.db.prepare("SELECT status FROM github_findings WHERE kind = 'issue_fix' AND ref = 'issue#12'").get().status;
    pulls.set(8, { number: 8, state: 'open', title: '[local AI] Fix #12', head: { ref: head, sha: 'fixsha' }, mergeable: true, created_at: old, html_url: 'https://github.test/acme/widget/pull/8' });

    ci.set('fixsha', { runs: [{ status: 'in_progress', conclusion: null }], statuses: [] });
    await runGithubPass();
    assert.equal(merges.length, 0, 'pending checks: wait');
    assert.equal(status(), 'posted');

    ci.set('fixsha', { runs: [{ status: 'completed', conclusion: 'success' }], statuses: [{ state: 'pending' }] });
    await runGithubPass();
    assert.equal(merges.length, 0, 'a pending commit status also waits');

    await fetch(`${base}/api/v1/workspaces/${ws.slug}/github/repos`, {
      method: 'PATCH',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ full_name: 'acme/widget', auto_merge: false }),
    });
    const flags = () => ({ ...app.db.prepare("SELECT auto_merge, bump_version FROM github_repos WHERE full_name = 'acme/widget'").get() });
    assert.deepEqual(flags(), { auto_merge: 0, bump_version: 0 }, 'raising the version is off until someone asks for it');
    ci.set('fixsha', { runs: [{ status: 'completed', conclusion: 'success' }, { status: 'completed', conclusion: 'skipped' }], statuses: [{ state: 'success' }] });
    await runGithubPass();
    assert.equal(merges.length, 0, 'the per-repo toggle stops merging');

    await fetch(`${base}/api/v1/workspaces/${ws.slug}/github/repos`, {
      method: 'PATCH',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ full_name: 'acme/widget', auto_merge: true }),
    });
    await runGithubPass();
    assert.equal(merges.length, 0, 'green, but the AI has not reviewed this commit yet');
    assert.equal(status(), 'posted');

    reviewed(8, 'fixsha', { severity: 'medium', title: 'Unclear name', confidence: 0.95 });
    await runGithubPass();
    assert.deepEqual(merges, [{ number: 8, sha: 'fixsha', merge_method: 'squash', commit_title: '[local AI] Fix #12 (#8)' }]);
    assert.deepEqual(deletedRefs, [head]);
    assert.equal(status(), 'merged');
    assert.equal(app.improvements.status().today.merges, 1);
    assert.equal(app.improvements.status().today.fixes, 1);
    const events = app.db.prepare("SELECT tool FROM memory_events WHERE workspace_id = ? AND tool = 'ai_github_merge'").all(ws.id);
    assert.equal(events.length, 1);

    await runGithubPass();
    assert.equal(merges.length, 1, 'a merged PR is not touched again');
  });

  it('never merges without CI, on a failed check, or a PR it did not open', async () => {
    const old = new Date(Date.now() - 4 * 3_600_000).toISOString();
    const ts = new Date().toISOString();
    const add = (number, pr, checks) => {
      pulls.set(number, { number, state: 'open', title: `PR ${number}`, mergeable: true, created_at: old, html_url: `https://github.test/acme/widget/pull/${number}`, ...pr });
      ci.set(pr.head.sha, checks);
      app.db
        .prepare(
          `INSERT INTO github_findings (id, workspace_id, repo, kind, ref, title, status, github_url, source_hash, created_at, updated_at)
           VALUES (?, ?, 'acme/widget', 'issue_fix', ?, 't', 'posted', ?, ?, ?, ?)`,
        )
        .run(`f${number}`, ws.id, `issue#${number}`, `https://github.test/acme/widget/pull/${number}`, `h${number}`, ts, ts);
    };
    const green = { runs: [{ status: 'completed', conclusion: 'success' }], statuses: [] };
    add(20, { head: { ref: 'trail-local-ai/issue-20-aaaaaaa', sha: 's20' } }, { runs: [], statuses: [] }); // no CI
    add(21, { head: { ref: 'trail-local-ai/issue-21-aaaaaaa', sha: 's21' } }, { runs: [{ status: 'completed', conclusion: 'failure' }], statuses: [] });
    add(22, { head: { ref: 'feature/by-a-person', sha: 's22' } }, green); // not its branch
    add(23, { head: { ref: 'trail-local-ai/issue-23-aaaaaaa', sha: 's23' }, created_at: ts }, { runs: [], statuses: [] }); // brand new, CI may not have started
    add(24, { head: { ref: 'trail-local-ai/issue-24-aaaaaaa', sha: 's24' }, mergeable: false }, green);
    add(25, { head: { ref: 'trail-local-ai/issue-25-aaaaaaa', sha: 's25' }, draft: true }, green);

    const before = merges.length;
    await runGithubPass();
    assert.equal(merges.length, before, 'none of these is merged');
    const st = (n) => app.db.prepare('SELECT status FROM github_findings WHERE id = ?').get(`f${n}`).status;
    assert.deepEqual([20, 21, 22, 23, 24, 25].map(st), ['needs_merge', 'checks_failed', 'posted', 'posted', 'merge_conflict', 'posted']);
    assert.deepEqual(prComments.map((c) => c.number).sort(), [20, 21, 24]);
    assert.ok(prComments.every((c) => /@niklas I am not merging this automatically/.test(c.body)));

    await runGithubPass();
    assert.deepEqual(prComments.map((c) => c.number).sort(), [20, 21, 24], 'each gets one comment only');
    // These fake PRs would count toward today's fix cap in later tests.
    app.db.prepare("DELETE FROM github_findings WHERE id IN ('f20', 'f21', 'f22', 'f23', 'f24', 'f25')").run();
    for (const n of [20, 21, 22, 23, 24, 25]) pulls.delete(n);
  });

  it('leaves a green fix PR to a person when its own review found a serious problem', async () => {
    const ts = new Date().toISOString();
    const add = (number, createdAt) => {
      const sha = `r${number}`;
      pulls.set(number, { number, state: 'open', title: `PR ${number}`, mergeable: true, created_at: createdAt, html_url: `https://github.test/acme/widget/pull/${number}`, head: { ref: `trail-local-ai/issue-${number}-aaaaaaa`, sha } });
      ci.set(sha, { runs: [{ status: 'completed', conclusion: 'success' }], statuses: [] });
      app.db
        .prepare(
          `INSERT INTO github_findings (id, workspace_id, repo, kind, ref, title, status, github_url, source_hash, created_at, updated_at)
           VALUES (?, ?, 'acme/widget', 'issue_fix', ?, 't', 'posted', ?, ?, ?, ?)`,
        )
        .run(`f${number}`, ws.id, `issue#${number}`, `https://github.test/acme/widget/pull/${number}`, `h${number}`, ts, ts);
    };
    const hoursAgo = (h) => new Date(Date.now() - h * 3_600_000).toISOString();
    add(30, hoursAgo(4));
    reviewed(30, 'r30', { severity: 'high', title: 'Drops the users table', confidence: 0.95 });
    add(31, hoursAgo(4));
    reviewed(31, 'r31', { severity: 'high', title: 'Just a hunch', confidence: 0.3 });
    add(32, hoursAgo(30)); // never reviewed, for over a day

    const before = merges.length;
    const commentsBefore = prComments.length;
    await runGithubPass();
    assert.deepEqual(merges.slice(before).map((m) => m.number), [31], 'an unsure finding does not block');
    const st = (n) => app.db.prepare('SELECT status FROM github_findings WHERE id = ?').get(`f${n}`).status;
    assert.deepEqual([30, 31, 32].map(st), ['review_flagged', 'merged', 'needs_merge']);
    const said = prComments.slice(commentsBefore);
    assert.deepEqual(said.map((c) => c.number).sort(), [30, 32]);
    assert.match(said.find((c) => c.number === 30).body, /serious problem: Drops the users table/);

    app.db.prepare("DELETE FROM github_findings WHERE id IN ('f30', 'f31', 'f32') OR ref LIKE 'pr#3_@%'").run();
    for (const n of [30, 31, 32]) pulls.delete(n);
  });

  it('turns unused code into cleanup issues, capped per day, wide ones for a person', async () => {
    sweepCleanup = true;
    app.db.prepare('UPDATE github_repos SET last_sweep_at = NULL').run();
    const before = issues.length;
    await runGithubPass();
    const opened = issues.slice(before);
    assert.deepEqual(
      opened.map((i) => [i.title, i.labels]),
      [
        ['[Trail AI] Remove unused helper oldQuery', ['trail-local-ai', 'cleanup']],
        ['[Trail AI] Remove the legacy db layer', ['trail-local-ai', 'cleanup', 'needs-human']],
      ],
      'the third is over the daily cleanup cap',
    );
    assert.match(opened[0].body, /\*\*CLEANUP\*\*/);
    assert.match(opened[1].body, /leaves it to a person/);
    const kinds = app.db.prepare("SELECT COUNT(*) AS c FROM github_findings WHERE kind = 'cleanup'").get().c;
    assert.equal(kinds, 3, 'all three are kept in the tab');
    sweepCleanup = false;
  });

  it('solves team issues only when chosen, retries failures, and hands over to the owner', async () => {
    assert.equal(handoffMention('@niklas', 'acme'), '@acme, @niklas');
    assert.equal(handoffMention('@Acme', 'acme'), '@Acme');
    const said = [];
    const assigned = [];
    let broken = true;
    const issue = (number, extra) => ({ number, title: `Issue ${number}`, body: 'b', state: 'open', assignees: [], ...extra });
    const all = [
      issue(101, { author_association: 'MEMBER' }),
      issue(102, { author_association: 'NONE' }),
      issue(103, { author_association: 'OWNER', assignees: [{ login: 'x' }] }),
      issue(104, { author_association: 'OWNER', pull_request: {} }),
    ];
    const client = {
      listIssues: async (i, r, { labels }) => (labels ? [] : all),
      getIssue: async (i, r, n) => all.find((x) => x.number === n),
      createIssueComment: async (i, r, n, body) => said.push([n, body]) && { html_url: 'u' },
      addAssignee: async (i, r, n, login) => assigned.push([n, login]),
    };
    const reviewer = createGitHubReviewer(app.db, app.config, {
      client,
      fetchImpl: async (url) => {
        if (String(url).includes('/embeddings')) throw new Error('no embeddings');
        if (broken) throw new Error('model down');
        return json({ choices: [{ message: { content: JSON.stringify({ summary: 's', can_fix: false, confidence: 0.1, handoff_reason: 'too hard' }) } }] });
      },
    });
    const repoRow = { full_name: 'acme/widget', installation_id: '123', default_branch: 'main', auto_fix: 1 };
    const wsRow = app.db.prepare('SELECT id, slug, name FROM workspaces LIMIT 1').get();
    const choose = (value) =>
      app.db.prepare("INSERT INTO local_ai_options (id, value, updated_at) VALUES ('issues', ?, '') ON CONFLICT(id) DO UPDATE SET value = excluded.value").run(value);
    try {
      assert.equal((await reviewer.fixIssues(wsRow, repoRow)).attempted, 0); // default: only issues the AI opened
      choose('team');
      for (let i = 0; i < 2; i++) assert.equal((await reviewer.fixIssues(wsRow, repoRow)).errors.length, 1);
      assert.equal(said.length, 0, 'a failure is tried again before anyone is told');
      broken = false;
      assert.equal((await reviewer.fixIssues(wsRow, repoRow)).handoffs, 1);
      assert.deepEqual(said.map((s) => s[0]), [101]);
      assert.match(said[0][1], /^@acme, @niklas I could not safely solve this issue: too hard/);
      assert.deepEqual(assigned, [[101, 'acme']]);
      assert.equal((await reviewer.fixIssues(wsRow, repoRow)).attempted, 0, 'handed over once');

      all.push(issue(105, { author_association: 'OWNER' }));
      broken = true;
      for (let i = 0; i < 3; i++) await reviewer.fixIssues(wsRow, repoRow);
      assert.equal(said.length, 2, 'the third failure hands the issue over');

      all.push(issue(106, { author_association: 'OWNER' }));
      const { issues: wasOn } = projectAiOptions(app.db, wsRow.id);
      assert.equal(wasOn, true);
      saveProjectAiOption(app.db, wsRow.id, 'issues', false);
      assert.equal((await reviewer.fixIssues(wsRow, repoRow)).attempted, 0, 'off for this project');
      saveProjectAiOption(app.db, wsRow.id, 'issues', true);
      choose('off');
      assert.equal((await reviewer.fixIssues(wsRow, repoRow)).attempted, 0);
    } finally {
      app.db.prepare("DELETE FROM local_ai_options WHERE id = 'issues'").run();
    }
  });

  it('runs an issue fix as "Solving GitHub issue #n" on the TV, tool steps included', async () => {
    const issue = { number: 7, title: 'Crash on start', body: 'b', state: 'open', assignees: [], author_association: 'OWNER' };
    const published = [];
    const tasks = [];
    const off = onLlmEvent((ev) => ev.type === 'llm_start' && ev.kind !== 'embed' && tasks.push(ev.task));
    let turn = 0;
    const reviewer = createGitHubReviewer(app.db, app.config, {
      client: {
        listIssues: async (i, r, { labels }) => (labels ? [] : [issue]),
        getIssue: async () => issue,
        createIssueComment: async () => ({ html_url: 'u' }),
        addAssignee: async () => {},
      },
      publish: (ws, tool, summary, opts) => published.push({ tool, meta: opts?.meta || {} }),
      fetchImpl: async (url) => {
        if (String(url).includes('/embeddings')) throw new Error('no embeddings');
        turn += 1;
        if (turn === 1) return json({ choices: [{ message: { content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'search_memories', arguments: '{"query":"crash"}' } }] } }] });
        return json({ choices: [{ message: { content: JSON.stringify({ summary: 's', can_fix: false, confidence: 0.1, handoff_reason: 'too hard' }) } }] });
      },
    });
    const wsRow = app.db.prepare('SELECT id, slug, name FROM workspaces LIMIT 1').get();
    app.db.prepare("INSERT INTO local_ai_options (id, value, updated_at) VALUES ('issues', 'team', '') ON CONFLICT(id) DO UPDATE SET value = excluded.value").run();
    try {
      await reviewer.fixIssues(wsRow, { full_name: 'acme/intent', installation_id: '123', default_branch: 'main', auto_fix: 1 });
    } finally {
      off();
      app.db.prepare("DELETE FROM local_ai_options WHERE id = 'issues'").run();
    }
    assert.ok(tasks.length >= 2, `model calls: ${tasks.join(' | ')}`);
    assert.ok(tasks.every((t) => t.startsWith('Solving GitHub issue #7')), tasks.join(' | '));
    assert.equal(published.find((e) => e.tool === 'ai_tool')?.meta.intent, 'Solving GitHub issue #7');
  });

  it('applies find/replace edits exactly once, and refuses anything ambiguous', () => {
    const text = 'a\nconst x = 1;\nb\nconst y = 2;\n';
    assert.deepEqual(applyEdits(text, [{ find: 'const x = 1;\n', replace: '' }]), { text: 'a\nb\nconst y = 2;\n' });
    assert.deepEqual(applyEdits(text, [{ find: 'b', replace: 'B' }, { find: 'y = 2', replace: 'y = 3' }]), { text: 'a\nconst x = 1;\nB\nconst y = 3;\n' });
    assert.match(applyEdits(text, [{ find: 'const', replace: 'let' }]).error, /more than once/);
    assert.match(applyEdits(text, [{ find: 'const z', replace: '' }]).error, /not in the file/);
    assert.match(applyEdits(text, [{ find: '  ', replace: 'x' }]).error, /empty find/);
  });

  it('fixes a one-line cleanup in a long file with an edit, without rewriting the file', async () => {
    const lines = Array.from({ length: 400 }, (_, i) => `const keep${i} = ${i};`);
    lines.splice(19, 0, "  const timerBar = document.getElementById('quizTimerBar');");
    const original = lines.join('\n') + '\n';
    const issue = { number: 61, title: '[local AI] Remove unused timerBar variable', body: 'CLEANUP in phone.js:20', state: 'open', assignees: [], labels: [{ name: 'trail-local-ai' }], author_association: 'NONE' };
    const writes = [];
    const pulls = [];
    let turn = 0;
    const reviewer = createGitHubReviewer(app.db, app.config, {
      client: {
        getIssue: async () => issue,
        getFile: async (i, r, path) => ({ path, sha: 'filesha', size: original.length, text: original }),
        getRef: async (i, r, ref) => (ref === 'main' ? { object: { sha: 'basesha' } } : null),
        createRef: async () => ({}),
        putFile: async (i, r, f) => writes.push(f),
        createPull: async (i, r, p) => {
          pulls.push(p);
          return { number: 62, html_url: 'https://github.test/acme/edits/pull/62' };
        },
        getPull: async () => ({ number: 62, state: 'open' }),
        createIssueComment: async () => ({ html_url: 'c' }),
        addAssignee: async () => {},
      },
      publish: () => {},
      fetchImpl: async (url, init) => {
        if (String(url).includes('/embeddings')) throw new Error('no embeddings');
        turn += 1;
        const system = JSON.parse(init.body).messages[0].content;
        assert.match(system, /"find" is exact text copied from the file/);
        return json({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  summary: 'Removed the unused timerBar.',
                  can_fix: true,
                  confidence: 0.95,
                  patches: [{ path: 'games/quiz/client/phone.js', edits: [{ find: "  const timerBar = document.getElementById('quizTimerBar');\n", replace: '' }] }],
                }),
              },
            },
          ],
        });
      },
    });
    const wsRow = app.db.prepare('SELECT id, slug, name FROM workspaces WHERE id = ?').get(ws.id);
    const out = await reviewer.solveIssue(wsRow, { full_name: 'acme/edits', installation_id: '123', default_branch: 'main', auto_fix: 1 }, issue);
    assert.ok(out.pr, JSON.stringify(out));
    assert.equal(pulls.length, 1);
    assert.equal(writes.length, 1);
    const written = writes[0].content;
    assert.equal(written, original.replace("  const timerBar = document.getElementById('quizTimerBar');\n", ''));
    assert.equal(written.split('\n').length, original.split('\n').length - 1, 'only that one line is gone');
  });

  it('pages a large file by line so the fix model can read all of it', () => {
    const text = Array.from({ length: 100 }, (_, i) => `line ${i + 1}`).join('\n');
    assert.equal(clipFileRange(text, 1, 100_000), text);
    const first = clipFileRange(text, 1, 200);
    assert.match(first, /truncated: showing lines 1-\d+ of 100; call read_repo_file again with start_line=(\d+)/);
    const next = Number(first.match(/start_line=(\d+)/)[1]);
    assert.ok(clipFileRange(text, next, 200).startsWith(`line ${next}\n`));
    assert.match(clipFileRange(text, 95, 200), /end of file, lines 95-100 of 100/);
    assert.ok(clipFileRange('x'.repeat(500), 1, 10).startsWith('x'.repeat(500))); // one long line still makes progress
  });

  it('maps patch hunks to the lines GitHub accepts comments on', () => {
    const lines = commentableLines('@@ -10,3 +20,4 @@\n ctx\n-old\n+new\n+added\n ctx2');
    assert.deepEqual([...lines], [20, 21, 22, 23]);
  });

  it('reads GitHub effort limits from the environment', () => {
    const defaults = loadConfig({});
    assert.equal(defaults.github.maxPRsPerPass, 3);
    assert.equal(defaults.github.maxAutoIssuesPerPR, 2);
    assert.equal(defaults.github.sweepIntervalMs, 3_600_000);
    assert.equal(defaults.github.maxFixesPerPass, 3);
    assert.equal(defaults.github.autoMerge, true);
    assert.equal(defaults.github.cleanupConfidence, 0.9);
    assert.equal(defaults.github.maxCleanupIssuesPerDay, 3);
    assert.equal(loadConfig({ GITHUB_AUTO_MERGE: '0' }).github.autoMerge, false);

    const cfg = loadConfig({
      GITHUB_MAX_PRS_PER_PASS: '6',
      GITHUB_MAX_AUTO_ISSUES_PER_PR: '3',
      GITHUB_SWEEP_INTERVAL_MS: '900000',
      GITHUB_MAX_FIXES_PER_PASS: '5',
    });
    assert.equal(cfg.github.maxPRsPerPass, 6);
    assert.equal(cfg.github.maxAutoIssuesPerPR, 3);
    assert.equal(cfg.github.sweepIntervalMs, 900_000);
    assert.equal(cfg.github.maxFixesPerPass, 5);
  });
  it('reviews every project\'s PRs before it starts any sweep or fix', async () => {
    const reviewer = app.improvements.reviewer;
    const original = reviewer.runWorkspace;
    const phases = [];
    reviewer.runWorkspace = (w, opts) => {
      phases.push(opts?.phase);
      return original(w, opts);
    };
    try {
      await runGithubPass();
    } finally {
      reviewer.runWorkspace = original;
    }
    assert.deepEqual(phases, ['reviews', 'work']);
  });
  it('works out which folders the sweep has covered, with the same file filter as the sweep', () => {
    const files = sweepFiles([
      { path: 'src/b.js', size: 10 },
      { path: 'src/a.js', size: 10 },
      { path: 'src/big.js', size: 9_999_999 }, // too large: never swept
      { path: 'node_modules/x/i.js', size: 10 }, // skipped directory
      { path: 'docs/readme.md', size: 10 }, // not a code file
      { path: 'tests/t.js', size: 10 },
      { path: 'main.js', size: 10 },
    ]);
    assert.deepEqual(files, ['main.js', 'src/a.js', 'src/b.js', 'tests/t.js']);
    const cov = folderCoverage(files, 'src/a.js');
    assert.equal(cov.files, 4);
    assert.equal(cov.audited, 2, 'main.js and src/a.js are at or before the cursor');
    assert.deepEqual(cov.folders, [
      { path: 'src', files: 2, audited: 1 },
      { path: '(root)', files: 1, audited: 1 },
      { path: 'tests', files: 1, audited: 0 },
    ]);
    assert.equal(folderCoverage(files, '').audited, 0, 'a new lap has covered nothing yet');
  });

  it('serves folder coverage for a connected repo and refuses others', async () => {
    const r = await fetch(`${base}/api/v1/workspaces/${ws.slug}/github/folders?repo=acme/widget`, { headers: { cookie } });
    assert.equal(r.status, 200);
    const body = await r.json();
    assert.equal(body.repo, 'acme/widget');
    assert.equal(body.branch, 'main');
    assert.equal(body.web_url, 'https://github.test', 'links on the TV point at the configured GitHub host');
    assert.equal(body.files, 1, 'node_modules is not part of the sweep');
    assert.deepEqual(body.folders.map((f) => f.path), ['src']);
    const other = await fetch(`${base}/api/v1/workspaces/${ws.slug}/github/folders?repo=acme/other`, { headers: { cookie } });
    assert.equal(other.status, 404);
    const anon = await fetch(`${base}/api/v1/workspaces/${ws.slug}/github/folders?repo=acme/widget`);
    assert.ok([401, 403].includes(anon.status), 'needs a session');
  });

  it('connects only the project\'s one repo of those the install grants, and hangs every memory off it', async () => {
    const connected = () => app.db.prepare('SELECT full_name FROM github_repos WHERE workspace_id = ?').all(ws.id).map((r) => r.full_name);
    assert.deepEqual(connected(), ['acme/widget']);
    // One GitHub account install is shared by every project linked to it: the other repos stay out.
    syncRepos(app.db, ws.id, '123', [
      { full_name: 'acme/widget', name: 'widget', default_branch: 'main' },
      { full_name: 'acme/other', name: 'other', default_branch: 'main' },
    ]);
    assert.deepEqual(connected(), ['acme/widget']);
    assert.deepEqual(app.db.prepare('SELECT key FROM workspace_repos WHERE workspace_id = ?').all(ws.id).map((r) => r.key), ['github.com/acme/widget']);

    const available = await (await fetch(`${base}/api/v1/workspaces/${ws.slug}/github/available`, { headers: { cookie } })).json();
    assert.equal(available.project_repo, 'acme/widget');
    assert.deepEqual(available.repos.map((r) => r.full_name), ['acme/widget']);
    const notGranted = await fetch(`${base}/api/v1/workspaces/${ws.slug}/github/repo`, {
      method: 'PUT',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ full_name: 'acme/nope' }),
    });
    assert.equal(notGranted.status, 404);
    const before = app.db.prepare('SELECT sweep, auto_fix FROM github_repos WHERE workspace_id = ?').get(ws.id);
    const same = await fetch(`${base}/api/v1/workspaces/${ws.slug}/github/repo`, {
      method: 'PUT',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ full_name: 'acme/widget' }),
    });
    assert.equal(same.status, 200);
    assert.equal((await same.json()).project_repo, 'acme/widget');
    assert.deepEqual({ ...app.db.prepare('SELECT sweep, auto_fix FROM github_repos WHERE workspace_id = ?').get(ws.id) }, { ...before }, 'picking the same repo keeps its switches');

    // One memory place: memories tagged with other repo names hang off the project's repo node.
    const user = app.db.prepare('SELECT * FROM users LIMIT 1').get();
    const cliNote = createLearning(app.db, ws.id, user, { title: 'Widget CLI note', body: 'Saved from the CLI.', kind: 'learning', source: 'test', repo: 'github.com/acme/widget' });
    const strayNote = createLearning(app.db, ws.id, user, { title: 'Stray note', body: 'Tagged with an old repo name.', kind: 'learning', source: 'test', repo: 'scratch-tools' });
    const graph = await (await fetch(`${base}/api/v1/graph?workspace=${ws.slug}`, { headers: { cookie } })).json();
    const repoNodes = graph.nodes.filter((n) => n.type === 'repo');
    assert.deepEqual(repoNodes.map((n) => [n.id, n.label, n.meta.github]), [[`repo:${ws.id}:widget`, 'acme/widget', true]]);
    for (const note of [cliNote, strayNote]) {
      assert.ok(graph.edges.some((e) => e.type === 'in_repo' && e.source === `repo:${ws.id}:widget` && e.target.endsWith(note.id)), note.title);
    }
  });

  it('skips a file the model fails on instead of stalling the sweep on it, but stops when the gateway is down', async () => {
    const repo = 'acme/stall';
    app.db
      .prepare("INSERT INTO github_repos (workspace_id, full_name, installation_id, default_branch, enabled, review_prs, sweep, created_at) VALUES (?, ?, '123', 'main', 1, 0, 1, ?)")
      .run(ws.id, repo, new Date().toISOString());
    const row = () => app.db.prepare('SELECT * FROM github_repos WHERE workspace_id = ? AND full_name = ?').get(ws.id, repo);
    const sweeper = (fetchImpl) =>
      createGitHubReviewer(app.db, app.config, {
        client: {
          getTree: async () => [
            { type: 'blob', path: 'src/a.js', size: 40 },
            { type: 'blob', path: 'src/b.js', size: 40 },
          ],
          getFile: async (i, r, path) => ({ path, size: 20, sha: 's', text: `export const ${path.slice(4, 5)} = 1;` }),
          listIssues: async () => [],
        },
        publish: () => {},
        fetchImpl,
      });
    const wsRow = app.db.prepare('SELECT id, slug, name FROM workspaces WHERE id = ?').get(ws.id);
    try {
      // The gateway is down: nothing is marked as swept, the next pass tries the same files.
      const down = sweeper(async (url) => {
        if (String(url).includes('/embeddings')) throw new Error('no embeddings');
        throw new Error('connect ECONNREFUSED');
      });
      await assert.rejects(down.sweepRepo(wsRow, row()), /All local chat endpoints failed/);
      assert.equal(row().last_sweep_path, '');
      assert.equal(row().last_sweep_at, null);

      // The model cannot answer for a.js (prose twice), but b.js still gets audited and the sweep completes.
      const fine = sweeper(async (url, init) => {
        if (String(url).includes('/embeddings')) throw new Error('no embeddings');
        const text = JSON.stringify(JSON.parse(init.body).messages);
        const content = text.includes('File src/a.js') ? 'I would need to read more files first.' : '{"summary":"ok","findings":[]}';
        return json({ choices: [{ message: { content } }] });
      });
      const out = await fine.sweepRepo(wsRow, row());
      assert.equal(out.swept, 2);
      assert.equal(out.errors.length, 1);
      assert.match(out.errors[0], /^src\/a\.js: Local model did not return JSON/);
      assert.equal(row().last_sweep_path, 'src/b.js');
      assert.ok(row().last_sweep_at, 'the sweep is recorded as done, so the ranking moves on');
    } finally {
      app.db.prepare('DELETE FROM github_repos WHERE workspace_id = ? AND full_name = ?').run(ws.id, repo);
    }
  });

  it('does not file the same problem again in other words', async () => {
    const code = "import { describe, it, before, after } from 'node:test';";
    const filed = (over = {}) => ({
      state: 'open',
      title: '[local AI] Remove unused `before` and `after` imports',
      body: `🤖 hint\n\n**CLEANUP** in \`tests/a.test.js:1\`\n\n\`${code}\` only uses two of them.`,
      ...over,
    });
    const found = { kind: 'cleanup', path: 'tests/a.test.js', line: 1, title: 'Unused test imports: before and after' };
    const text = `${code}\nrun();`;
    assert.equal(alreadyReported([filed()], found, text), true, 'same line, other words');
    assert.equal(alreadyReported([filed({ state: 'closed' })], found, text), true, 'closed, and the code is still there');
    assert.equal(alreadyReported([filed()], { ...found, line: 3 }, `// new\n\n${text}`), true, 'the code moved');
    assert.equal(alreadyReported([filed({ state: 'closed' })], found, 'import { other, names } from "x";'), false, 'closed and fixed: this is a new problem');
    assert.equal(alreadyReported([filed()], { ...found, kind: 'bug' }, text), false, 'a bug is not hidden by a cleanup');
    assert.equal(alreadyReported([filed()], { ...found, path: 'tests/b.test.js' }, text), false);
    assert.equal(alreadyReported([filed()], { ...found, line: 2 }, text), false);

    const created = [];
    const sweep = async (existing, repo) => {
      const reviewer = createGitHubReviewer(app.db, { ...app.config, web: { enabled: false } }, {
        client: {
          getTree: async () => [{ type: 'blob', path: 'tests/a.test.js', size: 200 }],
          getFile: async (i, r, path) => ({ path, size: 60, sha: 's', text }),
          listIssues: async () => existing,
          createIssue: async (i, r, issue) => created.push(issue) && { html_url: 'https://github.test/acme/dup/issues/1' },
        },
        publish: () => {},
        fetchImpl: async (url) => {
          if (String(url).includes('/embeddings')) throw new Error('no embeddings');
          return json({ choices: [{ message: { content: JSON.stringify({ summary: 'one', findings: [{ ...found, scope: 'local', severity: 'low', body: 'Never used.', confidence: 0.95 }] }) } }] });
        },
      });
      const wsRow = app.db.prepare('SELECT id, slug, name FROM workspaces WHERE id = ?').get(ws.id);
      return reviewer.sweepRepo(wsRow, { full_name: repo, installation_id: '123', default_branch: 'main', sweep: 1, last_sweep_path: '' });
    };
    assert.equal((await sweep([filed()], 'acme/dup')).opened, 0);
    assert.equal(created.length, 0);
    // Matched on the title alone: the body says nothing about where the problem is.
    for (const [i, tag] of ['[local AI]', '[Trail AI]'].entries()) {
      assert.equal((await sweep([{ state: 'open', title: `${tag} ${found.title}`, body: '' }], `acme/tag-${i}`)).opened, 0, `${tag} issues still count as filed`);
    }
    assert.equal((await sweep([], 'acme/fresh')).opened, 1, 'a new problem is still filed');
  });

  it('lets a sweep suggest a current, better way only with a web source it really saw', async () => {
    const sweepOnce = async (web) => {
      const created = [];
      let turn = 0;
      const cfg = { ...app.config, web: web ? { enabled: true, searchUrl: 'https://search.test', engines: 'duckduckgo', maxResearchIssuesPerDay: 1 } : { enabled: false } };
      const reviewer = createGitHubReviewer(app.db, cfg, {
        client: {
          getTree: async () => [{ type: 'blob', path: 'src/http.js', size: 200 }],
          getFile: async (i, r, path) => ({ path, size: 60, sha: 's', text: "import fetch from 'node-fetch';\nexport const get = (u) => fetch(u);" }),
          listIssues: async () => [],
          createIssue: async (i, r, issue) => {
            created.push(issue);
            return { html_url: `https://github.test/acme/sweep-web/issues/${created.length}` };
          },
        },
        publish: () => {},
        fetchImpl: async (url, init = {}) => {
          const u = String(url);
          if (u.startsWith('https://search.test/')) return json({ results: [{ title: 'Node fetch', url: 'https://nodejs.org/api/globals.html#fetch', content: 'built in' }] });
          if (u.includes('/embeddings')) throw new Error('no embeddings');
          turn += 1;
          if (web && turn === 1) return json({ choices: [{ message: { content: '', tool_calls: [{ id: 'w', type: 'function', function: { name: 'search_web', arguments: '{"query":"node built-in fetch"}' } }] } }] });
          return json({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    summary: 'one',
                    findings: [
                      { kind: 'improvement', path: 'src/http.js', line: 1, severity: 'low', title: 'Use the built-in fetch instead of node-fetch', body: 'Node 18+ has fetch.', confidence: 0.95, sources: ['https://nodejs.org/api/globals.html#fetch'] },
                      { kind: 'improvement', path: 'src/http.js', line: 2, severity: 'low', title: 'Switch to a made-up client', body: 'Trust me.', confidence: 0.99, sources: ['https://invented.example/post'] },
                    ],
                  }),
                },
              },
            ],
          });
        },
      });
      const wsRow = app.db.prepare('SELECT id, slug, name FROM workspaces WHERE id = ?').get(ws.id);
      const out = await reviewer.sweepRepo(wsRow, { full_name: `acme/sweep-web-${web}`, installation_id: '123', default_branch: 'main', sweep: 1, last_sweep_path: '' });
      return { out, created };
    };
    const on = await sweepOnce(true);
    assert.equal(on.out.found, 1, 'the finding with an invented source is dropped');
    assert.equal(on.created.length, 1);
    assert.deepEqual(on.created[0].labels, ['trail-local-ai', 'improvement']);
    assert.match(on.created[0].body, /\*\*IMPROVEMENT\*\*[\s\S]*### Sources\n- https:\/\/nodejs\.org/);
    const off = await sweepOnce(false);
    assert.equal(off.out.found, 0, 'without web search there are no improvement findings');
    assert.equal(off.created.length, 0);
  });

  it('researches better ways on the web and opens an improvement issue only with a source it really saw', async () => {
    const created = [];
    const searched = [];
    let turn = 0;
    const webConfig = { ...app.config, web: { enabled: true, searchUrl: 'https://search.test', engines: 'duckduckgo', researchIntervalMs: 86_400_000, maxResearchIssuesPerDay: 1 } };
    const reviewer = createGitHubReviewer(app.db, webConfig, {
      client: {
        getTree: async () => [
          { type: 'blob', path: 'package.json', size: 200 },
          { type: 'blob', path: 'src/http.js', size: 300 },
        ],
        getFile: async (i, r, path) => ({ path, size: 50, sha: 's', text: path === 'package.json' ? '{"dependencies":{"node-fetch":"^2.6.0"}}' : 'import fetch from "node-fetch";' }),
        listIssues: async () => [],
        createIssue: async (i, r, issue) => {
          created.push(issue);
          return { html_url: `https://github.test/acme/widget/issues/${90 + created.length}` };
        },
      },
      publish: () => {},
      fetchImpl: async (url, init = {}) => {
        const u = String(url);
        if (u.startsWith('https://search.test/')) {
          searched.push(new URL(u).searchParams.get('q'));
          return json({ results: [{ title: 'Node fetch', url: 'https://nodejs.org/api/globals.html#fetch', content: 'fetch is built in' }] });
        }
        if (u.includes('/embeddings')) throw new Error('no embeddings');
        turn += 1;
        const body = JSON.parse(init.body);
        assert.ok(body.tools.some((t) => t.function.name === 'search_web'), 'the model gets the web tools');
        if (turn === 1) return json({ choices: [{ message: { content: '', tool_calls: [{ id: 'w1', type: 'function', function: { name: 'search_web', arguments: '{"query":"node-fetch built-in fetch node 18"}' } }] } }] });
        return json({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  summary: 'checked package.json',
                  findings: [
                    { title: 'Replace node-fetch with the built-in fetch', body: 'Node 18+ has fetch built in.', path: 'package.json', confidence: 0.95, sources: ['https://nodejs.org/api/globals.html#fetch'] },
                    { title: 'Switch to a made-up library', body: 'Trust me.', path: 'package.json', confidence: 0.99, sources: ['https://invented.example/blog'] },
                  ],
                }),
              },
            },
          ],
        });
      },
    });
    const repoRow = { full_name: 'acme/research', installation_id: '123', default_branch: 'main', sweep: 1, last_research_path: '' };
    const wsRow = app.db.prepare('SELECT id, slug, name FROM workspaces WHERE id = ?').get(ws.id);
    const result = await reviewer.researchRepo(wsRow, repoRow);
    assert.equal(result.topic, 'package.json', 'dependency files come first');
    assert.deepEqual(searched, ['node-fetch built-in fetch node 18']);
    assert.equal(result.found, 1, 'a finding citing a page the tools never returned is dropped');
    assert.equal(created.length, 1);
    assert.equal(created[0].title, '[Trail AI] Replace node-fetch with the built-in fetch');
    assert.deepEqual(created[0].labels, ['trail-local-ai', 'improvement']);
    assert.match(created[0].body, /\*\*IMPROVEMENT\*\*/);
    assert.match(created[0].body, /### Sources\n- https:\/\/nodejs\.org\/api\/globals\.html#fetch/);
  });

  it('counts the issues the AI may solve for the ranking, and allows more fixes for a busy repo', async () => {
    const mine = (n, extra = []) => ({ number: 100 + n, title: `[local AI] Ranked issue ${n}`, body: `body ${n}`, state: 'open', labels: [{ name: 'trail-local-ai' }, ...extra] });
    const listed = [1, 2, 3, 4, 5].map((n) => mine(n)).concat(mine(6, [{ name: 'needs-human' }]));
    const reviewer = createGitHubReviewer(app.db, app.config, {
      client: { listIssues: async (i, r, { labels }) => (labels ? listed : []) },
      fetchImpl: async () => {
        throw new Error('no model calls while ranking');
      },
    });
    const wsRow = app.db.prepare('SELECT id, slug, name FROM workspaces WHERE id = ?').get(ws.id);
    const [widget] = (await reviewer.signals(wsRow)).filter((r) => r.repo === 'acme/widget');
    assert.equal(widget.fix.enabled, true);
    assert.equal(widget.fix.open, 5, 'the issue handed to a person is not counted');
    assert.equal(widget.fix.base, 2);
    assert.equal(widget.sweep.enabled, true);
  });

  it('a scheduled pass gives the project its one best task and lists what is up next', async () => {
    // No open issues; a repo that was never swept is due for one.
    fixIssuesOpen = false;
    app.db.prepare("UPDATE github_repos SET last_sweep_at = NULL WHERE full_name = 'acme/widget'").run();
    app.db.prepare('DELETE FROM project_ai_tasks WHERE workspace_id = ?').run(ws.id);
    let result;
    for (let i = 0; i < 50 && !result; i += 1) {
      const r = await app.improvements.runOnce({ embeddings: false, curation: false, ranked: true });
      if (!r.skipped) result = r;
      else await new Promise((done) => setTimeout(done, 20));
    }
    assert.ok(result, 'worker stayed busy');
    assert.deepEqual(result.ranked.ran, [{ workspace: ws.slug, task: 'sweep', repo: 'acme/widget' }]);
    assert.equal(result.ranked.issuesLeft, false, 'no issues: the normal interval holds');
    const sweepPrompt = chats.map((c) => c.messages[0].content).findLast((t) => t.includes('You audit files'));
    assert.match(sweepPrompt, /Team instructions: Keep the public API stable\./, 'a scheduled sweep gets the AI brief');
    assert.ok(app.db.prepare("SELECT 1 FROM project_ai_tasks WHERE workspace_id = ? AND task = 'sweep'").get(ws.id));
    const plan = app.db.prepare("SELECT summary FROM memory_events WHERE workspace_id = ? AND tool = 'ai_plan' ORDER BY rowid DESC").get(ws.id);
    assert.equal(plan.summary, 'Improving GitHub code in acme/widget — never swept');
    // Up next is worked out again after the pass: the sweep just ran.
    const row = app.improvements.status().queue.find((q) => q.slug === ws.slug);
    assert.equal(row.rank, null);
    assert.ok(row.why);
    assert.ok(Array.isArray(row.next));
    const status = await (await fetch(`${base}/api/v1/ai/status`, { headers: { cookie } })).json();
    assert.ok(status.worker.queue.some((q) => q.slug === ws.slug));
  });

  describe('@AI-vall requests', () => {
    const hook = async (event, payload) => {
      const body = JSON.stringify({ installation: { id: 123 }, repository: { full_name: 'acme/widget' }, ...payload });
      const sig = `sha256=${createHmac('sha256', 'whsec-test').update(body).digest('hex')}`;
      return fetch(`${base}/api/github/webhook`, { method: 'POST', headers: { 'x-github-event': event, 'x-hub-signature-256': sig }, body });
    };
    const comment = (number, text, { association = 'OWNER', login = 'niklas', type = 'User', pull = false, id = 501 } = {}) => ({
      action: 'created',
      issue: { number, ...(pull ? { pull_request: { url: 'x' } } : {}) },
      comment: { id, body: text, author_association: association, user: { login, type } },
    });
    const settled = async (number) => {
      for (let i = 0; i < 200; i += 1) {
        const row = app.db.prepare('SELECT * FROM ai_requests WHERE repo = ? AND number = ? ORDER BY created_at DESC').get('acme/widget', number);
        if (row && !['queued', 'working'].includes(row.status)) return row;
        await new Promise((r) => setTimeout(r, 25));
      }
      throw new Error(`request #${number} never finished`);
    };

    it('only listens to the repo team, never to bots or strangers', async () => {
      const config = { github: { summon: '@AI-vall', appSlug: 'trail-local-ai' } };
      assert.ok(summonFrom(config, 'issue_comment', { ...comment(5, 'hey @ai-vall can you look?'), repository: { full_name: 'a/b' } }));
      assert.ok(summonFrom(config, 'issue_comment', { ...comment(5, '@trail-local-ai[bot] please'), repository: { full_name: 'a/b' } }));
      assert.equal(summonFrom(config, 'issue_comment', { ...comment(5, 'mail@AI-vall.se or @AI-valley'), repository: { full_name: 'a/b' } }), null);
      assert.equal(summonFrom(config, 'issue_comment', { ...comment(5, '@AI-vall', { association: 'NONE' }), repository: { full_name: 'a/b' } }), null);
      assert.equal(summonFrom(config, 'issue_comment', { ...comment(5, '@AI-vall', { type: 'Bot', login: 'x[bot]' }), repository: { full_name: 'a/b' } }), null);
      const stranger = await hook('issue_comment', comment(12, '@AI-vall fix this now', { association: 'NONE' }));
      assert.equal(stranger.status, 200);
      assert.equal(app.db.prepare('SELECT COUNT(*) AS c FROM ai_requests').get().c, 0);
    });

    it('puts a request first in up next and answers with eyes at once', async () => {
      const seen = [];
      const worker = createImprovementWorker(app.db, app.config, {
        fetchImpl,
        githubClient: { addReaction: async (i, repo, target) => seen.push({ repo, ...target }) },
      });
      assert.equal(await worker.summon({ repo: 'acme/widget', number: 77, request: '@AI-vall look at this', by: 'niklas', commentId: '9' }), 1);
      const [first] = worker.status().queue;
      assert.deepEqual([first.rank, first.star, first.intent, first.why], [1, true, 'Solving GitHub issue', 'asked by @niklas on #77']);
      assert.deepEqual(seen, [{ repo: 'acme/widget', number: 77, commentId: '9' }]);
      app.db.prepare('DELETE FROM ai_requests WHERE number = 77').run();
    });

    it('solves an issue it is asked to at once, past the daily limit, with the request in the prompt', async () => {
      fixIssuesOpen = true;
      const prsBefore = prs.length;
      // The daily limit is used up: only a request may still open a fix PR.
      for (let i = 0; i < 3; i += 1) {
        app.db
          .prepare(
            "INSERT INTO github_findings (id, workspace_id, repo, kind, ref, status, source_hash, created_at, updated_at) VALUES (?, ?, 'acme/widget', 'issue_fix', 'x', 'posted', ?, ?, ?)",
          )
          .run(`limit-${i}`, ws.id, `limit-hash-${i}`, new Date().toISOString(), new Date().toISOString());
      }
      const res = await hook('issue_comment', comment(12, '@AI-vall please bind the id as a parameter', { id: 601 }));
      assert.equal(res.status, 202);
      assert.equal((await res.json()).queued, 1);
      const row = await settled(12);
      assert.equal(row.status, 'done');
      assert.equal(row.requested_by, 'niklas');
      assert.ok(reactions.some((r) => r.commentId === '601' && r.content === 'eyes'));
      assert.equal(prs.length, prsBefore + 1);
      assert.match(prs.at(-1).body, /Fixes #12/);
      const asked = chats.find((c) => c.messages.some((m) => String(m.content).includes('Request from @niklas: @AI-vall please bind the id')));
      assert.ok(asked);
      assert.match(asked.messages[0].content, /Team instructions: Keep the public API stable\./, 'a request gets the AI brief');
    });

    it('pushes a requested change to its own PR, and only suggests it on a person\'s PR', async () => {
      pulls.set(30, { number: 30, state: 'open', title: 'Fix #12', body: '', head: { ref: 'trail-local-ai/issue-12-abc', sha: 'h30', repo: { full_name: 'acme/widget' } }, html_url: 'https://github.test/acme/widget/pull/30' });
      pulls.set(31, { number: 31, state: 'open', title: 'Feature', body: '', head: { ref: 'feature/x', sha: 'h31', repo: { full_name: 'acme/widget' } }, html_url: 'https://github.test/acme/widget/pull/31' });
      const writesBefore = writes.length;
      await hook('issue_comment', comment(30, '@AI-vall bind the id here too', { pull: true, id: 701 }));
      const own = await settled(30);
      assert.equal(own.kind, 'pull');
      assert.equal(own.status, 'done');
      assert.equal(writes.length, writesBefore + 1);
      assert.equal(writes.at(-1).branch, 'trail-local-ai/issue-12-abc');
      assert.match(prComments.filter((c) => c.number === 30).at(-1).body, /pushed the change/);

      await hook('issue_comment', comment(31, '@AI-vall bind the id here too', { pull: true, id: 702 }));
      const theirs = await settled(31);
      assert.equal(theirs.status, 'done');
      assert.equal(writes.length, writesBefore + 1, 'never pushes to a branch it did not open');
      assert.match(prComments.filter((c) => c.number === 31).at(-1).body, /```diff/);
    });
  });
});

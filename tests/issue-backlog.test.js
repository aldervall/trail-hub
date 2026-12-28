import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../src/db.js';
import { createGitHubReviewer } from '../src/github-review.js';
import { createLearning } from '../src/memory.js';

const json = (data) => new Response(JSON.stringify(data), { status: 200, headers: { 'content-type': 'application/json' } });
const RULE = 'Never gate lobby or game flow behind a single host role';
const FILE = 'const room = lobby.game;\n';
const FIX = { summary: 'Fixed.', can_fix: true, confidence: 0.95, patches: [{ path: 'src/room.js', edits: [{ find: 'lobby.game;', replace: 'lobby.game || null;' }] }] };
const NO = { summary: 's', can_fix: false, confidence: 0.1, handoff_reason: 'too hard', patches: [] };
const issue = (number, body = 'b') => ({ number, title: `Bug ${number}`, body, state: 'open', assignees: [], labels: [{ name: 'trail-local-ai' }] });

/** One project with the real rule that stopped the fixes in Small Hours. */
function lab({ issues, fix = FIX, verdict = null }) {
  const db = openDatabase(':memory:');
  const now = new Date().toISOString();
  db.prepare("INSERT INTO teams (id, slug, name, created_at) VALUES ('t', 't', 'T', ?)").run(now);
  db.prepare("INSERT INTO workspaces (id, team_id, slug, name, created_at, updated_at) VALUES ('w', 't', 'games', 'Games', ?, ?)").run(now, now);
  createLearning(db, 'w', { id: null, display_name: 't' }, { kind: 'rule', title: RULE, body: 'Lobby entry must not require a role. Avoid forcing one player to run the game.', status: 'active', scope: 'team', always_follow: true });
  const seen = { asked: [], tried: [], comments: [], assigned: [], pulls: [] };
  const reviewer = createGitHubReviewer(db, {
    github: { enabled: true, maxFixesPerDay: 10, maxFixesPerPass: 20, mention: '@niklas' },
    web: {},
    publicUrl: 'http://hub.test',
    ai: { localChat: { primary: { baseUrl: 'http://chat.test/v1', model: 'm' }, peers: [], timeoutMs: 2000, stream: false }, embeddings: { enabled: false } },
  }, {
    client: {
      listIssues: async () => issues,
      getIssue: async (i, r, n) => seen.tried.push(n) && issues.find((x) => x.number === n),
      getFile: async (i, r, path) => ({ path, sha: 'f', size: FILE.length, text: FILE }),
      getRef: async (i, r, ref) => (ref === 'main' ? { object: { sha: 'basesha' } } : null),
      createRef: async () => ({}),
      putFile: async () => ({}),
      deleteBranch: async () => ({}),
      createPull: async (i, r, p) => seen.pulls.push(p) && { number: 900, html_url: 'https://github.test/pull/900' },
      createIssueComment: async (i, r, n, body) => seen.comments.push(body) && { html_url: 'c' },
      addAssignee: async (i, r, n) => seen.assigned.push(n),
    },
    fetchImpl: async (url, init) => {
      if (!String(url).includes('chat.test')) throw new Error('offline');
      const text = JSON.parse(init.body).messages.map((m) => m.content).join('\n');
      const rules = text.includes('You check one code change against team rules');
      if (rules) seen.asked.push(text);
      return json({ choices: [{ message: { content: JSON.stringify(rules ? verdict : fix) } }] });
    },
  });
  const ws = { id: 'w', slug: 'games', name: 'Games' };
  const repo = { full_name: 'acme/games', installation_id: '1', default_branch: 'main', auto_fix: 1 };
  return { db, seen, run: () => reviewer.fixIssues(ws, repo), rows: () => db.prepare("SELECT status FROM github_findings WHERE kind = 'issue_fix'").all().map((r) => r.status) };
}

describe('a long list of issues', () => {
  it('a fix that only shares words with a team rule goes through', async () => {
    const x = lab({ issues: [issue(1)], verdict: { rules: [{ number: 1, breaks: false, why: '' }] } });
    const r = await x.run();
    assert.deepEqual([r.prs, r.handoffs, r.errors], [1, 0, []]);
    assert.equal(x.seen.asked.length, 1);
    assert.match(x.seen.asked[0], new RegExp(RULE));
    assert.match(x.seen.asked[0], /\+const room = lobby\.game \|\| null;/);
  });

  it('a fix that really breaks a rule is refused, with the reason', async () => {
    const x = lab({ issues: [issue(1)], verdict: { rules: [{ number: 1, breaks: true, why: 'only the host can start' }] } });
    const r = await x.run();
    assert.deepEqual([r.prs, r.handoffs, x.seen.pulls.length], [0, 1, 0]);
    assert.match(x.seen.comments[0], /would break team rules: Never gate lobby .* \(only the host can start\)/);
  });

  for (const [name, verdict] of [['no verdict', { rules: [] }], ['a "yes" without a reason', { rules: [{ number: 1, breaks: true, why: '' }] }], ['a verdict on another rule', { rules: [{ number: 2, breaks: false, why: '' }] }]]) {
    it(`${name} is not a "no": nothing is opened, and it is tried again`, async () => {
      const x = lab({ issues: [issue(1)], verdict });
      const r = await x.run();
      assert.deepEqual([r.prs, r.handoffs, r.errors.length, x.seen.comments.length], [0, 0, 1, 0]);
      assert.match(r.errors[0], /did not return a clear answer/);
      assert.deepEqual(x.rows(), []);
    });
  }

  it('goes on after five handoffs, and then mentions and assigns nobody', async () => {
    const x = lab({ issues: Array.from({ length: 7 }, (_, i) => issue(i + 1)), fix: NO });
    const r = await x.run();
    assert.equal(r.handoffs, 7);
    assert.deepEqual(x.seen.comments.map((c) => /@acme|@niklas/.test(c)), [true, true, true, true, true, false, false]);
    assert.match(x.seen.comments[6], /^I could not safely solve this issue: too hard/);
    assert.deepEqual(x.seen.assigned, [1, 2, 3, 4, 5]);
  });

  it('takes the most serious first, then the oldest', async () => {
    const said = (word) => `🤖 header\n\n**${word}** in \`a.js:1\`\n\ntext`;
    const x = lab({ issues: [issue(9, said('LOW')), issue(8, said('HIGH')), issue(7, said('MEDIUM')), issue(6, said('CLEANUP')), issue(5, said('HIGH'))], fix: NO });
    await x.run();
    assert.deepEqual(x.seen.tried, [5, 8, 7, 6, 9]);
  });
});

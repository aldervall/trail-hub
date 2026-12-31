import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../src/db.js';
import { loadConfig } from '../src/config.js';
import { createApp } from '../src/server.js';
import { createGitHubReviewer } from '../src/github-review.js';
import { rankProject } from '../src/ai-priority.js';
import { assessReadme, badgesFor, bannerSvg, brokenLinks, composeReadme, linksOf, lostFacts, mapLinks, missingFor, readSections, unbackedFacts } from '../src/readme.js';

const OLD = `# widget

Small server that counts things.

## Reference

Set \`WIDGET_PORT\` to 8080. See [the notes](docs/notes.md) and [License](#license).

### Deep detail

Runs on 10.1.2.3.

\`\`\`bash
# not a heading
## nor this
npm start
\`\`\`

## Install

\`\`\`bash
npm install
npm start
\`\`\`

More in [Deep detail](#deep-detail).

## License

MIT
`;
const PATHS = ['README.md', 'package.json', 'docs/notes.md', 'src/index.js', 'Dockerfile', '.github/workflows/test.yml'];
const PKG = '{"name":"widget","scripts":{"start":"node src/index.js"}}';
const ctx = (over = {}) => ({ repo: 'acme/widget', paths: PATHS, corpus: PKG, scripts: ['start'], badges: badgesFor({ repo: 'acme/widget', paths: PATHS }), picture: { light: 'l.svg', dark: 'd.svg' }, banner: true, ...over });
const MOVE = { action: 'move', source_ids: [1], title: 'Reference', content: 'All settings in one place.', doc: 'docs/reference.md' };

describe('README rules', () => {
  it('scores what a visitor needs, in English and Swedish', () => {
    assert.equal(assessReadme('').score < 30, true);
    const plain = assessReadme(OLD, { paths: PATHS });
    const failed = plain.checks.filter((c) => !c.ok).map((c) => c.id);
    assert.deepEqual(failed, ['picture', 'badges', 'usage', 'help']);
    const sv = assessReadme('# x\n\nRäknar saker åt hela gruppen.\n\n## Snabbstart\n\n```bash\nnpm start\n```\n\n## Funktioner\n\nRäknar.\n\n## Bidra\n\nSkriv.\n\n## Licens\n\nMIT\n');
    assert.deepEqual(sv.checks.filter((c) => !c.ok).map((c) => c.id), ['picture', 'badges']);
  });

  it('moves a section word for word and mends every link to and from it', () => {
    const { readme, files, notes } = composeReadme(OLD, { sections: [{ action: 'keep', source_ids: [2], title: 'Install' }, MOVE, { action: 'keep', source_ids: [3], title: 'License' }] }, ctx());
    assert.deepEqual(notes.moved, [{ title: 'Reference', doc: 'docs/reference.md' }]);
    assert.ok(readme.indexOf('## Install') < readme.indexOf('## Reference'));
    assert.match(readme, /\[Deep detail\]\(docs\/reference\.md#deep-detail\)/);
    const [doc] = files;
    assert.match(doc.content, /^# Reference\n/);
    assert.match(doc.content, /^## Deep detail$/m);
    assert.match(doc.content, /# not a heading\n## nor this\nnpm start/, 'code is not touched');
    assert.match(doc.content, /\]\(\.\.\/docs\/notes\.md\) and \[License\]\(\.\.\/README\.md#license\)/);
    const all = [...PATHS, 'l.svg', 'd.svg', doc.path];
    assert.deepEqual(brokenLinks(readme, all), []);
    assert.deepEqual(brokenLinks(doc.content, all, doc.path), []);
    assert.match(readme, /prefers-color-scheme: dark/);
  });

  it('measures the description as a whole line, inline code included', () => {
    const described = (md) => assessReadme(md).checks.find((c) => c.id === 'description').ok;
    assert.equal(described('# X\n\nRuns `npm` and `pip` audits.'), true);
    assert.equal(described('# X\n\nRuns `x <name>` for you.'), true, 'a tag in inline code does not split the line');
    const long = `Runs \`npm\` audits for every package you have, ${'and then some more '.repeat(6)}with \`pip\` too.`;
    assert.ok(long.length > 120);
    assert.equal(described(`# X\n\n${long}`), false);
    assert.equal(described('# X\n\n```\nRuns all the audits for you.\n```'), false, 'a fenced block is not a description');
  });

  it('finds a link with inline code in its label', () => {
    assert.deepEqual(linksOf('See [`a.js`](src/a.js)'), ['src/a.js']);
    assert.deepEqual(linksOf('See [`a` and `b`](src/a.js "Title") or [c](src/c.js)').sort(), ['src/a.js', 'src/c.js']);
  });

  it('rewrites a link with inline code in its label once, and leaves code alone', () => {
    const md = 'See [the `a` file](src/a.js) and `[x](y)`.';
    assert.equal(mapLinks(md, (url) => `../${url}`), 'See [the `a` file](../src/a.js) and `[x](y)`.');
  });

  it('does not take the first word of a footnote for a link', () => {
    assert.deepEqual(brokenLinks('Text[^1]\n\n[^1]: See the docs', ['README.md']), []);
    assert.deepEqual(linksOf('Text[^1]\n\n[^1]: See [the docs](docs/a.md)'), ['docs/a.md']);
    assert.deepEqual(brokenLinks('Text[^1]\n\n[^1]: [gone](docs/gone.md)', ['README.md']), ['docs/gone.md']);
  });

  it('rewrites a link definition but not a footnote', () => {
    const md = 'Text[^1] and [a][ref]\n\n[^1]: See the docs\n\n[ref]: docs/a.md';
    assert.equal(mapLinks(md, (url) => `../${url}`), 'Text[^1] and [a][ref]\n\n[^1]: See the docs\n\n[ref]: ../docs/a.md');
  });

  it('reports a missing file linked with a code label', () => {
    assert.deepEqual(brokenLinks('See [`src/gone.js`](src/gone.js)', []), ['src/gone.js']);
    assert.deepEqual(brokenLinks('See [`src/index.js`](src/index.js)', PATHS), []);
  });

  it('reads on after a one-line ```code``` span', () => {
    const md = '# x\n\n```npm install```\n\n## Usage\n\n[x](missing.md)\n';
    assert.deepEqual(readSections(md).map((s) => s.title), ['', 'Usage']);
    assert.deepEqual(brokenLinks(md, []), ['missing.md']);
  });

  it('still treats fenced blocks as code, with and without a language', () => {
    for (const [open, close] of [['```', '```'], ['```bash', '```'], ['````md', '````'], ['~~~', '~~~']]) {
      const md = `# x\n\n${open}\n## Not a heading\n[x](missing.md)\n${close}\n\n## Usage\n`;
      assert.deepEqual(readSections(md).map((s) => s.title), ['', 'Usage'], open);
      assert.deepEqual(brokenLinks(md, []), [], open);
    }
  });

  it('keeps a section the plan forgot, before the license', () => {
    const { readme } = composeReadme(OLD, { sections: [{ action: 'keep', source_ids: [3], title: 'License' }] }, ctx());
    assert.ok(readme.includes('WIDGET_PORT') && readme.includes('npm install'));
    assert.ok(readme.indexOf('## Install') < readme.indexOf('## License'));
  });

  it('refuses a rewrite that loses or invents something, and keeps the old text', () => {
    const rewrite = (content) => composeReadme(OLD, { sections: [{ action: 'rewrite', source_ids: [2], title: 'Quick start', content }] }, ctx());
    const code = (s) => `\`\`\`bash\n${s}\n\`\`\``;
    const good = `Two commands and it runs:\n\n${code('npm install\nnpm start')}\n\nMore in [Deep detail](#deep-detail).`;
    assert.match(rewrite(good).readme, /## Quick start\n\nTwo commands/);
    for (const bad of [good.replace('npm install\n', ''), good.replace('npm start', 'npm start\nnpm run magic'), `${good} Set \`WIDGET_SPEED\`.`, `${good} It is 40x faster.`, `${good} See https://evil.example.`, `${good} <iframe src="x"></iframe>`, `${good} ![x](https://t.example/x.png)`]) {
      const r = rewrite(bad);
      assert.equal(r.notes.refused.length, 1, bad);
      assert.match(r.readme, /## Install\n\n```bash\nnpm install\nnpm start/);
    }
  });

  it('adds a new section only from what the repo backs up', () => {
    const add = (content) => composeReadme(OLD, { sections: [{ action: 'new', source_ids: [], title: 'Try it', content }] }, ctx()).notes;
    assert.deepEqual(add('Run `npm start`, or read `src/index.js`.').added, ['Try it']);
    assert.equal(add('Run `npm run deploy`.').refused.length, 1);
    assert.equal(add('Use `API_KEY=sk_live_abcdefghijklmnopqrstuv`.').refused.length, 1);
    assert.deepEqual(unbackedFacts('git: `git clone https://github.com/acme/widget.git`', { repo: 'acme/widget', paths: new Set(), corpus: '', scripts: new Set() }), []);
    assert.ok(lostFacts('Port 8080 and `X`', 'Port and `X`, whatever').includes('8080'));
  });

  it('counts a number as kept only when it stands on its own', () => {
    assert.ok(lostFacts('Listens on port 80.', 'Listens on port 8080.').includes('80'));
    assert.deepEqual(lostFacts('Listens on port 8080.', 'Listens on port `8080`.'), []);
  });

  it('accepts cd with a trailing slash, but only into a folder that exists', () => {
    const facts = { repo: 'acme/widget', paths: new Set(PATHS), corpus: '', scripts: new Set() };
    const cd = (dir) => unbackedFacts(['```bash', `cd ${dir}`, '```'].join('\n'), facts);
    for (const dir of ['docs', 'docs/', 'widget', 'widget/']) assert.deepEqual(cd(dir), [], dir);
    assert.deepEqual(cd('missing/'), ['cd missing/']);
  });

  it('never moves over a file that exists or outside docs/', () => {
    for (const doc of ['docs/notes.md', '../x.md', 'src/x.md', '']) {
      const r = composeReadme(OLD, { sections: [{ ...MOVE, doc }] }, ctx());
      assert.equal(r.files.length, 0, doc);
      assert.match(r.readme, /WIDGET_PORT/);
    }
  });

  it('leaves a top that somebody designed alone', () => {
    const top = '<h1 align="center">Widget</h1>\n\n<p align="center">Counts.</p>';
    const r = composeReadme(`${top}\n\n## Install\n\nx\n`, { description: 'Something else entirely.', sections: [{ action: 'rewrite', source_ids: [0], title: '', content: 'New.' }] }, ctx());
    assert.ok(r.readme.startsWith(top) && !r.readme.includes('New.') && !r.readme.includes('l.svg'));
  });

  it('draws a safe banner, uses only badges the repo backs up, and lists what is missing', () => {
    const svg = bannerSvg({ title: '<b>&x', colors: [{ role: 'background', hex: '"/><script>' }] });
    assert.ok(!svg.includes('<b>') && !svg.includes('<script'));
    assert.deepEqual(badgesFor({ repo: 'a/b', paths: PATHS }).map((b) => b.alt), ['Status of test', 'Node.js', 'Docker']);
    assert.equal(missingFor({ paths: PATHS, md: OLD, isPrivate: false }).length, 3, 'license, screenshot and the internal address');
    assert.equal(missingFor({ paths: PATHS, md: OLD }).length, 2);
  });
});

describe('the README pull request', () => {
  const ws = { id: 'w1', slug: 'w', name: 'W' };
  let dir;
  let db;
  let files;
  let puts;
  let pulls;
  let state;
  let calls;
  let answer;
  let reviewer;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'trail-readme-'));
    db = openDatabase(join(dir, 'hub.sqlite'));
    const ts = new Date().toISOString();
    db.prepare("INSERT INTO teams (id, slug, name, created_at) VALUES ('t1', 't', 'T', ?)").run(ts);
    db.prepare("INSERT INTO workspaces (id, team_id, slug, name, created_at, updated_at) VALUES ('w1', 't1', 'w', 'W', ?, ?)").run(ts, ts);
    db.prepare(
      `INSERT INTO github_repos (workspace_id, full_name, installation_id, default_branch, enabled, review_prs, sweep, improve_readme, created_at)
       VALUES ('w1', 'acme/widget', '1', 'main', 1, 0, 0, 1, ?)`,
    ).run(ts);
    files = { 'README.md': OLD, 'package.json': PKG, 'docs/notes.md': '# Notes\n', 'src/index.js': 'x', Dockerfile: 'FROM node', '.github/workflows/test.yml': 'on: push' };
    puts = [];
    pulls = [];
    state = { state: 'open' };
    calls = 0;
    answer = { summary: 'Clearer.', description: 'x', sections: [{ action: 'keep', source_ids: [2], title: 'Install' }, MOVE, { action: 'keep', source_ids: [3], title: 'License' }] };
    const client = {
      getRef: async () => ({ object: { sha: 'base' } }),
      getTree: async () => Object.keys(files).map((path) => ({ path })),
      getFile: async (i, r, path) => (files[path] === undefined ? null : { path, text: files[path], sha: `sha-${path}` }),
      getRepo: async () => ({ private: true, description: '' }),
      createRef: async () => ({}),
      deleteBranch: async () => ({}),
      putFile: async (i, r, f) => (puts.push(f), {}),
      createPull: async (i, r, f) => (pulls.push(f), { html_url: `https://github.test/acme/widget/pull/${pulls.length}` }),
      getPull: async () => state,
      listIssues: async () => [],
    };
    const config = loadConfig({ DATA_DIR: dir, LOCAL_LLM_PRIMARY_URL: 'http://llm.test/v1', LOCAL_LLM_PRIMARY_MODEL: 'm', LOCAL_LLM_STREAM: '0' });
    const fetchImpl = async () => {
      calls += 1;
      if (answer instanceof Error) throw answer;
      return new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content: typeof answer === 'string' ? answer : JSON.stringify(answer) } }] }), { status: 200, headers: { 'content-type': 'application/json' } });
    };
    reviewer = createGitHubReviewer(db, config, { client, fetchImpl });
  });
  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const run = () => reviewer.runTask(ws, 'readme', 'acme/widget');
  const signal = async () => (await reviewer.signals(ws))[0].readme;
  const saved = () => JSON.parse(db.prepare('SELECT readme_json FROM github_repos').get().readme_json);
  const days = () => Math.round((Date.parse(saved().nextAt) - Date.now()) / 86_400_000);

  it('opens one pull request with the README, the docs and the banner, for a person to merge', async () => {
    assert.equal((await signal()).due, true);
    assert.deepEqual((await run()).errors, []);
    assert.deepEqual(puts.map((p) => p.path).sort(), ['.github/assets/banner-dark.svg', '.github/assets/banner-light.svg', 'README.md', 'docs/reference.md']);
    assert.equal(puts.find((p) => p.path === 'README.md').sha, 'sha-README.md');
    assert.match(pulls[0].body, /README score: \d+ → \d+ of 100/);
    assert.match(pulls[0].body, /Reference → `docs\/reference\.md`/);
    assert.match(pulls[0].body, /no LICENSE file/);
    assert.ok(saved().after > saved().score);
    assert.deepEqual(await signal(), { enabled: true, requested: false, due: false });
    assert.ok((await run()).readme.skipped, 'not a second one');
    await reviewer.runTask(ws, 'merge', 'acme/widget');
    assert.equal(db.prepare("SELECT status FROM github_findings WHERE kind = 'readme'").get().status, 'posted', 'the AI does not merge it');
  });

  it('stays away for 90 days when a person closes it, and 30 when merged', async () => {
    await run();
    state = { state: 'closed', merged: false };
    await reviewer.runTask(ws, 'merge', 'acme/widget');
    assert.equal(days(), 90);
    assert.equal((await signal()).due, false);
    db.prepare("UPDATE github_findings SET status = 'posted' WHERE kind = 'readme'").run();
    state = { state: 'closed', merged: true };
    await reviewer.runTask(ws, 'merge', 'acme/widget');
    assert.equal(days(), 30);
    assert.equal(saved().score, saved().after);
  });

  it('leaves a good README alone without asking the model', async () => {
    await run();
    files = { ...files, ...Object.fromEntries(puts.map((p) => [p.path, String(p.content)])) };
    files['README.md'] = files['README.md'].replace('## License', '## Usage\n\nOpen it.\n\n## License');
    db.prepare('DELETE FROM github_findings').run();
    calls = 0;
    assert.equal((await run()).readme.note, 'already good');
    assert.deepEqual([calls, pulls.length], [0, 1]);
  });

  it('uses the project logo when there is one', async () => {
    mkdirSync(join(dir, 'uploads'), { recursive: true });
    writeFileSync(join(dir, 'uploads', 'logo-1.png'), Buffer.from([137, 80, 78, 71, 255]));
    db.prepare("INSERT INTO brands (workspace_id, logo_url, updated_at) VALUES ('w1', '/uploads/logo-1.png', '')").run();
    await run();
    const logo = puts.find((p) => p.path === '.github/assets/logo.png');
    assert.ok(Buffer.isBuffer(logo.content) && logo.content[4] === 255, 'sent as it is, not as text');
    assert.ok(!puts.some((p) => /banner/.test(p.path)));
  });

  it('keeps a request through an outage, and tries a useless answer again tomorrow', async () => {
    db.prepare(`UPDATE github_repos SET improve_readme = 0, readme_json = '{"requested":true}'`).run();
    answer = new Error('connect refused');
    assert.equal((await run()).errors.length, 1);
    assert.deepEqual(await signal(), { enabled: true, requested: true, due: false });
    answer = 'no json here';
    assert.equal((await run()).errors.length, 1);
    assert.equal(saved().requested, false);
    assert.equal(days(), 1);
    assert.equal(pulls.length, 0);
  });

  it('ranks last on its own and first when somebody asks', () => {
    const rank = (readme) => rankProject({ repos: [{ repo: 'r', readme: { enabled: true, ...readme }, sweep: { enabled: true, lastSweepAt: null, intervalMs: 1 }, fix: { enabled: true, open: 9, today: 0, base: 9 } }] }).map((c) => c.task);
    assert.deepEqual(rank({ due: true }), ['fix', 'sweep', 'readme']);
    assert.equal(rank({ requested: true })[0], 'readme');
  });
});

describe('the README switch', () => {
  it('is off by default, can be switched on, and the button queues the repo', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'trail-readme-api-'));
    const app = createApp({ ...loadConfig({ DATA_DIR: dir }), github: { ...loadConfig({}).github, enabled: true }, port: 0, host: '127.0.0.1', cookieSecure: false, sessionSecret: 'test-secret', githubClient: {} });
    try {
      await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
      const base = `http://127.0.0.1:${app.server.address().port}/api/v1`;
      const setup = await fetch(`${base}/auth/setup`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'niklas', password: 'supersecretpassword', workspace_name: 'Widget' }) });
      const headers = { cookie: setup.headers.get('set-cookie').split(';')[0], 'content-type': 'application/json' };
      const { workspace } = await setup.json();
      app.db.prepare("INSERT INTO github_repos (workspace_id, full_name, installation_id, default_branch, enabled, review_prs, sweep, created_at) VALUES (?, 'acme/w', '1', 'main', 1, 0, 0, '')").run(workspace.id);
      const call = (path, method, body) => fetch(`${base}/workspaces/${workspace.slug}/github/${path}`, { method, headers, body: JSON.stringify(body) });
      const off = await (await call('repos', 'PATCH', { full_name: 'acme/w' })).json();
      assert.equal(off.repos[0].improve_readme, false);
      const on = await (await call('repos', 'PATCH', { full_name: 'acme/w', improve_readme: true })).json();
      assert.equal(on.repos[0].improve_readme, true);
      const asked = await call('readme', 'POST', { full_name: 'acme/w' });
      assert.equal(asked.status, 200);
      assert.equal((await asked.json()).repos[0].readme.requested, true);
      assert.equal((await call('readme', 'POST', { full_name: 'acme/other' })).status, 404);
    } finally {
      await app.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

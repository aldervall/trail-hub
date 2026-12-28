import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { projectTools } from '../src/tool-agent.js';

const readTool = (text) =>
  projectTools({
    db: null,
    config: {},
    workspace: { id: 'w1', slug: 'w', name: 'W' },
    github: {
      client: { getFile: async () => (text === null ? null : { text }) },
      installationId: 1,
      repo: 'o/r',
      ref: 'main',
    },
  }).find((t) => t.name === 'read_repo_file');

describe('read_repo_file', () => {
  it('reads a long file page by page, with line numbers', async () => {
    const lines = Array.from({ length: 300 }, (_, i) => `const value${i + 1} = 'some text here';`);
    const tool = readTool(`${lines.join('\n')}\n`);
    const seen = [];
    let start;
    let pages = 0;
    do {
      const page = await tool.run({ path: 'a.js', start_line: start });
      assert.ok(page.length <= 3000, `page has ${page.length} characters`);
      seen.push(...page.split('\n').slice(0, -1));
      start = Number(page.match(/use start_line (\d+) for more\)$/)?.[1]) || null;
      if (!start) assert.match(page, /\(end of file, lines \d+-300 of 300\)$/);
      pages += 1;
    } while (start && pages < 50);
    assert.ok(pages > 1);
    assert.deepEqual(seen, lines.map((l, i) => `${i + 1}: ${l}`));
  });

  it('starts at the asked line, and at line 1 by default', async () => {
    const tool = readTool('one\ntwo\nthree\n');
    assert.equal(await tool.run({ path: 'a.js' }), '1: one\n2: two\n3: three\n(end of file, lines 1-3 of 3)');
    assert.equal(await tool.run({ path: 'a.js', start_line: 3 }), '3: three\n(end of file, lines 3-3 of 3)');
    assert.equal(await tool.run({ path: 'a.js', start_line: 9 }), 'The file has only 3 lines.');
  });

  it('gets past a line that is longer than a page', async () => {
    const tool = readTool(`${'x'.repeat(5000)}\nlast`);
    const page = await tool.run({ path: 'a.js' });
    assert.ok(page.length <= 3000);
    assert.match(page, /…\(truncated\)\n\(lines 1-1 of 2; use start_line 2 for more\)$/);
    assert.match(await tool.run({ path: 'a.js', start_line: 2 }), /^2: last\n/);
  });

  it('says when the file does not exist', async () => {
    assert.equal(await readTool(null).run({ path: 'nope.js' }), 'There is no file at that path.');
  });
});

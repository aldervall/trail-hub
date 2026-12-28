import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { projectTools } from '../src/tool-agent.js';

const LINES = 300;
const longFile = Array.from({ length: LINES }, (_, i) => `const value${i + 1} = 'some text to fill the line';`).join('\n');

function readTool(text = longFile) {
  const client = { getFile: async (_installationId, _repo, path) => (path === 'src/long.js' ? { text } : null) };
  const tools = projectTools({
    db: null,
    config: {},
    workspace: { id: 'ws-1' },
    github: { client, installationId: 1, repo: 'o/r', ref: 'main' },
  });
  return tools.find((t) => t.name === 'read_repo_file');
}

describe('read_repo_file', () => {
  it('starts at start_line with the real line number', async () => {
    assert.ok(longFile.length > 3000);
    const page = await readTool().run({ path: 'src/long.js', start_line: 170 });
    assert.ok(page.startsWith('170: const value170 = '), page.slice(0, 80));
  });

  it('starts at line 1 without start_line', async () => {
    const page = await readTool().run({ path: 'src/long.js' });
    assert.ok(page.startsWith('1: const value1 = '), page.slice(0, 80));
  });

  it('lists start_line as an optional integer', () => {
    const { parameters } = readTool();
    assert.equal(parameters.properties.start_line.type, 'integer');
    assert.deepEqual(parameters.required, ['path']);
  });

  it('reaches every line by following the truncation note', async () => {
    const tool = readTool();
    const seen = [];
    let start = 1;
    while (start) {
      const page = await tool.run({ path: 'src/long.js', start_line: start });
      assert.ok(page.length <= 3000, 'the agent loop must not clip the note away');
      seen.push(...[...page.matchAll(/^(\d+): /gm)].map((m) => Number(m[1])));
      const next = Number(page.match(/continue with start_line (\d+)/)?.[1] || 0);
      assert.ok(!next || next > start, 'each page moves forward');
      start = next;
    }
    assert.deepEqual(seen, Array.from({ length: LINES }, (_, i) => i + 1));
  });

  it('handles a start past the end and a line longer than a page', async () => {
    assert.match(await readTool().run({ path: 'src/long.js', start_line: 999 }), /only 300 lines/);
    const page = await readTool(`${'x'.repeat(5000)}\nlast`).run({ path: 'src/long.js' });
    assert.ok(page.length <= 3000);
    assert.match(page, /continue with start_line 2 of 2/);
  });
});

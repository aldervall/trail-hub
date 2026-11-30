import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { baseName, githubUrls, layoutTreemap, topFolder } from '../public/js/repo-map.js';

describe('TV folder map helpers', () => {
  it('finds the top folder of a path, ignoring a line suffix', () => {
    assert.equal(topFolder('src/mcp/file.js'), 'src');
    assert.equal(topFolder('/src/mcp/file.js:42'), 'src');
    assert.equal(topFolder('server.js'), '(root)');
    assert.equal(topFolder(''), '(root)');
    assert.equal(baseName('src/github-review.js:42'), 'github-review.js');
  });

  it('builds GitHub links for folders, files with a line, and pull requests', () => {
    const u = githubUrls('https://github.com/', 'acme/widget', 'feature/x');
    assert.equal(u.repo, 'https://github.com/acme/widget');
    assert.equal(u.tree('src'), 'https://github.com/acme/widget/tree/feature/x/src');
    assert.equal(u.tree('(root)'), 'https://github.com/acme/widget/tree/feature/x');
    assert.equal(u.blob('src/a b.js:42'), 'https://github.com/acme/widget/blob/feature/x/src/a%20b.js#L42');
    assert.equal(u.pull(12), 'https://github.com/acme/widget/pull/12');
    assert.equal(githubUrls('', 'a/b', '').tree('x'), 'https://github.com/a/b/tree/main/x', 'defaults to github.com and main');
  });

  it('lays out the biggest folder left, the next top right and the rest along the bottom', () => {
    const blocks = layoutTreemap([
      { path: 'src', files: 30, audited: 26 },
      { path: 'tests', files: 14, audited: 0 },
      { path: 'public', files: 6, audited: 6 },
      { path: 'scripts', files: 3, audited: 3 },
    ]);
    assert.deepEqual(blocks.map((b) => [b.path, b.pct]), [['src', 87], ['tests', 0], ['public', 100], ['scripts', 100]]);
    assert.deepEqual([blocks[0].x, blocks[0].y, blocks[0].h], [0, 0, 150]);
    assert.ok(blocks[1].x > blocks[0].w && blocks[1].y === 0);
    assert.ok(blocks[2].y > blocks[1].y && blocks[3].x > blocks[2].x, 'the small ones share the bottom row');
    for (const b of blocks) assert.ok(b.x >= 0 && b.y >= 0 && b.x + b.w <= 236.5 && b.y + b.h <= 150.5, `${b.path} stays inside the box`);
  });

  it('merges the smallest folders when there are too many, and copes with 0, 1 and 2', () => {
    const many = Array.from({ length: 8 }, (_, i) => ({ path: `d${i}`, files: 10 - i, audited: 5 }));
    const blocks = layoutTreemap(many);
    assert.equal(blocks.length, 5);
    const merged = blocks.at(-1);
    assert.equal(merged.merged, true);
    assert.equal(merged.files, 6 + 5 + 4 + 3, 'the four smallest are summed into one block');
    assert.deepEqual(layoutTreemap([]), []);
    assert.equal(layoutTreemap([{ path: 'a', files: 2, audited: 1 }]).length, 1);
    assert.equal(layoutTreemap([{ path: 'a', files: 2, audited: 1 }, { path: 'b', files: 1, audited: 1 }]).length, 2);
    assert.equal(layoutTreemap([{ path: 'empty', files: 0, audited: 0 }]).length, 0, 'folders without files are skipped');
  });
});

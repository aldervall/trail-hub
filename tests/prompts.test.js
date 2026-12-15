import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { CURATION_RUBRIC, changeSystem, curationSystem, fixSystem, learnSystem, reviewSystem, sweepSystem } from '../src/prompts.js';

const exampleOf = (text) => {
  const line = text.split('\n').find((l) => l.startsWith('Example: '));
  assert.ok(line, 'has an example');
  return JSON.parse(line.slice('Example: '.length));
};

describe('local model prompts', () => {
  it('keep their stable opening sentences', () => {
    assert.match(reviewSystem({ project: 'P', repo: 'a/b' }), /^You review pull requests for the "P" project in a\/b\./);
    assert.match(sweepSystem({ project: 'P', repo: 'a/b' }), /^You audit files in a\/b/);
    assert.match(learnSystem(), /^You turn a merged pull request into at most ONE/);
    assert.match(curationSystem({ project: 'P' }), /^You improve the memory notes of the "P" workspace\./);
  });

  it('carry examples that are valid JSON in the schema shape', () => {
    const review = exampleOf(reviewSystem({ project: 'P', repo: 'a/b' }));
    assert.equal(review.findings[0].path, 'src/csv.js');
    assert.ok(exampleOf(sweepSystem({ project: 'P', repo: 'a/b' })).findings[0].path);
    assert.equal(exampleOf(learnSystem()).learning.confidence, 0.9);
    assert.equal(exampleOf(CURATION_RUBRIC).suggestions[0].kind, 'sharpen');
  });

  it('give the coding prompts one working method: gather in one turn, follow the playbook, verify, keep it simple', () => {
    for (const text of [sweepSystem({ project: 'P', repo: 'a/b' }), fixSystem({ project: 'P', repo: 'a/b' }), changeSystem({ project: 'P', repo: 'a/b' })]) {
      assert.match(text, /in ONE turn, call search_memories .* read_repo_file .* list_repo_files/);
      assert.match(text, /Project playbook is given below, follow it/);
      assert.match(text, /Never report or change code you have not read/);
      assert.ok(text.length < 1500, `${text.length} chars`);
    }
    assert.match(fixSystem({ project: 'P', repo: 'a/b' }), /^You fix GitHub issues for the "P" project in a\/b\./);
    assert.match(fixSystem({ project: 'P', repo: 'a/b' }), /exactly once in what you read/);
  });

  it('only ask the sweep for improvements when it can check them on the web', () => {
    assert.doesNotMatch(sweepSystem({ project: 'P', repo: 'a/b' }), /improvement|search_web/);
    const web = sweepSystem({ project: 'P', repo: 'a/b', web: true });
    assert.match(web, /kind "improvement": a deprecated or outdated API.*links in sources/);
  });

  it('only mention Semgrep when it ran', () => {
    assert.ok(!/Semgrep/.test(reviewSystem({ project: 'P', repo: 'a/b' })));
    assert.match(reviewSystem({ project: 'P', repo: 'a/b', hasStatic: true }), /Semgrep/);
  });

  it('stay short enough for a small context window', () => {
    for (const text of [reviewSystem({ project: 'P', repo: 'a/b', hasStatic: true }), sweepSystem({ project: 'P', repo: 'a/b' }), learnSystem(), CURATION_RUBRIC]) {
      assert.ok(text.length < 1500, `${text.length} chars`);
    }
  });
});

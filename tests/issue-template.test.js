import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { MAX_ISSUE_CHARS, cleanDetails, cleanSources, codeBlock, findingText, issueBody } from '../src/issue-template.js';
import { alreadyReported } from '../src/github-review.js';

const header = '🤖 header';
const fileText = 'const a = 1;\nif (!(header.alg in JWT_ALG_TO_HASH)) return null;\nconst next = compute(a, somethingElse);';
const at = { repo: 'acme/app', sha: 'abc123', fileText };
const bug = {
  kind: 'bug', path: 'src/oidc.js', line: 2, severity: 'medium', body: 'The allowlist walks the prototype.',
  example: '`alg: "constructor"` passes.', expected: 'Only listed algorithms pass.', fix: 'Use `Object.hasOwn`.',
  files: ['src/oidc.js', 'tests/oidc.test.js'], done_when: ['`constructor` is refused', 'A test covers it'],
};
const headings = (body) => [...body.matchAll(/^### (.+)$/gm)].map((m) => m[1]);

describe('issue template', () => {
  it('lays a bug out with its place, code, example, fix and checklist', () => {
    const body = issueBody(bug, { header, at });
    assert.ok(body.startsWith('**MEDIUM** in `src/oidc.js:2`\n\n```js\nif (!(header.alg in JWT_ALG_TO_HASH)) return null;\n```\n[See it in the code](https://github.com/acme/app/blob/abc123/src/oidc.js#L2)'));
    assert.deepEqual(headings(body), ['Problem', 'Example', 'Suggested fix', 'Done when']);
    assert.match(body, /\*\*Expected:\*\* Only listed/);
    assert.match(body, /Files: `src\/oidc\.js`, `tests\/oidc\.test\.js`/);
    assert.match(body, /### Done when\n- \[ \] `constructor` is refused\n- \[ \] A test covers it/);
    assert.match(body, /did not run it\. Close this issue if it is wrong/);
  });

  it('fits cleanups and improvements, and older findings without the new fields', () => {
    const cleanup = issueBody({ ...bug, kind: 'cleanup' }, { header, at, forPerson: true });
    assert.match(cleanup, /^\*\*CLEANUP\*\*/);
    assert.deepEqual(headings(cleanup), ['Problem', 'Suggested fix', 'Done when']);
    assert.match(cleanup, /leaves it to a person/);
    const url = 'https://nodejs.org/api';
    const better = issueBody({ kind: 'improvement', path: 'package.json', line: null, body: 'Old.', sources: [url], source_facts: { [url]: 'fetch is stable' } }, { header });
    assert.match(better, /### Sources\n- https:\/\/nodejs\.org\/api — fetch is stable/);
    const old = issueBody({ kind: 'sweep', path: 'a.js', line: 2, severity: 'high', body: 'Old text.' }, { header });
    assert.match(old, /^\*\*HIGH\*\* in `a\.js:2`\n\n### Problem\nOld text\./);
    assert.deepEqual(headings(old), ['Problem']);
  });

  it('never quotes a line that looks like a secret', () => {
    const body = issueBody({ ...bug, line: 1 }, { header, at: { ...at, fileText: `const token = "ghp_${'a1B2'.repeat(9)}";` } });
    assert.doesNotMatch(body, /ghp_|See it in the code/);
  });

  it('stays short by cutting the problem, never the fix or the checklist', () => {
    const full = cleanDetails({ example: 'e '.repeat(400), expected: 'x '.repeat(400), fix: 'f '.repeat(400), done_when: ['d '.repeat(50), 'last item'] });
    const body = issueBody({ ...bug, ...full, body: 'word '.repeat(300) }, { header, at });
    assert.ok(body.length <= MAX_ISSUE_CHARS, `${body.length} chars`);
    assert.match(body, /- \[ \] last item/);
  });

  it('is still recognised as already reported, but does not hide a different problem on the next line', () => {
    const issue = { state: 'closed', body: issueBody(bug, { header, at }) };
    assert.equal(alreadyReported([issue], bug, fileText), true);
    assert.equal(alreadyReported([issue], { ...bug, line: 3 }, `// new\n${fileText}`), true, 'the code moved');
    assert.equal(alreadyReported([issue], { ...bug, line: 3 }, fileText), false);
  });

  it('cleans what the model sends', () => {
    assert.deepEqual(cleanDetails({ example: 5, fix: ' ', files: ['/src/a.js', 'src/a.js', 'not a path'], done_when: ['- [ ] one\ntwo', '', 'b', 'c', 'd'] }), { files: ['src/a.js'], done_when: ['one two', 'b', 'c'] });
    assert.deepEqual(cleanDetails(null), {});
    assert.deepEqual(cleanSources(['https://a.dev', 'https://b.dev - it is so', 'https://a.dev again']), { sources: ['https://a.dev', 'https://b.dev'], facts: { 'https://b.dev': 'it is so' } });
    assert.equal(findingText({ body: 'B', fix: 'F' }), 'B\n\nSuggested fix: F');
  });

  it('keeps code blocks closed when it cuts long text', () => {
    const block = `\`\`\`js\n${'x'.repeat(580)}\n\`\`\``;
    assert.equal(cleanDetails({ fix: `${block}\n${'w'.repeat(50)} more` }).fix, `${block}\n…`, 'cut right after the closing fence');
    assert.match(cleanDetails({ fix: `\`\`\`js\n${'word '.repeat(200)}` }).fix, /word…\n```$/, 'cut inside an open block');
  });

  it('wraps text that has code blocks of its own', () => {
    assert.equal(codeBlock('a\n```js\nx\n```'), '````\na\n```js\nx\n```\n````');
  });
});

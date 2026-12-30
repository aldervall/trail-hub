/**
 * The one layout for every issue the AI opens, for people and coding agents alike:
 * place and code first, then the problem, an example, the fix and when it is done.
 * Kept short on purpose: long issues are solved less often.
 *
 * `alreadyReported` in github-review.js reads the first line and the quoted code
 * back to recognise a problem it reported before. Quote only the line the finding
 * points at: more code would hide a different problem next to it.
 */
import { secretReason } from './memory-guard.js';

export const MAX_ISSUE_CHARS = 2500;
const MIN_PROBLEM_CHARS = 300;
const MAX_CODE_CHARS = 300;
const LIMITS = { example: 400, expected: 300, fix: 600 };

/** Optional finding fields. Their descriptions reach the model with the schema. */
export const DETAIL_PROPS = {
  example: { type: 'string', description: 'Bugs only: the concrete input or situation that triggers it, and what happens' },
  expected: { type: 'string', description: 'Bugs only: what should happen instead, in one sentence' },
  fix: { type: 'string', description: 'The smallest right change. Leave out if unsure' },
  files: { type: 'array', items: { type: 'string' }, description: 'Paths the fix changes, tests included' },
  done_when: { type: 'array', items: { type: 'string' }, description: '1 to 3 results someone can test, including the test to add' },
};
export const SOURCES_PROP = {
  type: 'array',
  items: { type: 'string' },
  description: 'Each item: the exact link, a space, then the fact on that page that supports this',
};

/** Cuts at a word, and closes a code block the cut left open. */
function clip(text, max) {
  const s = String(text ?? '').trim();
  if (s.length <= max) return s;
  const cut = s.slice(0, max);
  const kept = cut.slice(0, Math.max(cut.search(/\s\S*$/), Math.floor(max * 0.8))).trimEnd();
  // A fence must stay alone on its line, or it no longer closes the block.
  const dots = /\n\s*```+$/.test(kept) ? '\n…' : '…';
  return `${kept}${dots}${(kept.match(/^\s*```/gm) || []).length % 2 ? '\n```' : ''}`;
}
const text = (value, max) => (typeof value === 'string' ? clip(value, max) : '');
const oneLine = (value, max) => (typeof value === 'string' ? clip(value.replace(/\s+/g, ' '), max) : '');
const list = (value) => (Array.isArray(value) ? value : []);

/** The optional fields of a raw model finding, cleaned. Empty ones are left out. */
export function cleanDetails(raw) {
  const out = {};
  for (const [key, max] of Object.entries(LIMITS)) {
    const value = text(raw?.[key], max);
    if (value) out[key] = value;
  }
  const files = [...new Set(list(raw?.files).map((p) => String(p).trim().replace(/^\/+/, '')))].filter((p) => /^[^\s`]{1,150}$/.test(p)).slice(0, 4);
  if (files.length) out.files = files;
  const done = list(raw?.done_when).map((d) => oneLine(d, 200).replace(/^(?:[-*]\s+)?(?:\[[ x]\]\s*)?/i, '')).filter(Boolean).slice(0, 3);
  if (done.length) out.done_when = done;
  return out;
}

/** "link fact" items as the links, plus the fact each one supports. */
export function cleanSources(raw) {
  const facts = {};
  const sources = [];
  for (const item of list(raw)) {
    const [, url = '', fact = ''] = String(item).trim().match(/^(\S+)\s*([\s\S]*)$/) || [];
    if (!url || sources.includes(url)) continue;
    sources.push(url);
    const said = oneLine(fact.replace(/^[-–—:]\s*/, ''), 160);
    if (said) facts[url] = said;
  }
  return { sources, facts };
}

/** A finding as plain text, for places without the issue layout. */
export function findingText(f) {
  return [
    f.body,
    f.example ? `Example: ${f.example}` : '',
    f.expected ? `Expected: ${f.expected}` : '',
    f.fix ? `Suggested fix: ${f.fix}` : '',
  ]
    .filter(Boolean)
    .join('\n\n');
}

/** A code block whose fence is longer than any run of backticks inside it. */
export function codeBlock(code, lang = '') {
  const longest = Math.max(2, ...(String(code).match(/`+/g) || []).map((run) => run.length));
  const fence = '`'.repeat(longest + 1);
  return `${fence}${lang}\n${code}\n${fence}`;
}

function quotedLine(f, { repo, sha, fileText }) {
  const code = f.line ? String(fileText || '').split('\n')[f.line - 1]?.trim() || '' : '';
  if (!code || secretReason(code)) return '';
  const lang = f.path.match(/\.([a-z0-9]+)$/i)?.[1] || '';
  const href = `https://github.com/${repo}/blob/${sha}/${f.path.split('/').map(encodeURIComponent).join('/')}#L${f.line}`;
  return [codeBlock(code.slice(0, MAX_CODE_CHARS), lang), sha ? `[See it in the code](${href})` : ''].filter(Boolean).join('\n');
}

/**
 * The issue text for a finding. `at` is where the code was read: { repo, sha, fileText };
 * without it the quoted line is left out.
 */
export function issueBody(f, { header, at = {}, forPerson = false }) {
  const { kind } = f;
  const section = (title, content) => (content ? `### ${title}\n${content}` : '');
  const checked =
    kind === 'improvement' ? 'compared the code with the pages above' : f.verdict === 'real' ? 'read the code twice, did not run it' : 'read the code, did not run it';
  const render = (problem) =>
    [
      `**${kind === 'cleanup' ? 'CLEANUP' : kind === 'improvement' ? 'IMPROVEMENT' : String(f.severity).toUpperCase()}** in \`${f.path}${f.line ? `:${f.line}` : ''}\``,
      quotedLine(f, at),
      section('Problem', problem),
      kind === 'cleanup' || kind === 'improvement' ? '' : section('Example', [f.example, f.expected ? `**Expected:** ${f.expected}` : ''].filter(Boolean).join('\n\n')),
      section('Suggested fix', [f.fix, f.files?.length ? `Files: ${f.files.map((p) => `\`${p}\``).join(', ')}` : ''].filter(Boolean).join('\n\n')),
      section('Done when', (f.done_when || []).map((d) => `- [ ] ${d}`).join('\n')),
      section('Sources', (f.sources || []).map((u) => `- ${u}${f.source_facts?.[u] ? ` — ${f.source_facts[u]}` : ''}`).join('\n')),
      '---',
      forPerson ? '_This touches more than two files, so the AI leaves it to a person._' : '',
      `${header}\nHow it was checked: ${checked}. Close this issue if it is wrong; the AI will not reopen it.`,
    ]
      .filter(Boolean)
      .join('\n\n');
  const full = render(String(f.body || '').trim());
  // Only the problem text gives way: the fix and "Done when" must survive.
  return full.length <= MAX_ISSUE_CHARS ? full : render(clip(f.body, Math.max(MIN_PROBLEM_CHARS, String(f.body || '').trim().length - (full.length - MAX_ISSUE_CHARS) - 5)));
}

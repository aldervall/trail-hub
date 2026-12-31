/**
 * What goes into a release of the AI's merged fixes: its tag and its notes.
 * Pure: github-review.js decides when, and talks to GitHub.
 */
import { isNewer, nextPatch } from './version-bump.js';

export const RELEASE_FIXES = 10; // this many merged fixes make a release
export const RELEASE_AFTER_MS = 86_400_000; // fewer go out once the oldest has waited this long
const MAX_OTHER = 50;
const MAX_NOTES = 100_000; // GitHub takes 125,000 characters

/** The highest plain x.y.z tag, or ''. */
export const latestTag = (names) => names.filter((n) => nextPatch(n)).reduce((top, n) => (!top || isNewer(n, top) ? n : top), '');

/** The version the repo gives itself when that is new, so a tag check passes; else the next patch after the last tag. */
export function releaseTag(versions, last) {
  const prefix = last && !last.startsWith('v') ? '' : 'v';
  const own = versions.find((v) => nextPatch(v));
  if (own && (!last || isNewer(own, last))) return prefix + own.replace(/^v/, '');
  return last ? nextPatch(last) : 'v0.1.0';
}

/** The PR a commit on the default branch came from: "… (#12)" when squashed, else GitHub's merge commit. */
export const pullOf = (title) => (/\(#(\d+)\)$/.exec(title) || /^Merge pull request #(\d+) /.exec(title))?.[1] || '';

const oneLine = (text) => String(text || '').replace(/\s+/g, ' ').trim();
const bare = (title) => oneLine(title).replace(/^\[(?:trail|local) ai\]\s*/i, '');
// A name in a title must not notify anyone.
const quiet = (text) => text.replace(/@(?=[a-z\d])/gi, '@\u200b');
const SENTENCE_END = /(?<!\b(?:e\.g|i\.e|etc|vs|t\.ex|bl\.a|d\.v\.s))[.!?](?=\s|$)/;
// "The issue is correct." is the AI's answer to the issue; a reader of the notes wants to know what changed.
const VERDICT = /^(?:confirmed|(?:the|this) (?:issue|bug|problem|report|finding)(?: described)? (?:is|was) (?:correct|right|real|valid|confirmed|accurate)(?: and (?:correct|right|real|valid|confirmed|accurate|reproducible))?)[.!]$/i;
const MIN_GIST = 20; // a shorter opener ("Fixed.", "1.") says too little alone
const firstSentence = (text) => {
  const end = SENTENCE_END.exec(text);
  return end ? text.slice(0, end.index + 1) : text;
};
/** The first sentence of a summary that says something, so the notes stay easy to scan. */
const gist = (text) => {
  let rest = oneLine(text);
  while (rest) {
    const first = firstSentence(rest);
    rest = rest.slice(first.length).trim();
    const plain = first.replace(/^confirmed: */i, '');
    if (VERDICT.test(plain)) continue;
    let said = plain === first ? first : plain.replace(/^\p{Ll}/u, (c) => c.toUpperCase());
    while (said.length < MIN_GIST && rest) {
      const next = firstSentence(rest);
      said += ` ${next}`;
      rest = rest.slice(next.length).trim();
    }
    return said.length > 240 ? `${said.slice(0, 239)}…` : said;
  }
  return '';
};

/**
 * fixes: merged findings { ref: 'issue#5', title, body, github_url }; commits: everything since
 * the last tag { title, login, merge }.
 */
export function releaseNotes({ repo, web, last, tag, fixes, commits = [], header = '' }) {
  const pulls = new Set(fixes.map((f) => f.github_url.split('/').at(-1)));
  const fixed = fixes.map((f) => {
    const why = gist(f.body);
    return `- **${quiet(bare(f.title))}** (${f.ref.replace('issue', '')}, in #${f.github_url.split('/').at(-1)})${why ? `\n  ${quiet(why)}` : ''}`;
  });
  const rest = commits.filter((c) => !c.merge && c.title && !pulls.has(pullOf(c.title)));
  const other = rest.slice(0, MAX_OTHER).map((c) => `- ${quiet(bare(c.title))}`);
  if (rest.length > MAX_OTHER) other.push(`- and ${rest.length - MAX_OTHER} more`);
  const tail = [last ? `**All changes:** ${web}/${repo}/compare/${last}...${tag}` : '', header].filter(Boolean).join('\n\n');
  const text = [`## Fixed\n\n${fixed.join('\n')}`, other.length ? `## Other changes\n\n${other.join('\n')}` : ''].filter(Boolean).join('\n\n');
  return `${text.length > MAX_NOTES ? `${text.slice(0, text.lastIndexOf('\n', MAX_NOTES))}\n- …` : text}\n\n${tail}`;
}

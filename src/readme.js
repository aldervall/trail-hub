/**
 * The README improver's rules, without any AI: score a README, plan its parts, and put a new one
 * together from the model's plan. The model only says what happens to each section (keep, rewrite,
 * move to docs/) and writes short texts; copying, moving and linking is done here, so nothing can
 * get lost, and a text that drops or invents a fact is not used.
 *
 * The standard comes from GitHub's README docs, the standard-readme spec, makeareadme.com and
 * awesome-readme: say what it is at once, show it, get people started, link to the rest.
 */
import { posix } from 'node:path';
import { secretReason } from './memory-guard.js';

export const README_PASS = 85; // at or above this nothing is changed
const MAX_LINES = 300;
const MAX_DESCRIPTION = 120;
const MAX_ALERTS = 2;

const START_RE = /quick ?start|get(ting)? started|install|set(ting)? ?up|run it|deploy|snabbstart|kom ig[åa]ng|komma ig[åa]ng/i;
const USAGE_RE = /usage|using|how to|features?|tools|examples?|commands|games|användning|funktion|använd|exempel/i;
const HELP_RE = /contribut|help|support|troubleshoot|faq|maintainer|develop|rules|bidra|hjälp|felsök|utveckl/i;
const LICENSE_RE = /licen[sc]e|licens/i;
const LICENSE_FILE_RE = /^(licen[sc]e|copying)(\.\w+)?$/i;
const IMAGE_RE = /\.(svg|png|jpe?g|webp|gif)$/i;
const SHOT_RE = /(^|[/_-])(screenshot|readme-hero|hero|preview|demo)[^/]*\.(png|jpe?g|webp|gif)$/i;
const LOGO_RE = /(^|[/_-])(logo|banner)[^/]*\.(svg|png)$/i;
const BADGE_RE = /shields\.io|badge/i;
const TAGS_OK = new Set(['br', 'details', 'summary', 'kbd', 'sub', 'sup']);
// A backtick fence has no more backticks on its line: ```code``` on one line is inline code.
const FENCE_RE = /^\s*(`{3,}(?=[^`]*$)|~{3,})/;

/** Runs `fn` on the parts of the text that are not code; fenced blocks and `code` stay as they are. */
export function outsideCode(md, fn) {
  let fence = '';
  let prose = [];
  const out = [];
  const flush = () => {
    if (prose.length) out.push(prose.join('\n').split(/(`+[^`\n]*`+)/).map((part, i) => (i % 2 ? part : fn(part))).join(''));
    prose = [];
  };
  for (const line of String(md).split('\n')) {
    const mark = line.match(FENCE_RE)?.[1];
    if (fence) {
      out.push(line);
      if (mark && mark[0] === fence[0] && mark.length >= fence.length && line.trim() === mark) fence = '';
    } else if (mark) {
      flush();
      fence = mark;
      out.push(line);
    } else prose.push(line);
  }
  flush();
  return out.join('\n');
}

const proseOf = (md) => {
  const parts = [];
  outsideCode(md, (t) => (parts.push(t), t));
  return parts.join('\n');
};

/** Lines with a flag for "inside a fenced block". */
function* linesOf(md) {
  let fence = '';
  for (const line of String(md).split('\n')) {
    const mark = line.match(FENCE_RE)?.[1];
    if (fence) {
      yield { line, code: true, edge: false };
      if (mark && mark[0] === fence[0] && mark.length >= fence.length && line.trim() === mark) fence = '';
    } else {
      if (mark) fence = mark;
      yield { line, code: Boolean(mark), edge: Boolean(mark) };
    }
  }
}

export const slugOf = (text) =>
  String(text)
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/<[^>]+>/g, '')
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\p{M}_\- ]/gu, '')
    .replace(/ /g, '-');

/** Every anchor a file has: its headings (GitHub's way, numbered when repeated) and explicit ids. */
export function anchorsOf(md) {
  const seen = new Map();
  const out = new Set();
  for (const { line, code } of linesOf(md)) {
    if (code) continue;
    const title = line.match(/^#{1,6}\s+(.+?)\s*#*$/)?.[1] ?? line.match(/<h[1-6][^>]*>(.*?)<\/h[1-6]>/i)?.[1];
    if (title) {
      const slug = slugOf(title);
      const n = seen.get(slug) || 0;
      seen.set(slug, n + 1);
      out.add(n ? `${slug}-${n}` : slug);
    }
    for (const m of line.matchAll(/<\w+[^>]*\s(?:id|name)="([^"]+)"/g)) out.add(m[1].toLowerCase());
  }
  return out;
}

const LINK_RES = [
  /(!?\[(?:[^\[\]]|\[[^\]]*\]\([^)]*\))*\]\()([^)\s]+)((?:\s+"[^"]*")?\))/g,
  // [label]: url, but not a footnote, [^1]: some text.
  /(^\s*\[(?!\^)[^\]]+\]:\s+)(\S+)()/gm,
  /(\s(?:href|src|srcset)=")([^"\s]+)(")/g,
  // The end of a label with `code` in it: outsideCode cuts the text there. No m flag, so only at the start of a piece.
  /^([^\[\]]*\]\()([^)\s]+)((?:\s+"[^"]*")?\))/g,
];
/** Rewrites every link target outside code. */
export const mapLinks = (md, fn) =>
  outsideCode(md, (text) => {
    // An image inside a link, [![a](b)](c): the inner target first, then the outer one.
    let out = text.replace(/(!\[[^\]]*\]\()([^)\s]+)((?:\s+"[^"]*")?\))/g, (_, a, url, c) => `${a}${fn(url)}${c}`);
    out = out.replace(LINK_RES[0], (whole, a, url, c) => (a.startsWith('!') ? whole : `${a}${fn(url)}${c}`));
    for (const re of LINK_RES.slice(1)) out = out.replace(re, (_, a, url, c) => `${a}${fn(url)}${c}`);
    return out;
  });
export function linksOf(md) {
  const urls = [];
  mapLinks(md, (url) => (urls.push(url), url));
  return urls;
}

const isRelative = (url) => !/^([a-z][a-z0-9+.-]*:|\/\/|#)/i.test(url);
const decode = (s) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};
function targetOf(url, from) {
  const path = decode(url.split(/[?#]/)[0]);
  return posix.normalize(path.startsWith('/') ? path.slice(1) : posix.join(posix.dirname(from), path)).replace(/\/$/, '');
}

/** Relative links to files that do not exist, and #links to headings that do not. */
export function brokenLinks(md, paths, from = 'README.md') {
  const have = new Set(['.', ...paths]);
  for (const p of paths) for (let d = posix.dirname(p); d !== '.'; d = posix.dirname(d)) have.add(d);
  const anchors = anchorsOf(md);
  return [...new Set(linksOf(md))].filter((url) => {
    if (url.startsWith('#')) return url.length > 1 && !anchors.has(decode(url.slice(1)).toLowerCase());
    if (!isRelative(url)) return false;
    const target = targetOf(url, from);
    return !target.startsWith('..') && !have.has(target); // ../../issues and the like point at GitHub itself
  });
}

/** The README as numbered sections: 0 is everything before the first "## " heading. */
export function readSections(md) {
  const sections = [{ id: 0, title: '', text: [] }];
  for (const { line, code } of linesOf(String(md).replace(/\r\n/g, '\n'))) {
    const title = code ? null : line.match(/^##\s+(.+?)\s*#*$/)?.[1];
    if (title) sections.push({ id: sections.length, title, text: [] });
    else sections.at(-1).text.push(line);
  }
  return sections.map((s) => ({ ...s, text: s.text.join('\n').trim() }));
}

const plainLine = (line) => line && !/^([#>|<!\-*+[]|\d+\.|```)/.test(line);
const isBadgeLine = (line) => BADGE_RE.test(line) && line.replace(/\[?!\[[^\]]*\]\([^)]*\)(\]\([^)]*\))?/g, '').trim() === '';

/** The top of the README: its title, badges, short description and the text after them. */
export function readTop(section) {
  const text = section.text;
  // Someone already designed this top: leave it alone.
  if (/<h1|<p[^>]*align|<picture|<img/i.test(text) || /!\[[^\]]*\]\((?![^)]*(shields\.io|badge))/i.test(text)) return { custom: true, text };
  const rest = [];
  let title = '';
  const badges = [];
  for (const { line, code } of linesOf(text)) {
    if (!code && !title && /^#\s+/.test(line)) title = line.replace(/^#\s+/, '').trim();
    else if (!code && isBadgeLine(line)) badges.push(line.trim());
    else rest.push(line);
  }
  let body = rest.join('\n').trim();
  let description = '';
  const [first, ...more] = body.split(/\n\s*\n/);
  if (plainLine(first) && !first.includes('\n') && first.length <= MAX_DESCRIPTION) {
    description = first.trim();
    body = more.join('\n\n').trim();
  }
  return { custom: false, title, badges, description, body };
}

/** Scores a README from 0 to 100. Every check says in plain words what is missing. */
export function assessReadme(md, { paths = [] } = {}) {
  const text = String(md || '');
  const sections = readSections(text);
  const top = sections[0].text;
  const lines = text.trim().split('\n').length;
  const titled = sections.slice(1);
  const images = [...proseOf(text).matchAll(/!\[([^\]]*)\]\(([^)\s]+)[^)]*\)|<img\b[^>]*>/gi)].map((m) =>
    m[2] ? { alt: m[1], src: m[2] } : { alt: m[0].match(/\balt="([^"]*)"/i)?.[1] || '', src: m[0].match(/\bsrc="([^"]*)"/i)?.[1] || '' },
  );
  const start = titled.find((s) => START_RE.test(s.title));
  // Whole lines outside fenced blocks: inline code is part of its sentence.
  const topLines = [...linesOf(top)].filter((l) => !l.code).map((l) => l.line).join('\n');
  const topText = outsideCode(topLines, (t) => t.replace(/<[^>]+>/g, '\n')).split('\n').map((l) => l.trim());
  const inPage = linksOf(sections.slice(0, 2).map((s) => s.text).join('\n')).filter((u) => u.startsWith('#')).length;
  const alerts = (text.match(/^\s*>\s*\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]/gim) || []).length;
  const broken = text ? brokenLinks(text, paths) : [];
  const has = (re) => titled.some((s) => re.test(s.title));
  const checks = [
    ['title', 10, /^#\s+\S/m.test(top) || /<h1/i.test(top), 'a title'],
    ['description', 10, topText.some((l) => l.length >= 15 && l.length <= MAX_DESCRIPTION && plainLine(l)), `one short sentence that says what it is (under ${MAX_DESCRIPTION} characters)`],
    ['picture', 10, images.some((i) => !BADGE_RE.test(i.src)), 'a logo, banner or screenshot'],
    ['badges', 5, images.some((i) => BADGE_RE.test(i.src)), 'a few badges'],
    ['navigation', 10, lines <= 100 || inPage >= 3, 'links to the main sections near the top'],
    ['start', 15, Boolean(start && /```|^\s*\d+\./m.test(start.text)), 'a quick start with commands to copy'],
    ['usage', 10, has(USAGE_RE), 'a section on what it does or how to use it'],
    ['help', 5, has(HELP_RE), 'where to get help or how to contribute'],
    ['license', 5, has(LICENSE_RE), 'a license section'],
    ['length', 10, text.length > 0 && lines <= MAX_LINES, `at most ${MAX_LINES} lines, with the details in docs/`],
    ['links', 5, text.length > 0 && !broken.length, 'links that all work'],
    ['alt', 2, images.every((i) => i.alt.trim()), 'alt text on every image'],
    ['alerts', 3, alerts <= MAX_ALERTS, `at most ${MAX_ALERTS} callout boxes`],
  ].map(([id, points, ok, label]) => ({ id, points, ok: Boolean(ok), label }));
  return { score: checks.reduce((n, c) => n + (c.ok ? c.points : 0), 0), checks, lines, broken };
}

const clean = (s) => s.replace(/^[("'[]+|[)"'\].,:;!?]+$/g, '');
/** What a text states that can be checked: code, commands, links, and anything with a number in it. */
export function factsIn(md) {
  const code = [];
  const commands = [];
  for (const { line, code: inside, edge } of linesOf(md)) {
    if (inside && !edge && !/^\s*(`{3,}|~{3,})\s*$/.test(line) && line.trim() && !/^\s*#/.test(line)) commands.push(line.replace(/\s+#\s.*$/, '').trim().replace(/^\$\s+/, ''));
  }
  const prose = [];
  outsideCode(md, (t) => (prose.push(t), t));
  let fenceless = '';
  for (const { line, code: inside } of linesOf(md)) if (!inside) fenceless += `${line}\n`;
  for (const m of fenceless.matchAll(/`+([^`\n]+)`+/g)) code.push(m[1].trim());
  const words = prose
    .join(' ')
    .replace(/\]\([^)]*\)|<[^>]+>/g, ' ')
    .replace(/^\s*\d+\.\s/gm, ' ')
    .split(/[\s|*]+/)
    .map(clean)
    .filter((w) => /\d/.test(w) && w.length > 1);
  const bare = [...prose.join(' ').matchAll(/https?:\/\/[^\s)>"'\]]+/g)].map((m) => clean(m[0]));
  return { code, commands, words, links: [...new Set([...linksOf(md), ...bare])] };
}

/** True when `text` has `word` on its own, not as a part of a longer word or number. */
const hasWord = (text, word) => new RegExp(`(?<![\\p{L}\\p{N}])${word.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}(?![\\p{L}\\p{N}])`, 'u').test(text);

/** Facts of `before` that `after` no longer has. */
export function lostFacts(before, after) {
  const f = factsIn(before);
  const lost = [...[...f.code, ...f.commands, ...f.links].filter((fact) => !after.includes(fact)), ...f.words.filter((word) => !hasWord(after, word))];
  if (after.trim().length < before.trim().length * 0.5) lost.push('more than half of the text');
  return [...new Set(lost)];
}

/** True when a command is one this repo really has. */
function knownCommand(line, { corpus, paths, repo, scripts }) {
  if (corpus.includes(line)) return true;
  return line.split(/\s*(?:&&|;)\s*/).every((cmd) => {
    const [bin, ...args] = cmd.trim().split(/\s+/);
    const short = repo.split('/').pop();
    const file = (p) => Boolean(p) && paths.has(posix.normalize(p));
    if (!bin) return true;
    if (bin === 'git' && args[0] === 'clone') return args.length === 2 && args[1].replace(/\.git$/, '').toLowerCase().endsWith(`github.com/${repo}`.toLowerCase());
    if (bin === 'cd') {
      if (args.length !== 1) return false;
      const dir = args[0].replace(/\/$/, '');
      return dir === short || [...paths].some((p) => p.startsWith(`${posix.normalize(dir)}/`));
    }
    if (bin === 'npm') {
      if (!paths.has('package.json')) return false;
      if (['install', 'ci', 'i'].includes(args[0])) return args.length === 1;
      return scripts.has(args[0] === 'run' ? args[1] : args[0]);
    }
    if (bin === 'cp') return args.length === 2 && file(args[0]);
    if (bin === 'pip' || bin === 'pip3') return args[0] === 'install' && args[1] === '-r' && file(args[2]);
    if (bin === 'docker' && args[0] === 'compose') return [...paths].some((p) => /^(docker-)?compose\.ya?ml$/.test(p)) && ['up', 'build', 'logs', 'down', 'pull', 'ps'].includes(args[1]) && args.slice(2).every((a) => ['-d', '-f', '--build'].includes(a));
    if (['node', 'python', 'python3', 'bash', 'sh'].includes(bin)) return file(args[0]);
    return bin.startsWith('./') && file(bin);
  });
}

/** What `text` says that neither the old README nor the repo's files back up. */
export function unbackedFacts(text, facts) {
  const { corpus, paths, repo } = facts;
  const f = factsIn(text);
  const known = (s) => corpus.includes(s);
  const isPath = (s) => paths.has(posix.normalize(s.replace(/\/$/, ''))) || [...paths].some((p) => p.startsWith(`${posix.normalize(s.replace(/\/$/, ''))}/`));
  const bad = [
    ...f.code.filter((c) => !known(c) && !isPath(c) && !knownCommand(c, facts)),
    ...f.commands.filter((c) => !knownCommand(c, facts)),
    ...f.words.filter((w) => !known(w)),
    ...f.links.filter((u) => !known(u) && !u.startsWith('#') && !(isRelative(u) ? isPath(targetOf(u, 'README.md')) : new RegExp(`^https://github\\.com/${repo.replace(/[.\\]/g, '\\$&')}([/#?]|$)`, 'i').test(u))),
    ...[...proseOf(text).matchAll(/<([a-z][a-z0-9]*)\b/gi)].map((m) => m[1].toLowerCase()).filter((t) => !TAGS_OK.has(t)).map((t) => `<${t}>`),
    ...(proseOf(text).match(/!\[[^\]]*\]\([^)]*\)/g) || []).filter((i) => !known(i)),
  ];
  const secret = secretReason(text);
  if (secret && !secretReason(corpus)) bad.push('something that looks like a secret');
  return [...new Set(bad)];
}

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const isHex = (c) => /^#[0-9a-f]{6}$/i.test(String(c || ''));
const light = (hex) => {
  const [r, g, b] = [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16));
  return (0.299 * r + 0.587 * g + 0.114 * b) / 255;
};

/** A plain title banner in the project's own colours, for a light or a dark page. The description goes below it, as text. */
export function bannerSvg({ title, colors = [], dark = true }) {
  const hex = (role) => colors.find((c) => c.role === role && isHex(c.hex))?.hex;
  const background = hex('background');
  const bg = background && light(background) < 0.35 === dark && (dark || light(background) > 0.8) ? background : dark ? '#0d1520' : '#f6f8fa';
  const ink = dark ? '#f3f6f9' : '#16202b';
  const accent = [hex('accent'), ...colors.map((c) => c.hex)].find((c) => isHex(c) && Math.abs(light(c) - light(bg)) > 0.2 && light(c) < 0.9 && light(c) > 0.1) || '#e5534b';
  const size = Math.max(34, Math.min(76, Math.floor(1300 / Math.max(title.length, 1))));
  const font = "font-family=\"-apple-system, 'Segoe UI', Helvetica, Arial, sans-serif\"";
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 960 190" width="960" height="190" role="img" aria-label="${esc(title)}">`,
    `  <rect width="960" height="190" rx="16" fill="${bg}"/>`,
    `  <rect x="56" y="42" width="64" height="8" rx="4" fill="${accent}"/>`,
    `  <text x="56" y="${Math.round(108 + size * 0.36)}" ${font} font-size="${size}" font-weight="700" fill="${ink}">${esc(title)}</text>`,
    '</svg>',
    '',
  ].join('\n');
}

/** Badges the repo's own files back up. No version numbers: those go stale. */
export function badgesFor({ repo, paths, branch = 'main', accent = '' }) {
  const color = isHex(accent) && light(accent) < 0.9 ? accent.slice(1).toLowerCase() : '2f81f7';
  const has = (re) => paths.find((p) => re.test(p));
  const out = [];
  const flow = has(/^\.github\/workflows\/[^/]*(test|ci|check|build)[^/]*\.ya?ml$/i);
  if (flow) {
    const base = `https://github.com/${repo}/actions/workflows/${posix.basename(flow)}`;
    out.push({ alt: `Status of ${posix.basename(flow).replace(/\.ya?ml$/, '')}`, src: `${base}/badge.svg?branch=${encodeURIComponent(branch)}`, href: `${base}` });
  }
  const badge = (label, logo, href) => out.push({ alt: label, src: `https://img.shields.io/badge/${encodeURIComponent(label.replace(/-/g, '--'))}-${color}?logo=${logo}&logoColor=white`, href });
  if (paths.includes('package.json')) badge('Node.js', 'nodedotjs', 'package.json');
  if (has(/^(pyproject\.toml|requirements\.txt)$/)) badge('Python', 'python', has(/^(pyproject\.toml|requirements\.txt)$/));
  if (paths.includes('go.mod')) badge('Go', 'go', 'go.mod');
  if (paths.includes('Cargo.toml')) badge('Rust', 'rust', 'Cargo.toml');
  if (paths.includes('Dockerfile')) badge('Docker', 'docker', 'Dockerfile');
  const license = has(LICENSE_FILE_RE);
  if (license) badge('License', 'opensourceinitiative', license);
  return out.slice(0, 5);
}

/** A picture the repo already has: `{ light, dark }` when it comes in both. */
export function pictureIn(paths, re) {
  const found = paths.filter((p) => re.test(p) && !/(^|\/)(node_modules|vendor|dist|build|tests?)\//.test(p)).sort((a, b) => a.length - b.length);
  if (!found.length) return null;
  const twin = (p, tone) => paths.find((q) => q !== p && q === p.replace(/(-(?:light|dark))?(\.\w+)$/, `-${tone}$2`));
  const [first] = found;
  if (/-light\./.test(first)) return { light: first, dark: twin(first, 'dark') || first };
  if (/-dark\./.test(first)) return { light: twin(first, 'light') || first, dark: first };
  return { light: twin(first, 'light') || first, dark: twin(first, 'dark') || first };
}
export const logoIn = (paths) => pictureIn(paths, LOGO_RE);
export const screenshotIn = (paths) => paths.filter((p) => SHOT_RE.test(p) && !/(^|\/)(node_modules|vendor|dist|build|tests?)\//.test(p)).sort((a, b) => a.length - b.length)[0] || '';

const encodePath = (p) => p.split('/').map(encodeURIComponent).join('/');

function heroMd({ title, description, picture, banner, badges, oldBadges, nav, shot }) {
  const img = (p, width, alt) => `<img src="${encodePath(p)}" alt="${esc(alt)}" width="${width}">`;
  const both = (width) =>
    picture.dark !== picture.light
      ? `<picture>\n    <source media="(prefers-color-scheme: dark)" srcset="${encodePath(picture.dark)}">\n    ${img(picture.light, width, title)}\n  </picture>`
      : img(picture.light, width, title);
  const parts = [];
  if (picture && banner) parts.push(`<h1 align="center">\n  ${both(860)}\n</h1>`);
  else {
    if (picture) parts.push(`<p align="center">\n  ${both(160)}\n</p>`);
    parts.push(`<h1 align="center">${esc(title)}</h1>`);
  }
  if (description) parts.push(`<p align="center"><strong>${esc(description)}</strong></p>`);
  if (oldBadges.length) parts.push(oldBadges.join('\n'));
  else if (badges.length) parts.push(`<p align="center">\n${badges.map((b) => `  <a href="${esc(b.href)}"><img src="${esc(b.src)}" alt="${esc(b.alt)}"></a>`).join('\n')}\n</p>`);
  if (nav.length >= 3) parts.push(`<p align="center">\n${nav.map((s) => `  <a href="#${slugOf(s)}">${esc(s.replace(/[`*_]/g, ''))}</a>`).join(' •\n')}\n</p>`);
  if (shot) parts.push(`<p align="center">\n  ${img(shot, 860, `${title}: screenshot`)}\n</p>`);
  return parts.join('\n\n');
}

/** Headings one level up, for a section that becomes a file of its own. */
const promote = (md) => {
  const out = [];
  for (const { line, code } of linesOf(md)) out.push(!code && /^#{3,6}\s/.test(line) ? line.slice(1) : line);
  return out.join('\n');
};

/**
 * Puts the new README together. `plan` is the model's: { description, sections: [{ action, source_ids,
 * title, content, doc }] }. Returns the README, the docs files and notes on what was moved or refused.
 */
export function composeReadme(original, plan, { repo, paths: list, corpus = '', scripts = [], picture = null, banner = false, badges = [], shot = '' }) {
  const paths = new Set(list);
  const sections = readSections(original);
  const top = readTop(sections[0]);
  const facts = { repo, paths, scripts: new Set(scripts), corpus: `${original}\n${corpus}` };
  const byId = new Map(sections.slice(1).map((s) => [s.id, s]));
  const used = new Set();
  const notes = { moved: [], rewritten: [], added: [], refused: [] };
  const docs = new Map();
  const out = []; // { title, text }
  const refuse = (title, what) => notes.refused.push(`${title}: ${what.slice(0, 3).join(', ')}`);
  const whole = (s) => out.push({ title: s.title, text: s.text });
  let intro = top.custom ? '' : top.body;

  for (const raw of Array.isArray(plan?.sections) ? plan.sections : []) {
    const all = [...new Set((Array.isArray(raw?.source_ids) ? raw.source_ids : []).map(Number))];
    const content = String(raw?.content || '').replace(/\r\n/g, '\n').trim().replace(/^##?\s+.*\n+/, '');
    const title = String(raw?.title || '').replace(/^#+\s*/, '').replace(/\n[\s\S]*/, '').trim().slice(0, 80);
    if (all.length === 1 && all[0] === 0) {
      if (top.custom || raw.action !== 'rewrite' || used.has(0)) continue;
      used.add(0);
      const bad = [...lostFacts(top.body, content), ...unbackedFacts(content, facts)];
      if (bad.length) refuse('Introduction', bad);
      else intro = content;
      continue;
    }
    const from = all.filter((id) => byId.has(id) && !used.has(id)).map((id) => byId.get(id));
    if (all.length && !from.length) continue;
    from.forEach((s) => used.add(s.id));
    if (raw.action === 'move' && from.length) {
      const doc = String(raw.doc || '').trim().toLowerCase();
      const bad = [...unbackedFacts(content, facts), ...(/^docs\/[a-z0-9][a-z0-9-]*\.md$/.test(doc) && !paths.has(doc) ? [] : [`cannot use the file "${doc}"`])];
      if (!content) bad.push('no summary');
      if (bad.length) {
        refuse(from[0].title, bad);
        from.forEach(whole);
        continue;
      }
      for (const s of from) {
        docs.set(doc, [...(docs.get(doc) || []), s]);
        notes.moved.push({ title: s.title, doc });
        out.push({ title: s.title, text: `${s === from[0] ? `${content}\n\n` : ''}➜ [${s.title.replace(/[[\]]/g, '')}](${doc})` });
      }
    } else if (raw.action === 'rewrite' && from.length) {
      const before = from.map((s) => `${s.title}\n${s.text}`).join('\n\n');
      const bad = [...lostFacts(before, `${title}\n${content}`), ...unbackedFacts(content, facts), ...(title ? [] : ['no title'])];
      if (bad.length) {
        refuse(from[0].title, bad);
        from.forEach(whole);
      } else {
        notes.rewritten.push(title);
        out.push({ title, text: content, was: from.map((s) => s.title) });
      }
    } else if (from.length) from.forEach(whole);
    else if (raw.action === 'new' && title && content) {
      const bad = unbackedFacts(content, facts);
      if (sections.some((s) => slugOf(s.title) === slugOf(title))) bad.push('there is one already');
      if (bad.length) refuse(title, bad);
      else {
        notes.added.push(title);
        out.push({ title, text: content });
      }
    }
  }
  // A section the plan forgot stays, before the closing ones.
  for (const s of byId.values()) {
    if (used.has(s.id)) continue;
    const end = out.findIndex((o) => LICENSE_RE.test(o.title) || /contribut|bidra/i.test(o.title));
    out.splice(end < 0 ? out.length : end, 0, { title: s.title, text: s.text });
  }

  let description = '';
  if (!top.custom) {
    description = top.description;
    const offered = String(plan?.description || '').replace(/\s+/g, ' ').trim();
    if (!description && offered.length >= 15 && offered.length <= MAX_DESCRIPTION && !unbackedFacts(offered, facts).length) description = offered;
  }
  const title = top.custom ? '' : top.title || repo.split('/').pop();
  const nav = out.map((s) => s.title).filter((t) => t.length <= 40 && !/table of contents|innehåll/i.test(t));
  const wanted = [START_RE, USAGE_RE, /config|inställning|konfig/i, HELP_RE];
  const navPick = nav.length <= 7 ? nav : nav.filter((t, i) => i < 3 || wanted.some((re) => re.test(t))).slice(0, 7);
  const seen = linksOf(original);
  const hero = top.custom
    ? top.text
    : heroMd({ title, description, picture, banner, badges, oldBadges: top.badges, nav: navPick, shot: shot && !seen.some((u) => targetOf(u, 'README.md') === shot) ? shot : '' });
  let readme = `${[hero, intro, ...out.map((s) => `## ${s.title}\n\n${s.text}`)].map((s) => s.trim()).filter(Boolean).join('\n\n')}\n`;

  // Point links at where things went.
  const files = [...docs].map(([path, from]) => ({
    path,
    content: from.length === 1 ? `# ${from[0].title}\n\n${promote(from[0].text)}\n` : `${from.map((s) => `# ${s.title}\n\n${promote(s.text)}`).join('\n\n')}\n`,
  }));
  const inReadme = anchorsOf(readme);
  const renamed = new Map(out.filter((s) => s.was).flatMap((s) => s.was.map((w) => [slugOf(w), slugOf(s.title)])));
  const inDocs = new Map(files.flatMap((f) => [...anchorsOf(f.content)].map((a) => [a, f.path])));
  readme = mapLinks(readme, (url) => {
    if (!url.startsWith('#')) return url;
    const slug = decode(url.slice(1)).toLowerCase();
    if (inReadme.has(slug)) return url;
    if (renamed.has(slug)) return `#${renamed.get(slug)}`;
    return inDocs.has(slug) ? `${inDocs.get(slug)}#${slug}` : url;
  });
  for (const f of files) {
    const own = anchorsOf(f.content);
    f.content = mapLinks(f.content, (url) => {
      if (url.startsWith('#')) {
        const slug = decode(url.slice(1)).toLowerCase();
        if (own.has(slug)) return url;
        if (inReadme.has(slug)) return `../README.md${url}`;
        if (renamed.has(slug)) return `../README.md#${renamed.get(slug)}`;
        return inDocs.has(slug) ? `${posix.basename(inDocs.get(slug))}#${slug}` : url;
      }
      return isRelative(url) && !url.startsWith('/') ? `../${url.replace(/^\.\//, '')}` : url;
    });
  }
  return { readme, files, notes, description, title, custom: Boolean(top.custom) };
}

/** Things only a person can add; listed in the PR, never made up. */
export function missingFor({ paths, md, isPrivate = true, hasDescription = true, description = '' }) {
  const out = [];
  if (!paths.some((p) => LICENSE_FILE_RE.test(p))) out.push('There is no LICENSE file. Without one, others may not use the code.');
  if (!screenshotIn(paths) && !/screenshot/i.test(md)) out.push('A screenshot or short GIF of it in use would help most. Save it as `.github/assets/screenshot.png`.');
  if (!hasDescription) out.push(`The repo has no description on GitHub.${description ? ` Suggestion: "${description}"` : ''}`);
  if (!isPrivate && /\b(10\.\d{1,3}|192\.168|172\.(1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}\b/.test(md)) out.push('This repo is public and its README shows internal network addresses. Check that this is what you want.');
  return out;
}

// One SVG filter for the hub page and the server's deck export. It keeps an allowlist and writes
// the markup anew, so nothing it did not understand gets through (no regex removal of bad parts).

const KEEP = new Set(
  ('svg g path rect circle ellipse line polyline polygon text tspan textpath title desc defs use symbol marker ' +
    'lineargradient radialgradient stop clippath mask pattern image style filter feblend fecolormatrix fecomponenttransfer ' +
    'fecomposite fedropshadow feflood fefunca fefuncb fefuncg fefuncr fegaussianblur femerge femergenode femorphology feoffset').split(' '),
);
/** Dropped together with everything inside them. Other unknown tags only lose the tag itself. */
const DROP_CONTENT = new Set(['script', 'foreignobject', 'iframe', 'object', 'embed', 'template', 'noscript', 'math', 'video', 'audio']);
const ATTR = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
const MAX_CHARS = 60_000;

const escText = (s) => s.replace(/</g, '&lt;').replace(/>/g, '&gt;');
const escAttr = (s) => escText(s).replace(/"/g, '&quot;');

/**
 * CSS may only point inside the drawing: no imports, outside files or escaped spellings of them.
 * The browser decodes character references after this check, so only the harmless basic ones pass.
 */
const cssOk = (css) => !/\\|@import|expression\s*\(|image-set|&(?!(?:amp|lt|gt|quot|apos);)[#a-z]|url\s*\(\s*(?!["']?#)/i.test(css);

function attrOk(tag, name, value) {
  if (!/^[a-z_][\w:.-]*$/i.test(name) || /^on/i.test(name)) return false;
  const lower = name.toLowerCase();
  if (lower === 'href' || lower === 'xlink:href') {
    if (/^#[\w:.-]+$/.test(value)) return true;
    return tag === 'image' && (/^\/uploads\/[\w./-]+$/.test(value) || /^data:image\/(?:png|jpe?g|gif|webp);base64,[\w+/=]+$/i.test(value));
  }
  if (/^(?:src|srcset|action|formaction|xml:base|srcdoc)$/.test(lower)) return false;
  return cssOk(value);
}

/** Index just past the `>` that ends the tag at `from`, skipping quoted values; -1 when it never ends. */
function tagEnd(source, from) {
  let quote = '';
  for (let i = from; i < source.length; i += 1) {
    const c = source[i];
    if (quote) {
      if (c === quote) quote = '';
    } else if (c === '"' || c === "'") quote = c;
    else if (c === '>') return i + 1;
  }
  return -1;
}

/**
 * The next piece of markup as { at, end, closing, name, rest }; name is '' for comments and the
 * like. One pass and no backtracking: the server runs this on text people and models send in.
 */
function nextTag(source, from) {
  for (let at = source.indexOf('<', from); at >= 0; at = source.indexOf('<', at + 1)) {
    const until = (mark) => {
      const i = source.indexOf(mark, at);
      return { at, end: i < 0 ? source.length : i + mark.length, name: '' };
    };
    if (source.startsWith('<!--', at)) return until('-->');
    if (source.startsWith('<![CDATA[', at)) return until(']]>');
    if (/[!?]/.test(source[at + 1] || '')) return until('>');
    const closing = source[at + 1] === '/';
    let i = at + (closing ? 2 : 1);
    if (!/[a-zA-Z]/.test(source[i] || '')) continue;
    const nameAt = i;
    while (i < source.length && !/[\s/>]/.test(source[i])) i += 1;
    const end = tagEnd(source, i);
    if (end < 0) return { at, end: source.length, name: '' }; // cut off: drop the rest
    return { at, end, closing, name: source.slice(nameAt, i), rest: source.slice(i, end - 1) };
  }
  return null;
}

/** The first <svg> in the text with only drawing elements and harmless attributes, or ''. */
export function safeSvg(raw) {
  const source = String(raw || '').slice(0, MAX_CHARS);
  const start = source.search(/<svg[\s/>]/i);
  if (start < 0) return '';
  const open = [];
  let out = '';
  let last = start;
  for (let m = nextTag(source, start); m; m = nextTag(source, last)) {
    const inStyle = open.at(-1)?.toLowerCase() === 'style';
    const text = source.slice(last, m.at);
    const { closing, name, rest } = m;
    const tag = name.toLowerCase();
    if (open.length && (!inStyle || cssOk(text))) out += escText(text);
    // Whatever is removed inside a style leaves a space, so checked pieces can't join into "@import" or "url(".
    if (inStyle && !(closing && tag === 'style')) out += ' ';
    last = m.end;
    if (!name) continue;
    if (closing) {
      const at = open.findLastIndex((t) => t.toLowerCase() === tag);
      if (at >= 0) while (open.length > at) out += `</${open.pop()}>`;
      if (!open.length) return out;
      continue;
    }
    const selfClosed = /\/\s*$/.test(rest);
    if (DROP_CONTENT.has(tag)) {
      if (selfClosed) continue;
      const end = source.slice(last).search(new RegExp(`</${tag}[\\s>]`, 'i'));
      if (end < 0) break;
      last += end;
      continue;
    }
    // A style holds only text. An empty <style/> is dropped: inside title/desc the browser parses
    // by HTML rules and ignores the slash, so the unchecked text after it would become CSS.
    if (inStyle || !KEEP.has(tag) || (tag === 'style' && selfClosed)) continue;
    let attrs = '';
    const seen = new Set();
    for (const [, key, dq, sq, bare] of rest.matchAll(ATTR)) {
      const value = dq ?? sq ?? bare ?? '';
      if (seen.has(key.toLowerCase()) || !attrOk(tag, key, value)) continue;
      seen.add(key.toLowerCase());
      attrs += ` ${key}="${escAttr(value)}"`;
    }
    out += `<${name}${attrs}${selfClosed ? '/' : ''}>`;
    if (!selfClosed) open.push(name);
    else if (!open.length) return out;
  }
  while (open.length) out += `</${open.pop()}>`;
  return out;
}

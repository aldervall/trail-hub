import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fetchPublic } from './web-search.js';

const MAX_REDIRECTS = 5;
const MIME_TO_EXT = {
  'image/svg+xml': '.svg',
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'image/x-icon': '.ico',
  'image/vnd.microsoft.icon': '.ico',
};

/** Adds https:// when it is missing. Which hosts may be reached is checked by fetchPublic, on every hop. */
function validateUrl(raw) {
  let str = String(raw || '').trim();
  if (!str) throw new Error('Website URL is required');
  if (!/^https?:\/\//i.test(str)) str = `https://${str}`;
  const u = new URL(str);
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new Error('Only http and https URLs are supported');
  }
  return u;
}

const NAMED_ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', nbsp: ' ' };

/** Decodes each entity once, in a single pass, so `&amp;lt;` becomes `&lt;` and not `<`. */
function decodeHtmlEntities(str) {
  return String(str || '')
    .replace(/&(?:#(\d+)|#[xX]([0-9a-fA-F]+)|(amp|lt|gt|quot|nbsp));/g, (match, dec, hex, name) => {
      if (name) return NAMED_ENTITIES[name];
      const code = dec ? Number.parseInt(dec, 10) : Number.parseInt(hex, 16);
      // String.fromCodePoint throws above 0x10FFFF
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    })
    .replace(/\s+/g, ' ')
    .trim();
}

function parseAttrs(tag) {
  const attrs = {};
  const re = /([a-zA-Z0-9_:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g;
  let m;
  while ((m = re.exec(tag))) {
    attrs[m[1].toLowerCase()] = m[2] ?? m[3] ?? m[4] ?? '';
  }
  return attrs;
}

function resolveAbsUrl(href, baseUrl) {
  const url = decodeHtmlEntities(href);
  if (!url || url.startsWith('data:') || url.startsWith('javascript:')) return null;
  try {
    return new URL(url, baseUrl).toString();
  } catch {
    return null;
  }
}

function normalizeHex6(raw) {
  const s = String(raw || '').trim();
  if (/^#[0-9a-fA-F]{6}$/.test(s)) return s.toUpperCase();
  if (/^#[0-9a-fA-F]{3}$/.test(s)) {
    const [, r, g, b] = s;
    return `#${r}${r}${g}${g}${b}${b}`.toUpperCase();
  }
  return null;
}

function hexLuminance(hex) {
  const r = Number.parseInt(hex.slice(1, 3), 16) / 255;
  const g = Number.parseInt(hex.slice(3, 5), 16) / 255;
  const b = Number.parseInt(hex.slice(5, 7), 16) / 255;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function hexSaturation(hex) {
  const r = Number.parseInt(hex.slice(1, 3), 16) / 255;
  const g = Number.parseInt(hex.slice(3, 5), 16) / 255;
  const b = Number.parseInt(hex.slice(5, 7), 16) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  return max === 0 ? 0 : (max - min) / max;
}

function extractCssColors(cssText, themeColors = []) {
  const roleHints = { background: null, surface: null, accent: null, text: null };
  const counts = new Map();

  for (const tc of themeColors) {
    const h = normalizeHex6(tc);
    if (h) counts.set(h, (counts.get(h) || 0) + 12);
  }

  // Inspect CSS custom properties first for semantic role hints
  const varRe = /--([a-zA-Z0-9_-]+)\s*:\s*(#[0-9a-fA-F]{3,6})\b/g;
  let vm;
  while ((vm = varRe.exec(cssText))) {
    const name = vm[1].toLowerCase();
    const hex = normalizeHex6(vm[2]);
    if (!hex) continue;
    counts.set(hex, (counts.get(hex) || 0) + 6);
    const isText = /(^|-)(text|fg|foreground|ink)($|-)/.test(name);
    if (!roleHints.background && /(^|-)(bg|background|canvas)($|-)/.test(name)) {
      roleHints.background = hex;
    } else if (!roleHints.surface && /(surface|card|panel|elevated)/.test(name)) {
      roleHints.surface = hex;
    } else if (!roleHints.accent && !isText && /(accent|primary|brand|highlight|cta)/.test(name)) {
      roleHints.accent = hex;
    } else if (!roleHints.text && isText) {
      roleHints.text = hex;
    }
  }

  const hexRe = /#(?:[0-9a-fA-F]{6}|[0-9a-fA-F]{3})\b/g;
  let hm;
  while ((hm = hexRe.exec(cssText))) {
    const hex = normalizeHex6(hm[0]);
    if (!hex) continue;
    counts.set(hex, (counts.get(hex) || 0) + 1);
  }

  const sorted = [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([hex]) => hex);

  if (!sorted.length) return [];

  const accent =
    roleHints.accent ||
    sorted.find((h) => hexSaturation(h) > 0.35 && hexLuminance(h) > 0.08 && hexLuminance(h) < 0.85) ||
    sorted[0];

  const bg =
    roleHints.background ||
    sorted.find((h) => h !== accent && (hexLuminance(h) < 0.22 || hexLuminance(h) > 0.90)) ||
    '#091522';

  const bgIsDark = hexLuminance(bg) < 0.45;
  const text =
    roleHints.text ||
    sorted.find((h) => (bgIsDark ? hexLuminance(h) > 0.78 : hexLuminance(h) < 0.25)) ||
    (bgIsDark ? '#F3F6F9' : '#111827');

  const surface =
    roleHints.surface ||
    sorted.find(
      (h) =>
        h !== bg &&
        h !== accent &&
        h !== text &&
        (bgIsDark
          ? hexLuminance(h) > hexLuminance(bg) && hexLuminance(h) < 0.38
          : hexLuminance(h) < hexLuminance(bg) && hexLuminance(h) > 0.75),
    ) ||
    (bgIsDark ? '#142334' : '#E5E7EB');

  return [
    { name: 'Background', hex: bg, role: 'background', share: 50 },
    { name: 'Surface', hex: surface, role: 'surface', share: 20 },
    { name: 'Brand Accent', hex: accent, role: 'accent', share: 15 },
    { name: 'Primary Text', hex: text, role: 'text', share: 15 },
  ];
}

function extractFonts(html, cssText) {
  const found = [];
  const seen = new Set();

  const addFont = (name, role) => {
    const clean = String(name || '')
      .replace(/['"]/g, '')
      .replace(/\+/g, ' ')
      .trim();
    if (
      !clean ||
      /^(system-ui|sans-serif|serif|monospace|inherit|initial|unset|-apple-system|blinkmacsystemfont|segoe ui|arial|helvetica|ui-monospace|ui-sans-serif|var\()/i.test(
        clean,
      )
    ) {
      return;
    }
    const key = clean.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    found.push({
      name: clean,
      role,
      fallback: role === 'code' ? 'ui-monospace, monospace' : 'system-ui, sans-serif',
    });
  };

  // Google Fonts links
  const gfRe = /fonts\.googleapis\.com\/css2?\?[^"'<>]+/gi;
  let gm;
  while ((gm = gfRe.exec(html))) {
    const famRe = /family=([^&:;|"'<>]+)/gi;
    let fm;
    while ((fm = famRe.exec(gm[0]))) {
      let fam;
      try {
        fam = decodeURIComponent(fm[1]);
      } catch {
        continue; // malformed percent sequence: skip this family only
      }
      const role = /mono|code/i.test(fam)
        ? 'code'
        : found.length === 0
          ? 'heading'
          : 'body';
      addFont(fam, role);
    }
  }

  // CSS font-family declarations
  const ffRe = /font-family\s*:\s*([^;{}]+)/gi;
  let cm;
  while ((cm = ffRe.exec(cssText))) {
    const first = cm[1].replace(/\s*!\s*important\s*$/i, '').split(',')[0];
    const role = /mono|code/i.test(cm[1])
      ? 'code'
      : found.some((f) => f.role === 'heading')
        ? 'body'
        : 'heading';
    addFont(first, role);
  }

  return found.slice(0, 4);
}

function extractLogoCandidates(html, baseUrl) {
  const candidates = [];
  const seen = new Set();

  const push = (rawUrl, source, priority) => {
    const abs = resolveAbsUrl(rawUrl, baseUrl);
    if (!abs || seen.has(abs)) return;
    seen.add(abs);
    candidates.push({ url: abs, source, priority });
  };

  // 1. <img> tags mentioning logo or brand
  const imgRe = /<img\b[^>]*>/gi;
  let m;
  while ((m = imgRe.exec(html))) {
    const a = parseAttrs(m[0]);
    const hint = `${a.src || ''} ${a.alt || ''} ${a.class || ''} ${a.id || ''}`.toLowerCase();
    if (a.src && /(logo|brand|mark|wordmark)/.test(hint)) {
      const isSvg = /\.svg(\?|$)/i.test(a.src);
      push(a.src, 'img-logo', isSvg ? 100 : 90);
    }
  }

  // 2. <link> icons
  const linkRe = /<link\b[^>]*>/gi;
  while ((m = linkRe.exec(html))) {
    const a = parseAttrs(m[0]);
    const rel = (a.rel || '').toLowerCase();
    if (!a.href) continue;
    if (rel.includes('icon')) {
      const isSvg = (a.type || '').includes('svg') || /\.svg(\?|$)/i.test(a.href);
      const isApple = rel.includes('apple-touch-icon');
      push(a.href, isApple ? 'apple-touch-icon' : 'favicon', isSvg ? 85 : isApple ? 75 : 65);
    }
  }

  // 3. og:image / twitter:image
  const metaRe = /<meta\b[^>]*>/gi;
  while ((m = metaRe.exec(html))) {
    const a = parseAttrs(m[0]);
    const prop = (a.property || a.name || '').toLowerCase();
    if ((prop === 'og:image' || prop === 'twitter:image') && a.content) {
      push(a.content, prop, 55);
    }
  }

  // 4. Standard /favicon.ico fallback
  push('/favicon.ico', 'default-favicon', 20);

  return candidates.sort((a, b) => b.priority - a.priority);
}

/** Reads a body until it ends or passes maxBytes, then drops the rest. A longer result means it was over the limit. */
async function readCapped(res, maxBytes) {
  if (!res.body) return Buffer.alloc(0);
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  while (total <= maxBytes) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.length;
  }
  reader.cancel().catch(() => {});
  return Buffer.concat(chunks);
}

/** Reads a body as text, cut off at maxBytes. */
async function readText(res, maxBytes) {
  return new TextDecoder().decode((await readCapped(res, maxBytes)).subarray(0, maxBytes));
}

export async function downloadLogoToUploads(imageUrl, uploadsDir, fetchImpl = fetch, { lookup, maxBytes = 4 * 1024 * 1024 } = {}) {
  const u = validateUrl(imageUrl);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const { res } = await fetchPublic(
      u.href,
      { signal: controller.signal, headers: { 'User-Agent': 'TrailHub-BrandFetcher/1.0' } },
      { fetchImpl, lookup, maxRedirects: MAX_REDIRECTS },
    );
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const contentType = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    // Some sites answer unknown paths with their index page, so the extension in the URL proves nothing
    if (contentType === 'text/html') throw new Error('Logo address returned a web page, not an image');
    let ext = MIME_TO_EXT[contentType];
    if (!ext) {
      const pathLower = u.pathname.toLowerCase();
      if (pathLower.endsWith('.svg')) ext = '.svg';
      else if (pathLower.endsWith('.png')) ext = '.png';
      else if (pathLower.endsWith('.webp')) ext = '.webp';
      else if (pathLower.endsWith('.jpg') || pathLower.endsWith('.jpeg')) ext = '.jpg';
      else if (pathLower.endsWith('.ico')) ext = '.ico';
    }
    if (!ext) throw new Error(`Unsupported logo content type: ${contentType || 'unknown'}`);

    const buf = await readCapped(res, maxBytes);
    if (!buf.length || buf.length > maxBytes) {
      throw new Error('Logo file is empty or exceeds 4MB');
    }
    // Sanity check for SVG text not being HTML error page
    if (ext === '.svg' && !buf.toString('utf8', 0, 512).toLowerCase().includes('<svg')) {
      throw new Error('Downloaded SVG is not valid SVG markup');
    }

    const filename = `brand-${randomUUID()}${ext}`;
    writeFileSync(join(uploadsDir, filename), buf);
    return `/uploads/${filename}`;
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchBrandFromWebsite(rawUrl, uploadsDir, fetchImpl = fetch, { lookup } = {}) {
  const targetUrl = validateUrl(rawUrl);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 9000);

  let html = '';
  let finalUrl = targetUrl.toString();
  try {
    const { res, url } = await fetchPublic(
      targetUrl.href,
      {
        signal: controller.signal,
        headers: {
          'User-Agent': 'TrailHub-BrandFetcher/1.0',
          Accept: 'text/html,application/xhtml+xml',
        },
      },
      { fetchImpl, lookup, maxRedirects: MAX_REDIRECTS },
    );
    if (!res.ok) throw new Error(`Site returned HTTP ${res.status}`);
    finalUrl = url;
    html = await readText(res, 1_500_000);
  } finally {
    clearTimeout(timer);
  }

  // Extract metadata
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const pageTitle = titleMatch ? decodeHtmlEntities(titleMatch[1]) : '';

  let description = '';
  let siteName = '';
  const themeColors = [];
  const metaRe = /<meta\b[^>]*>/gi;
  let mm;
  while ((mm = metaRe.exec(html))) {
    const a = parseAttrs(mm[0]);
    const name = (a.name || a.property || '').toLowerCase();
    if ((name === 'description' || name === 'og:description') && a.content && !description) {
      description = decodeHtmlEntities(a.content);
    } else if (name === 'og:site_name' && a.content && !siteName) {
      siteName = decodeHtmlEntities(a.content);
    } else if (name === 'theme-color' && a.content) {
      themeColors.push(a.content);
    }
  }

  // Collect inline styles + up to 3 same-origin linked stylesheets
  let cssText = '';
  const styleRe = /<style\b[^>]*>([\s\S]*?)<\/style>/gi;
  let sm;
  while ((sm = styleRe.exec(html))) {
    cssText += `\n${sm[1]}`;
  }

  const origin = new URL(finalUrl).origin;
  const cssLinks = [];
  const linkRe = /<link\b[^>]*>/gi;
  let lm;
  while ((lm = linkRe.exec(html))) {
    const a = parseAttrs(lm[0]);
    const rel = (a.rel || '').toLowerCase();
    if (rel.includes('stylesheet') && a.href) {
      const abs = resolveAbsUrl(a.href, finalUrl);
      if (abs && new URL(abs).origin === origin && !cssLinks.includes(abs)) {
        cssLinks.push(abs);
      }
    }
  }

  for (const cssUrl of cssLinks.slice(0, 3)) {
    try {
      const { res: cRes } = await fetchPublic(
        cssUrl,
        { headers: { 'User-Agent': 'TrailHub-BrandFetcher/1.0' }, signal: AbortSignal.timeout(8000) },
        { fetchImpl, lookup, maxRedirects: MAX_REDIRECTS },
      );
      if (cRes.ok) {
        cssText += `\n${await readText(cRes, 250_000)}`;
      }
    } catch {
      /* ignore unreachable stylesheet */
    }
  }

  const logoCandidates = extractLogoCandidates(html, finalUrl);
  let downloadedLogo = '';
  for (const cand of logoCandidates.slice(0, 5)) {
    try {
      downloadedLogo = await downloadLogoToUploads(cand.url, uploadsDir, fetchImpl, { lookup });
      if (downloadedLogo) break;
    } catch {
      /* try next candidate */
    }
  }

  const colors = extractCssColors(cssText, themeColors);
  const fonts = extractFonts(html, cssText);

  return {
    website: finalUrl,
    siteName: siteName || pageTitle,
    tagline: description || pageTitle,
    logo_url: downloadedLogo,
    logo_candidates: logoCandidates.slice(0, 8),
    colors,
    fonts,
  };
}

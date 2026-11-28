import { randomUUID } from 'node:crypto';
import { defaultBrand, nowIso, serializeBrand, serializeDeck, slugify } from './db.js';
import { logActivity } from './auth.js';
import { listLearnings } from './memory.js';

export function getBrand(db, workspaceId) {
  const row = db.prepare('SELECT * FROM brands WHERE workspace_id = ?').get(workspaceId);
  return serializeBrand(row, workspaceId);
}

export function upsertBrand(db, workspaceId, user, payload) {
  const current = getBrand(db, workspaceId);
  const website = payload.website !== undefined ? String(payload.website || '').trim() : current.website;
  const tagline = payload.tagline !== undefined ? String(payload.tagline || '').trim() : current.tagline;
  const logoUrl = payload.logo_url !== undefined ? String(payload.logo_url || '').trim() : current.logo_url;

  const colors = Array.isArray(payload.colors)
    ? payload.colors
        .map((c) => ({
          name: String(c.name || 'Color').trim(),
          hex: normalizeHex(c.hex),
          role: String(c.role || 'accent').trim(),
          share: Math.max(0, Math.min(100, Number(c.share) || 0)),
        }))
        .filter((c) => c.hex)
    : current.colors;

  const fonts = Array.isArray(payload.fonts)
    ? payload.fonts
        .map((f) => ({
          name: String(f.name || '').trim(),
          role: String(f.role || 'body').trim(),
          fallback: String(f.fallback || 'system-ui, sans-serif').trim(),
        }))
        .filter((f) => f.name)
    : current.fonts;

  const voice = Array.isArray(payload.voice)
    ? payload.voice
        .map((v) => ({
          trait: String(v.trait || '').trim(),
          not_opposite: String(v.not_opposite || '').trim(),
          quote: String(v.quote || '').trim(),
        }))
        .filter((v) => v.trait)
    : current.voice;

  const offBrand = Array.isArray(payload.off_brand)
    ? payload.off_brand.map((s) => String(s || '').trim()).filter(Boolean)
    : current.off_brand;

  const ts = nowIso();
  db.prepare(
    `INSERT INTO brands (
      workspace_id, website, tagline, logo_url, colors_json, fonts_json, voice_json, off_brand_json, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(workspace_id) DO UPDATE SET
      website = excluded.website,
      tagline = excluded.tagline,
      logo_url = excluded.logo_url,
      colors_json = excluded.colors_json,
      fonts_json = excluded.fonts_json,
      voice_json = excluded.voice_json,
      off_brand_json = excluded.off_brand_json,
      updated_at = excluded.updated_at`,
  ).run(
    workspaceId,
    website,
    tagline,
    logoUrl,
    JSON.stringify(colors.length ? colors : defaultBrand(workspaceId).colors),
    JSON.stringify(fonts.length ? fonts : defaultBrand(workspaceId).fonts),
    JSON.stringify(voice),
    JSON.stringify(offBrand),
    ts,
  );

  logActivity(db, {
    workspaceId,
    userId: user?.id || null,
    kind: 'brand_updated',
    targetId: workspaceId,
    summary: `Updated brand kit (${website || 'workspace brand'})`,
  });

  return getBrand(db, workspaceId);
}

function normalizeHex(val) {
  const s = String(val || '').trim();
  if (/^#[0-9a-fA-F]{6}$/.test(s) || /^#[0-9a-fA-F]{3}$/.test(s)) return s.toUpperCase();
  if (/^[0-9a-fA-F]{6}$/.test(s)) return `#${s.toUpperCase()}`;
  return '';
}

export function starterSlides(title, subtitle = '') {
  return [
    {
      id: randomUUID(),
      layout: 'cover',
      eyebrow: 'PRODUCT OVERVIEW',
      title: title || 'New Marketing Deck',
      subtitle: subtitle || 'Clear value proposition tailored to your brand.',
      bullets: [],
      metrics: [],
      quote: '',
      quoteAuthor: '',
      cta: '',
      speakerNotes: 'Introduce the core problem and why this project matters.',
    },
    {
      id: randomUUID(),
      layout: 'bullets',
      eyebrow: 'THE PROBLEM',
      title: 'What slows teams down today',
      subtitle: 'Three friction points we eliminate out of the box.',
      bullets: [
        'Context scattered across devices and chats',
        'Repeated explanations every session',
        'Inconsistent collateral across projects',
      ],
      metrics: [],
      quote: '',
      quoteAuthor: '',
      cta: '',
      speakerNotes: 'Keep this concrete and grounded in real workflows.',
    },
    {
      id: randomUUID(),
      layout: 'metrics',
      eyebrow: 'TRACTION & IMPACT',
      title: 'Built for speed and clarity',
      subtitle: 'Key numbers that prove the shift.',
      bullets: [],
      metrics: [
        { value: '10×', label: 'Faster onboarding across devices' },
        { value: '100%', label: 'Self-hosted data ownership' },
        { value: '1 Vol', label: 'Portable Docker backup' },
      ],
      quote: '',
      quoteAuthor: '',
      cta: '',
      speakerNotes: 'Replace placeholder metrics with real project numbers.',
    },
    {
      id: randomUUID(),
      layout: 'cta',
      eyebrow: 'NEXT STEPS',
      title: 'Ready to try it?',
      subtitle: 'Get started in minutes with your own workspace.',
      bullets: [],
      metrics: [],
      quote: '',
      quoteAuthor: '',
      cta: 'Explore the live demo →',
      speakerNotes: 'Close with one unmistakable call to action.',
    },
  ];
}

/**
 * Safely sanitizes inline SVG markup for diagrams/flowcharts on slides.
 * Strips scripts, event handlers, foreignObject, iframes, and javascript: URIs.
 */
export function sanitizeSvg(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  const match = s.match(/<svg\b[\s\S]*?<\/svg>/i);
  if (!match) return '';
  let svg = match[0];
  svg = svg.replace(/<script\b[\s\S]*?<\/script>/gi, '');
  svg = svg.replace(/<foreignObject\b[\s\S]*?<\/foreignObject>/gi, '');
  svg = svg.replace(/<(?:iframe|object|embed|link|meta)\b[^>]*>[\s\S]*?<\/(?:iframe|object|embed|link|meta)>/gi, '');
  svg = svg.replace(/<(?:iframe|object|embed|link|meta)\b[^>]*\/?>/gi, '');
  svg = svg.replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '');
  svg = svg.replace(/(?:href|xlink:href)\s*=\s*["']\s*javascript:[^"']*["']/gi, '');
  return svg.slice(0, 60_000);
}

function sanitizeImageUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (s.startsWith('/uploads/') || /^https?:\/\//i.test(s)) return s;
  return '';
}

function sanitizeSlide(s) {
  const validLayouts = ['cover', 'bullets', 'two-col', 'metrics', 'quote', 'cta', 'image-split', 'image-full'];
  return {
    id: String(s?.id || randomUUID()),
    layout: validLayouts.includes(s?.layout) ? s.layout : 'bullets',
    eyebrow: String(s?.eyebrow || '').trim(),
    title: String(s?.title || 'Untitled Slide').trim(),
    subtitle: String(s?.subtitle || '').trim(),
    bullets: Array.isArray(s?.bullets)
      ? s.bullets.map((b) => String(b || '').trim()).filter(Boolean)
      : [],
    rightTitle: String(s?.rightTitle || '').trim(),
    rightBullets: Array.isArray(s?.rightBullets)
      ? s.rightBullets.map((b) => String(b || '').trim()).filter(Boolean)
      : [],
    metrics: Array.isArray(s?.metrics)
      ? s.metrics
          .map((m) => ({
            value: String(m?.value || '').trim(),
            label: String(m?.label || '').trim(),
          }))
          .filter((m) => m.value || m.label)
      : [],
    quote: String(s?.quote || '').trim(),
    quoteAuthor: String(s?.quoteAuthor || '').trim(),
    cta: String(s?.cta || '').trim(),
    imageUrl: sanitizeImageUrl(s?.imageUrl),
    imageCaption: String(s?.imageCaption || '').trim(),
    imageFit: s?.imageFit === 'cover' ? 'cover' : 'contain',
    diagramSvg: sanitizeSvg(s?.diagramSvg),
    speakerNotes: String(s?.speakerNotes || '').trim(),
  };
}

export function listMediaAssets(db, workspaceId) {
  return db
    .prepare('SELECT id, workspace_id, label, url, created_at FROM media_assets WHERE workspace_id = ? ORDER BY created_at DESC')
    .all(workspaceId);
}

export function createMediaAsset(db, workspaceId, user, { label, url }) {
  const id = randomUUID();
  const ts = nowIso();
  const cleanLabel = String(label || 'Screenshot').trim().slice(0, 120);
  db.prepare(
    'INSERT INTO media_assets (id, workspace_id, label, url, uploaded_by, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(id, workspaceId, cleanLabel, url, user?.id || null, ts);
  return db.prepare('SELECT id, workspace_id, label, url, created_at FROM media_assets WHERE id = ?').get(id);
}

export function deleteMediaAsset(db, workspaceId, id) {
  const info = db.prepare('DELETE FROM media_assets WHERE id = ? AND workspace_id = ?').run(id, workspaceId);
  return info.changes > 0;
}

export function listDecks(db, workspaceId) {
  const rows = db
    .prepare('SELECT * FROM decks WHERE workspace_id = ? ORDER BY updated_at DESC')
    .all(workspaceId);
  return rows.map(serializeDeck);
}

export function getDeck(db, workspaceId, idOrSlug) {
  const row = db
    .prepare('SELECT * FROM decks WHERE workspace_id = ? AND (id = ? OR slug = ?)')
    .get(workspaceId, idOrSlug, idOrSlug);
  return serializeDeck(row);
}

export function createDeck(db, workspaceId, user, payload) {
  const title = String(payload.title || '').trim();
  if (!title) throw new Error('title is required');
  const subtitle = String(payload.subtitle || '').trim();
  const audience = String(payload.audience || '').trim();
  const notes = String(payload.notes || '').trim();

  let slug = slugify(payload.slug || title);
  let i = 2;
  const check = db.prepare('SELECT 1 FROM decks WHERE workspace_id = ? AND slug = ?');
  while (check.get(workspaceId, slug)) {
    slug = `${slugify(payload.slug || title)}-${i++}`;
  }

  const slides =
    Array.isArray(payload.slides) && payload.slides.length
      ? payload.slides.map(sanitizeSlide)
      : starterSlides(title, subtitle);

  const feedback = Array.isArray(payload.feedback)
    ? payload.feedback.map((f) => ({
        id: String(f.id || randomUUID()),
        text: String(f.text || '').trim(),
        resolved: Boolean(f.resolved),
        created_at: f.created_at || nowIso(),
      }))
    : [];

  const id = randomUUID();
  const ts = nowIso();
  db.prepare(
    `INSERT INTO decks (
      id, workspace_id, slug, title, subtitle, audience, notes, slides_json, feedback_json,
      created_by, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    workspaceId,
    slug,
    title,
    subtitle,
    audience,
    notes,
    JSON.stringify(slides),
    JSON.stringify(feedback),
    user?.id || null,
    ts,
    ts,
  );

  logActivity(db, {
    workspaceId,
    userId: user?.id || null,
    kind: 'deck_created',
    targetId: id,
    summary: `Created slide deck: ${title}`,
  });

  return getDeck(db, workspaceId, id);
}

export function updateDeck(db, workspaceId, idOrSlug, user, payload) {
  const current = getDeck(db, workspaceId, idOrSlug);
  if (!current) return null;

  const title = payload.title !== undefined ? String(payload.title).trim() : current.title;
  if (!title) throw new Error('title cannot be empty');
  const subtitle = payload.subtitle !== undefined ? String(payload.subtitle).trim() : current.subtitle;
  const audience = payload.audience !== undefined ? String(payload.audience).trim() : current.audience;
  const notes = payload.notes !== undefined ? String(payload.notes).trim() : current.notes;
  const slides = Array.isArray(payload.slides)
    ? payload.slides.map(sanitizeSlide)
    : current.slides;
  const feedback = Array.isArray(payload.feedback)
    ? payload.feedback
        .map((f) => ({
          id: String(f.id || randomUUID()),
          text: String(f.text || '').trim(),
          resolved: Boolean(f.resolved),
          created_at: f.created_at || nowIso(),
        }))
        .filter((f) => f.text)
    : current.feedback;

  const ts = nowIso();
  db.prepare(
    `UPDATE decks
     SET title = ?, subtitle = ?, audience = ?, notes = ?, slides_json = ?, feedback_json = ?, updated_at = ?
     WHERE id = ? AND workspace_id = ?`,
  ).run(
    title,
    subtitle,
    audience,
    notes,
    JSON.stringify(slides),
    JSON.stringify(feedback),
    ts,
    current.id,
    workspaceId,
  );

  logActivity(db, {
    workspaceId,
    userId: user?.id || null,
    kind: 'deck_updated',
    targetId: current.id,
    summary: `Updated slide deck: ${title} (${slides.length} slides)`,
  });

  return getDeck(db, workspaceId, current.id);
}

export function deleteDeck(db, workspaceId, idOrSlug, user) {
  const current = getDeck(db, workspaceId, idOrSlug);
  if (!current) return false;
  db.prepare('DELETE FROM decks WHERE id = ? AND workspace_id = ?').run(current.id, workspaceId);
  logActivity(db, {
    workspaceId,
    userId: user?.id || null,
    kind: 'deck_deleted',
    targetId: current.id,
    summary: `Deleted slide deck: ${current.title}`,
  });
  return true;
}

export const PREPARED_DECK_SLUG = 'prepared-overview';

export function buildPreparedSlides(workspace, brand, learnings = []) {
  const rules = learnings.filter((l) => l.always_follow);
  const highlights = learnings.filter((l) => l.kind !== 'skill' && !l.always_follow).slice(0, 4);
  const skills = learnings.filter((l) => l.kind === 'skill');

  const slides = [
    {
      id: randomUUID(),
      layout: 'cover',
      eyebrow: 'PREPARED PRESENTATION',
      title: workspace.name,
      subtitle:
        brand.tagline ||
        workspace.description ||
        'Brand-aligned project overview ready to present and iterate.',
      bullets: [],
      metrics: [],
      quote: '',
      quoteAuthor: '',
      cta: '',
      speakerNotes: `Auto-prepared deck for ${workspace.name}. Update the Brand Kit or memories and click Sync Prepared Deck to refresh.`,
    },
    {
      id: randomUUID(),
      layout: 'metrics',
      eyebrow: 'AT A GLANCE',
      title: `${workspace.name} snapshot`,
      subtitle: brand.website || 'Live metrics from your workspace memory and brand kit.',
      bullets: [],
      metrics: [
        { value: String(learnings.length), label: 'Saved team memories' },
        { value: String(rules.length), label: 'Always-follow guardrails' },
        { value: String((brand.colors || []).length), label: 'Brand palette colors' },
      ],
      quote: '',
      quoteAuthor: '',
      cta: '',
      speakerNotes: 'Replace or expand these metrics with product KPIs as your project grows.',
    },
  ];

  if (rules.length || (brand.off_brand || []).length) {
    slides.push({
      id: randomUUID(),
      layout: 'two-col',
      eyebrow: 'BRAND & PRODUCT PRINCIPLES',
      title: 'How we build and communicate',
      subtitle: 'Core guardrails and voice guidelines enforced across every session.',
      bullets: rules.length
        ? rules.slice(0, 4).map((r) => r.title)
        : (brand.voice || []).map((v) => `${v.trait}${v.not_opposite ? ` (not ${v.not_opposite})` : ''}`),
      rightTitle: 'Off-Brand / Avoid',
      rightBullets:
        (brand.off_brand || []).length
          ? brand.off_brand.slice(0, 4)
          : ['Inconsistent styling', 'Unverified claims'],
      metrics: [],
      quote: '',
      quoteAuthor: '',
      cta: '',
      speakerNotes: 'Backed directly by your workspace always_follow rules and off-brand list.',
    });
  }

  if (highlights.length) {
    slides.push({
      id: randomUUID(),
      layout: 'bullets',
      eyebrow: 'KEY DECISIONS & HIGHLIGHTS',
      title: 'What makes this project work',
      subtitle: workspace.repos?.length ? `Repositories: ${workspace.repos.join(', ')}` : '',
      bullets: highlights.map((h) => h.title),
      metrics: [],
      quote: '',
      quoteAuthor: '',
      cta: '',
      speakerNotes: 'Pulled from top-ranked workspace learnings.',
    });
  }

  if (brand.voice?.length && brand.voice[0].quote) {
    slides.push({
      id: randomUUID(),
      layout: 'quote',
      eyebrow: 'BRAND VOICE',
      title: brand.voice[0].trait,
      subtitle: '',
      bullets: [],
      metrics: [],
      quote: brand.voice[0].quote,
      quoteAuthor: `${workspace.name}${brand.website ? ` · ${brand.website}` : ''}`,
      cta: '',
      speakerNotes: 'Anchor slide showcasing the brand voice.',
    });
  }

  slides.push({
    id: randomUUID(),
    layout: 'cta',
    eyebrow: skills.length ? `TEAM SKILLS READY (${skills.length})` : 'NEXT STEPS',
    title: `Explore ${workspace.name}`,
    subtitle: brand.tagline || 'Ready to present, iterate, or export to PDF.',
    bullets: [],
    metrics: [],
    quote: '',
    quoteAuthor: '',
    cta: brand.website || 'Open Live Workspace →',
    speakerNotes: 'Close with your primary website or demo link.',
  });

  return slides;
}

/**
 * Guarantees every workspace always has a prepared brand-styled presentation.
 * When `forceRegenerate` is true, refreshes its slides from the latest Brand Kit & memories.
 */
export function ensurePreparedDeck(db, workspace, user = null, { forceRegenerate = false } = {}) {
  const existing = getDeck(db, workspace.id, PREPARED_DECK_SLUG);
  if (existing && !forceRegenerate) return existing;

  const brand = getBrand(db, workspace.id);
  const learnings = listLearnings(db, workspace.id, { status: 'active' });
  const slides = buildPreparedSlides(workspace, brand, learnings);
  const payload = {
    slug: PREPARED_DECK_SLUG,
    title: `${workspace.name} — Brand Presentation`,
    subtitle: brand.tagline || workspace.description || '',
    audience: 'Stakeholders & Marketing',
    slides,
  };

  if (existing) {
    return updateDeck(db, workspace.id, existing.id, user, payload);
  }
  return createDeck(db, workspace.id, user, payload);
}

function esc(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function pickBrandColor(brand, role, fallback) {
  const found = (brand.colors || []).find((c) => c.role.toLowerCase() === role);
  return found?.hex || fallback;
}

function pickBrandFont(brand, role, fallback) {
  const found = (brand.fonts || []).find((f) => f.role.toLowerCase() === role);
  return found ? `'${found.name}', ${found.fallback || fallback}` : fallback;
}

/**
 * Generates a self-contained, brand-styled interactive HTML slide deck
 * with keyboard navigation, progress bar, and print-to-PDF landscape CSS.
 */
export function renderDeckHtml(deck, brand, workspaceName = '') {
  const bg = pickBrandColor(brand, 'background', '#091522');
  const surface = pickBrandColor(brand, 'surface', '#122234');
  const accent = pickBrandColor(brand, 'accent', '#E5534B');
  const text = pickBrandColor(brand, 'text', '#F3F6F9');
  const headingFont = pickBrandFont(brand, 'heading', 'system-ui, sans-serif');
  const bodyFont = pickBrandFont(brand, 'body', 'system-ui, sans-serif');

  const slideSections = (deck.slides || [])
    .map((s, idx) => {
      let bodyHtml = '';
      if (s.layout === 'cover') {
        bodyHtml = `
          <div class="cover-inner">
            ${s.eyebrow ? `<div class="eyebrow">${esc(s.eyebrow)}</div>` : ''}
            <h1>${esc(s.title)}</h1>
            ${s.subtitle ? `<p class="subtitle">${esc(s.subtitle)}</p>` : ''}
            ${brand.website ? `<div class="cover-meta">${esc(brand.website)}</div>` : ''}
          </div>`;
      } else if (s.layout === 'metrics') {
        const cards = (s.metrics || [])
          .map(
            (m) => `
            <div class="metric-card">
              <div class="metric-val">${esc(m.value)}</div>
              <div class="metric-lbl">${esc(m.label)}</div>
            </div>`,
          )
          .join('');
        bodyHtml = `
          ${s.eyebrow ? `<div class="eyebrow">${esc(s.eyebrow)}</div>` : ''}
          <h2>${esc(s.title)}</h2>
          ${s.subtitle ? `<p class="subtitle">${esc(s.subtitle)}</p>` : ''}
          <div class="metrics-grid">${cards}</div>`;
      } else if (s.layout === 'quote') {
        bodyHtml = `
          ${s.eyebrow ? `<div class="eyebrow">${esc(s.eyebrow)}</div>` : ''}
          <blockquote class="big-quote">“${esc(s.quote || s.title)}”</blockquote>
          ${s.quoteAuthor ? `<div class="quote-author">— ${esc(s.quoteAuthor)}</div>` : ''}`;
      } else if (s.layout === 'two-col') {
        const left = (s.bullets || []).map((b) => `<li>${esc(b)}</li>`).join('');
        const right = (s.rightBullets || []).map((b) => `<li>${esc(b)}</li>`).join('');
        bodyHtml = `
          ${s.eyebrow ? `<div class="eyebrow">${esc(s.eyebrow)}</div>` : ''}
          <h2>${esc(s.title)}</h2>
          ${s.subtitle ? `<p class="subtitle">${esc(s.subtitle)}</p>` : ''}
          <div class="two-col">
            <div class="col-card"><ul>${left}</ul></div>
            <div class="col-card">${s.rightTitle ? `<h3>${esc(s.rightTitle)}</h3>` : ''}<ul>${right}</ul></div>
          </div>`;
      } else if (s.layout === 'image-split') {
        const list = (s.bullets || []).map((b) => `<li>${esc(b)}</li>`).join('');
        const visual = s.diagramSvg
          ? `<div class="visual-box svg-box">${sanitizeSvg(s.diagramSvg)}</div>`
          : s.imageUrl
            ? `<div class="visual-box"><img src="${esc(s.imageUrl)}" alt="${esc(s.imageCaption || s.title)}" style="object-fit:${s.imageFit === 'cover' ? 'cover' : 'contain'}"/></div>`
            : `<div class="visual-box empty-visual">${esc(s.imageCaption || 'Lägg till bild eller SVG-diagram')}</div>`;
        bodyHtml = `
          ${s.eyebrow ? `<div class="eyebrow">${esc(s.eyebrow)}</div>` : ''}
          <h2>${esc(s.title)}</h2>
          ${s.subtitle ? `<p class="subtitle">${esc(s.subtitle)}</p>` : ''}
          <div class="split-visual">
            <div>${list ? `<ul class="bullets">${list}</ul>` : ''}</div>
            <div class="visual-col">
              ${visual}
              ${s.imageCaption ? `<div class="img-caption">${esc(s.imageCaption)}</div>` : ''}
            </div>
          </div>`;
      } else if (s.layout === 'image-full') {
        const visual = s.diagramSvg
          ? `<div class="visual-box full-visual svg-box">${sanitizeSvg(s.diagramSvg)}</div>`
          : s.imageUrl
            ? `<div class="visual-box full-visual"><img src="${esc(s.imageUrl)}" alt="${esc(s.imageCaption || s.title)}" style="object-fit:${s.imageFit === 'cover' ? 'cover' : 'contain'}"/></div>`
            : `<div class="visual-box full-visual empty-visual">${esc(s.imageCaption || 'Lägg till bild eller SVG-diagram')}</div>`;
        bodyHtml = `
          ${s.eyebrow ? `<div class="eyebrow">${esc(s.eyebrow)}</div>` : ''}
          <h2>${esc(s.title)}</h2>
          ${s.subtitle ? `<p class="subtitle">${esc(s.subtitle)}</p>` : ''}
          ${visual}
          ${s.imageCaption ? `<div class="img-caption">${esc(s.imageCaption)}</div>` : ''}`;
      } else if (s.layout === 'cta') {
        bodyHtml = `
          <div class="cta-inner">
            ${s.eyebrow ? `<div class="eyebrow">${esc(s.eyebrow)}</div>` : ''}
            <h1>${esc(s.title)}</h1>
            ${s.subtitle ? `<p class="subtitle">${esc(s.subtitle)}</p>` : ''}
            ${s.cta ? `<div class="cta-pill">${esc(s.cta)}</div>` : ''}
          </div>`;
      } else {
        const list = (s.bullets || []).map((b) => `<li>${esc(b)}</li>`).join('');
        bodyHtml = `
          ${s.eyebrow ? `<div class="eyebrow">${esc(s.eyebrow)}</div>` : ''}
          <h2>${esc(s.title)}</h2>
          ${s.subtitle ? `<p class="subtitle">${esc(s.subtitle)}</p>` : ''}
          <ul class="bullets">${list}</ul>`;
      }

      return `
      <section class="slide layout-${esc(s.layout)}" data-index="${idx}">
        <div class="slide-head">
          <div class="brand-mark">
            ${brand.logo_url ? `<img src="${esc(brand.logo_url)}" alt="" class="logo"/>` : ''}
            <span>${esc(workspaceName || deck.title)}</span>
          </div>
          <div class="slide-num">${String(idx + 1).padStart(2, '0')} / ${String(deck.slides.length).padStart(2, '0')}</div>
        </div>
        <div class="slide-body">${bodyHtml}</div>
      </section>`;
    })
    .join('\n');

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>${esc(deck.title)}</title>
<style>
  :root {
    --bg: ${bg};
    --surface: ${surface};
    --accent: ${accent};
    --text: ${text};
    --muted: color-mix(in srgb, var(--text) 68%, transparent);
    --border: color-mix(in srgb, var(--text) 14%, transparent);
    --font-heading: ${headingFont};
    --font-body: ${bodyFont};
  }
  * { box-sizing: border-box; }
  html, body {
    margin: 0; height: 100%; background: var(--bg); color: var(--text);
    font-family: var(--font-body); overflow: hidden;
  }
  .deck { position: relative; width: 100vw; height: 100vh; }
  .slide {
    position: absolute; inset: 0; padding: 48px 72px;
    display: none; flex-direction: column; justify-content: space-between;
    background: radial-gradient(circle at 85% 15%, color-mix(in srgb, var(--accent) 16%, transparent), transparent 48%), var(--bg);
  }
  .slide.active { display: flex; }
  .slide-head {
    display: flex; justify-content: space-between; align-items: center;
    font-size: 14px; color: var(--muted); letter-spacing: 0.04em;
  }
  .brand-mark { display: flex; align-items: center; gap: 10px; font-weight: 600; }
  .logo { height: 28px; width: auto; object-fit: contain; }
  .slide-body { flex: 1; display: flex; flex-direction: column; justify-content: center; max-width: 1120px; }
  .eyebrow {
    font-size: 13px; font-weight: 700; letter-spacing: 0.16em; text-transform: uppercase;
    color: var(--accent); margin-bottom: 16px;
  }
  h1, h2, h3 { font-family: var(--font-heading); margin: 0 0 18px; line-height: 1.08; }
  h1 { font-size: clamp(42px, 5.5vw, 76px); }
  h2 { font-size: clamp(32px, 4vw, 54px); }
  h3 { font-size: 22px; color: var(--accent); }
  .subtitle { font-size: clamp(18px, 2vw, 26px); color: var(--muted); max-width: 780px; margin: 0 0 28px; line-height: 1.45; }
  .cover-meta { margin-top: 24px; font-size: 16px; color: var(--accent); font-weight: 600; }
  .bullets { list-style: none; padding: 0; margin: 8px 0 0; display: grid; gap: 16px; }
  .bullets li {
    background: var(--surface); border: 1px solid var(--border); border-left: 4px solid var(--accent);
    padding: 18px 24px; border-radius: 10px; font-size: clamp(17px, 1.8vw, 23px);
  }
  .metrics-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 20px; margin-top: 12px; }
  .metric-card {
    background: var(--surface); border: 1px solid var(--border); border-radius: 14px;
    padding: 28px; display: flex; flex-direction: column; gap: 8px;
  }
  .metric-val { font-family: var(--font-heading); font-size: clamp(36px, 4.5vw, 60px); font-weight: 800; color: var(--accent); }
  .metric-lbl { font-size: 17px; color: var(--muted); }
  .two-col { display: grid; grid-template-columns: 1fr 1fr; gap: 24px; }
  .col-card { background: var(--surface); border: 1px solid var(--border); border-radius: 14px; padding: 26px; }
  .col-card ul { margin: 0; padding-left: 20px; display: grid; gap: 12px; font-size: 19px; }
  .big-quote {
    margin: 0; font-family: var(--font-heading); font-size: clamp(28px, 3.6vw, 48px);
    line-height: 1.25; border-left: 5px solid var(--accent); padding-left: 28px;
  }
  .quote-author { margin-top: 22px; font-size: 20px; color: var(--muted); }
  .cta-pill {
    display: inline-block; margin-top: 16px; padding: 16px 32px; border-radius: 999px;
    background: var(--accent); color: #fff; font-weight: 700; font-size: 20px; width: fit-content;
  }
  .split-visual { display: grid; grid-template-columns: 1fr 1.15fr; gap: 28px; align-items: center; }
  .visual-col { display: flex; flex-direction: column; gap: 10px; }
  .visual-box {
    background: var(--surface); border: 1px solid var(--border); border-radius: 14px;
    overflow: hidden; display: grid; place-items: center; min-height: 260px; max-height: 410px; padding: 12px;
  }
  .visual-box.full-visual { width: 100%; min-height: 320px; max-height: 450px; }
  .visual-box img { max-width: 100%; max-height: 100%; width: 100%; height: 100%; border-radius: 8px; }
  .visual-box.svg-box svg { width: 100%; height: auto; max-height: 390px; display: block; }
  .empty-visual { color: var(--muted); font-size: 16px; border-style: dashed; text-align: center; padding: 28px; }
  .img-caption { font-size: 14px; color: var(--muted); text-align: center; }
  .controls {
    position: fixed; bottom: 18px; right: 24px; display: flex; gap: 8px; z-index: 10;
  }
  .controls button {
    background: var(--surface); color: var(--text); border: 1px solid var(--border);
    border-radius: 8px; padding: 8px 14px; cursor: pointer; font-size: 14px;
  }
  .progress { position: fixed; left: 0; bottom: 0; height: 4px; background: var(--accent); transition: width 0.2s; }
  @media print {
    @page { size: 1280px 720px; margin: 0; }
    html, body { overflow: visible; height: auto; }
    .controls, .progress { display: none !important; }
    .deck { height: auto; }
    .slide { position: relative; display: flex !important; width: 1280px; height: 720px; page-break-after: always; break-after: page; }
  }
</style>
</head>
<body>
  <div class="deck" id="deck">${slideSections}</div>
  <div class="controls">
    <button id="prevBtn">← Prev</button>
    <button id="nextBtn">Next →</button>
    <button onclick="window.print()">Print / PDF</button>
  </div>
  <div class="progress" id="progress"></div>
  <script>
    const slides = [...document.querySelectorAll('.slide')];
    let idx = 0;
    function show(n) {
      idx = Math.max(0, Math.min(slides.length - 1, n));
      slides.forEach((s, i) => s.classList.toggle('active', i === idx));
      document.getElementById('progress').style.width = (((idx + 1) / Math.max(1, slides.length)) * 100) + '%';
    }
    document.getElementById('prevBtn').onclick = () => show(idx - 1);
    document.getElementById('nextBtn').onclick = () => show(idx + 1);
    window.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowRight' || e.key === ' ' || e.key === 'PageDown') show(idx + 1);
      if (e.key === 'ArrowLeft' || e.key === 'PageUp') show(idx - 1);
    });
    show(0);
  </script>
</body>
</html>`;
}

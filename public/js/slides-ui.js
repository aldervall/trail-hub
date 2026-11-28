function esc(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function brandColor(brand, role, fallback) {
  return (brand?.colors || []).find((c) => c.role?.toLowerCase() === role)?.hex || fallback;
}

function brandFont(brand, role, fallback) {
  const f = (brand?.fonts || []).find((x) => x.role?.toLowerCase() === role);
  return f ? `'${f.name}', ${f.fallback || fallback}` : fallback;
}

function safeClientSvg(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  const m = s.match(/<svg\b[\s\S]*?<\/svg>/i);
  if (!m) return '';
  return m[0]
    .replace(/<script\b[\s\S]*?<\/script>/gi, '')
    .replace(/<foreignObject\b[\s\S]*?<\/foreignObject>/gi, '')
    .replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/(?:href|xlink:href)\s*=\s*["']\s*javascript:[^"']*["']/gi, '');
}

function renderVisualBlock(slide, surface, text, full = false) {
  const svg = safeClientSvg(slide.diagramSvg);
  const cls = full ? 'sp-visual sp-visual-full' : 'sp-visual';
  if (svg) {
    return `<div class="${cls} sp-svg" style="background:${surface};border:1px solid ${text}22">${svg}</div>`;
  }
  if (slide.imageUrl) {
    const fit = slide.imageFit === 'cover' ? 'cover' : 'contain';
    return `<div class="${cls}" style="background:${surface};border:1px solid ${text}22"><img src="${esc(slide.imageUrl)}" alt="${esc(slide.imageCaption || slide.title)}" style="object-fit:${fit}" /></div>`;
  }
  return `<div class="${cls} sp-visual-empty" style="background:${surface};border:1px dashed ${text}33">${esc(slide.imageCaption || 'Ladda upp skärmdump (📷 / Ctrl+V) eller be AI rita ett SVG-diagram')}</div>`;
}

export function renderSlideCanvas(container, slide, brand, { workspaceName = '', index = 0, total = 1 } = {}) {
  if (!slide) {
    container.innerHTML = '<div class="muted" style="margin:auto">No slide selected</div>';
    return;
  }

  const bg = brandColor(brand, 'background', '#091522');
  const surface = brandColor(brand, 'surface', '#122234');
  const accent = brandColor(brand, 'accent', '#E5534B');
  const text = brandColor(brand, 'text', '#F3F6F9');
  const hFont = brandFont(brand, 'heading', 'system-ui, sans-serif');
  const bFont = brandFont(brand, 'body', 'system-ui, sans-serif');

  container.style.background = `radial-gradient(circle at 86% 14%, ${accent}2b, transparent 48%), ${bg}`;
  container.style.color = text;
  container.style.fontFamily = bFont;

  let body = '';
  if (slide.layout === 'cover') {
    body = `
      ${slide.eyebrow ? `<div class="sp-eyebrow" style="color:${accent}">${esc(slide.eyebrow)}</div>` : ''}
      <h1 class="sp-h1" style="font-family:${hFont}">${esc(slide.title)}</h1>
      ${slide.subtitle ? `<p class="sp-sub">${esc(slide.subtitle)}</p>` : ''}
      ${brand?.website ? `<div style="margin-top:12px;font-size:13px;font-weight:600;color:${accent}">${esc(brand.website)}</div>` : ''}
    `;
  } else if (slide.layout === 'metrics') {
    const cards = (slide.metrics || [])
      .map(
        (m) => `
        <div class="sp-metric" style="background:${surface};border:1px solid ${text}22">
          <div class="sp-metric-v" style="font-family:${hFont};color:${accent}">${esc(m.value)}</div>
          <div class="sp-metric-l">${esc(m.label)}</div>
        </div>`,
      )
      .join('');
    body = `
      ${slide.eyebrow ? `<div class="sp-eyebrow" style="color:${accent}">${esc(slide.eyebrow)}</div>` : ''}
      <h2 class="sp-h2" style="font-family:${hFont}">${esc(slide.title)}</h2>
      ${slide.subtitle ? `<p class="sp-sub">${esc(slide.subtitle)}</p>` : ''}
      <div class="sp-metrics">${cards}</div>
    `;
  } else if (slide.layout === 'quote') {
    body = `
      ${slide.eyebrow ? `<div class="sp-eyebrow" style="color:${accent}">${esc(slide.eyebrow)}</div>` : ''}
      <blockquote class="sp-quote" style="font-family:${hFont};border-left:4px solid ${accent}">“${esc(slide.quote || slide.title)}”</blockquote>
      ${slide.quoteAuthor ? `<div style="font-size:14px;opacity:0.75;margin-top:6px">— ${esc(slide.quoteAuthor)}</div>` : ''}
    `;
  } else if (slide.layout === 'two-col') {
    const left = (slide.bullets || []).map((b) => `<li>${esc(b)}</li>`).join('');
    const right = (slide.rightBullets || []).map((b) => `<li>${esc(b)}</li>`).join('');
    body = `
      ${slide.eyebrow ? `<div class="sp-eyebrow" style="color:${accent}">${esc(slide.eyebrow)}</div>` : ''}
      <h2 class="sp-h2" style="font-family:${hFont}">${esc(slide.title)}</h2>
      ${slide.subtitle ? `<p class="sp-sub">${esc(slide.subtitle)}</p>` : ''}
      <div class="sp-twocol">
        <div class="sp-col" style="background:${surface};border:1px solid ${text}22"><ul>${left}</ul></div>
        <div class="sp-col" style="background:${surface};border:1px solid ${text}22">
          ${slide.rightTitle ? `<div style="font-weight:700;color:${accent};font-size:13px">${esc(slide.rightTitle)}</div>` : ''}
          <ul>${right}</ul>
        </div>
      </div>
    `;
  } else if (slide.layout === 'image-split') {
    const list = (slide.bullets || [])
      .map((b) => `<li style="background:${surface};border:1px solid ${text}22;border-left:3px solid ${accent}">${esc(b)}</li>`)
      .join('');
    body = `
      ${slide.eyebrow ? `<div class="sp-eyebrow" style="color:${accent}">${esc(slide.eyebrow)}</div>` : ''}
      <h2 class="sp-h2" style="font-family:${hFont}">${esc(slide.title)}</h2>
      ${slide.subtitle ? `<p class="sp-sub">${esc(slide.subtitle)}</p>` : ''}
      <div class="sp-split-img">
        <div>${list ? `<ul class="sp-bullets">${list}</ul>` : ''}</div>
        <div class="sp-visual-col">
          ${renderVisualBlock(slide, surface, text, false)}
          ${slide.imageCaption ? `<div class="sp-caption">${esc(slide.imageCaption)}</div>` : ''}
        </div>
      </div>
    `;
  } else if (slide.layout === 'image-full') {
    body = `
      ${slide.eyebrow ? `<div class="sp-eyebrow" style="color:${accent}">${esc(slide.eyebrow)}</div>` : ''}
      <h2 class="sp-h2" style="font-family:${hFont}">${esc(slide.title)}</h2>
      ${slide.subtitle ? `<p class="sp-sub">${esc(slide.subtitle)}</p>` : ''}
      ${renderVisualBlock(slide, surface, text, true)}
      ${slide.imageCaption ? `<div class="sp-caption">${esc(slide.imageCaption)}</div>` : ''}
    `;
  } else if (slide.layout === 'cta') {
    body = `
      ${slide.eyebrow ? `<div class="sp-eyebrow" style="color:${accent}">${esc(slide.eyebrow)}</div>` : ''}
      <h1 class="sp-h1" style="font-family:${hFont}">${esc(slide.title)}</h1>
      ${slide.subtitle ? `<p class="sp-sub">${esc(slide.subtitle)}</p>` : ''}
      ${slide.cta ? `<div class="sp-cta" style="background:${accent};color:#fff">${esc(slide.cta)}</div>` : ''}
    `;
  } else {
    const list = (slide.bullets || [])
      .map((b) => `<li style="background:${surface};border:1px solid ${text}22;border-left:3px solid ${accent}">${esc(b)}</li>`)
      .join('');
    body = `
      ${slide.eyebrow ? `<div class="sp-eyebrow" style="color:${accent}">${esc(slide.eyebrow)}</div>` : ''}
      <h2 class="sp-h2" style="font-family:${hFont}">${esc(slide.title)}</h2>
      ${slide.subtitle ? `<p class="sp-sub">${esc(slide.subtitle)}</p>` : ''}
      <ul class="sp-bullets">${list}</ul>
    `;
  }

  container.innerHTML = `
    <div class="sp-head">
      <div class="row gap-xs">
        ${brand?.logo_url ? `<img src="${esc(brand.logo_url)}" alt="" />` : ''}
        <span>${esc(workspaceName)}</span>
      </div>
      <span>${String(index + 1).padStart(2, '0')} / ${String(total).padStart(2, '0')}</span>
    </div>
    <div class="sp-body">${body}</div>
  `;
}

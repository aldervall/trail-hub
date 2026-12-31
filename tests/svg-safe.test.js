import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { safeSvg } from '../public/js/svg-safe.js';

describe('SVG filter for slide diagrams', () => {
  it('keeps a normal diagram, gradients, markers, classes and text included', () => {
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 360"><defs><linearGradient id="g"><stop offset="0" stop-color="#E5534B"/></linearGradient>' +
      '<marker id="a" orient="auto"><path d="M0 0L6 3L0 6z"/></marker></defs>' +
      '<g class="box" fill="url(#g)"><rect x="1" y="2" width="100" height="40" rx="8" style="stroke:#fff"/><text x="5" y="9">Åsa &amp; co</text></g>' +
      '<line x1="0" y1="0" x2="9" y2="9" marker-end="url(#a)"/><use href="#a"/><image href="/uploads/logo.png"/></svg>';
    assert.equal(safeSvg(`Here it is:\n${svg}\nDone`), svg);
    assert.equal(safeSvg(safeSvg(svg)), svg, 'filtering twice changes nothing');
  });

  it('keeps the basic character references, also when filtering twice', () => {
    const svg = '<svg aria-label="A &amp; B"><text>2 &gt; 1</text><rect class="b"/></svg>';
    assert.equal(safeSvg(svg.replace('&gt;', '>')), svg);
    assert.equal(safeSvg(svg), svg);
  });

  it('does not let removed markup inside a style join CSS into an outside link', () => {
    for (const gap of ['<!-- -->', '<b>', '</b>', '<g></g>', '<style>', '<script></script>']) {
      for (const css of [`@im${gap}port "https://evil.example/a.css";`, `.a { fill: u${gap}rl(https://evil.example/x); }`]) {
        const out = safeSvg(`<svg><style>${css}</style></svg>`);
        assert.doesNotMatch(out, /@import|url\(/i, `${css} → ${out}`);
      }
    }
    const nested = safeSvg('<svg><title><style><g>.a { fill: url(https://evil.example/x); }</g></style></title></svg>');
    assert.doesNotMatch(nested, /evil\.example/);
  });

  it('drops a style element with its CSS, which would restyle the whole page, and keeps the shapes after it', () => {
    const shapes = '<rect width="10" height="10" fill="red" style="stroke:#fff"/><circle r="4" fill="blue"/>';
    const out = safeSvg(`<svg><style>body{display:none}</style>${shapes}</svg>`);
    assert.doesNotMatch(out, /<style|display:none/i);
    assert.equal(out, `<svg>${shapes}</svg>`);
  });

  it('drops an inline style that sets position, which could place the drawing over the whole page', () => {
    for (const position of ['position:fixed', 'position/**/:fixed', 'POSITION : fixed']) {
      const out = safeSvg(`<svg style="${position};inset:0;z-index:99999"><rect width="10"/></svg>`);
      assert.equal(out, '<svg><rect width="10"/></svg>', position);
    }
  });

  it('keeps harmless inline styles', () => {
    const svg = '<svg style="fill:red;stroke-width:2"><rect style="fill:red;stroke-width:2"/></svg>';
    assert.equal(safeSvg(svg), svg);
  });

  it('drops a self-closed style, so the text after it in a title or desc never becomes CSS', () => {
    for (const tag of ['title', 'desc']) {
      const text = '@import "https://evil.example/a.css";';
      const out = safeSvg(`<svg><${tag}><style/>${text}</${tag}></svg>`);
      assert.doesNotMatch(out, /<style/i);
      assert.equal(out, `<svg><${tag}>${text}</${tag}></svg>`);
    }
  });

  it('keeps links inside the drawing with spaces after url(', () => {
    for (const fill of ['url( #g)', "url( '#g')", 'url( #g )']) {
      const svg = `<svg><rect fill="${fill}"/></svg>`;
      assert.equal(safeSvg(svg), svg);
    }
  });

  it('drops outside links with or without spaces after url(', () => {
    for (const fill of ['url( https://example.com/a)', 'url(https://example.com/a)']) {
      assert.equal(safeSvg(`<svg><rect fill="${fill}"/></svg>`), '<svg><rect/></svg>', fill);
    }
  });

  it('drops every way to run script or reach outside the drawing', () => {
    const bad = [
      '<svg/onload=alert(1)><rect/></svg>',
      '<svg><a href=javascript:alert(1)><text>x</text></a></svg>',
      '<svg><a href="java&#10;script:alert(1)"><text>x</text></a></svg>',
      '<svg><set attributeName="onload" to="alert(1)"/><animate attributeName="href" values="javascript:alert(1)"/></svg>',
      '<svg><use href="data:image/svg+xml,<svg onload=alert(1)>"/></svg>',
      '<svg><image href="https://evil.example/pixel.png"/><rect style="fill:url(https://evil.example/x)"/></svg>',
      '<svg><style>@import url(https://evil.example/a.css);</style></svg>',
      '<svg style="background-image:url&lpar;https://evil.example/x.png&rpar;"><rect/></svg>',
      '<svg><style>&commat;import "https://evil.example/a.css";</style></svg>',
      '<svg><foreignObject><img src=x onerror=alert(1)></foreignObject><script>alert(1)</script></svg>',
      '<svg><script>alert(1)',
      '<svg><title><style></title><img src=x onerror=alert(1)></style></title></svg>',
      '<svg><rect x="</svg><img src=x onerror=alert(1)>"/></svg>',
      '<svg></svg><img src=x onerror=alert(1)>',
      '<svg><scr<script>x</script>ipt>alert(1)</script></svg>',
    ];
    for (const raw of bad) {
      const out = safeSvg(raw);
      // Only tags count: escaped text such as "&lt;img onerror" is harmless.
      const tags = (out.match(/<[^>]*>/g) || []).join('').replace(/"[^"]*"/g, (v) => (/javascript:|https?:|data:/i.test(v) ? 'BAD' : '""'));
      assert.doesNotMatch(tags, /\son|BAD|<(?:img|script|a|set|animate|foreignobject)\b/i, `${raw} → ${out}`);
      assert.doesNotMatch(out, /@import|evil\.example/, `${raw} → ${out}`);
    }
    assert.equal(safeSvg('no drawing'), '');
  });

  it('stays fast on input made to be slow', () => {
    const t = performance.now();
    for (const piece of ['<a"', '<svg ', '<!--', '<a \'', '<g>']) safeSvg(`<svg>${piece.repeat(20_000)}`);
    assert.ok(performance.now() - t < 5000, `took ${Math.round(performance.now() - t)} ms`);
  });
});

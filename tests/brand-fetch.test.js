import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/server.js';
import { downloadLogoToUploads, fetchBrandFromWebsite } from '../src/brand-fetch.js';

/** A body of 100 filler chunks after `start`, which counts how many chunks were asked for. */
function countedStream(start, chunkSize) {
  const state = { pulled: 0, cancelled: false };
  state.body = new ReadableStream({
    pull(controller) {
      state.pulled += 1;
      if (state.pulled === 1) controller.enqueue(new TextEncoder().encode(start));
      else controller.enqueue(new Uint8Array(chunkSize).fill(125)); // '}'
      if (state.pulled > 100) controller.close();
    },
    cancel() {
      state.cancelled = true;
    },
  });
  return state;
}

describe('Brand auto-fetch & always-prepared presentation', () => {
  let app;
  let baseUrl;
  let tempDir;
  let cookie;
  let wsSlug;

  before(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'trail-brand-test-'));

    const mockFetch = async (rawUrl) => {
      const u = String(rawUrl);
      if (u === 'https://example-brand.se/' || u === 'https://example-brand.se') {
        return new Response(
          `<!doctype html>
          <html>
            <head>
              <title>Example Brand</title>
              <meta name="description" content="Fast multiplayer games on your TV." />
              <meta name="theme-color" content="#E5534B" />
              <link href="https://fonts.googleapis.com/css2?family=Space+Grotesk:wght@700&family=Inter:wght@400&display=swap" rel="stylesheet" />
              <link rel="stylesheet" href="/assets/app.css" />
              <link rel="icon" type="image/svg+xml" href="/img/logo.svg" />
            </head>
            <body>
              <img class="site-logo" src="/img/logo.svg" alt="Brand Logo" />
            </body>
          </html>`,
          { status: 200, headers: { 'Content-Type': 'text/html' } },
        );
      }
      if (u === 'https://example-brand.se/assets/app.css') {
        return new Response(
          `:root { --bg: #08121E; --surface: #132336; --accent: #E5534B; --text: #F4F7FA; }`,
          { status: 200, headers: { 'Content-Type': 'text/css' } },
        );
      }
      if (u === 'https://example-brand.se/img/logo.svg') {
        return new Response(
          `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><circle cx="16" cy="16" r="14" fill="#E5534B"/></svg>`,
          { status: 200, headers: { 'Content-Type': 'image/svg+xml' } },
        );
      }
      return new Response('Not Found', { status: 404 });
    };

    app = createApp({
      dataDir: tempDir,
      uploadsDir: join(tempDir, 'uploads'),
      dbPath: join(tempDir, 'trail.db'),
      port: 0,
      host: '127.0.0.1',
      publicUrl: 'https://trail.aldervall.se',
      cookieSecure: false,
      fetchImpl: mockFetch,
      lookup: async () => [{ address: '93.184.216.34' }],
    });
    await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${app.server.address().port}`;

    const setup = await fetch(`${baseUrl}/api/v1/auth/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'nial',
        password: 'password123',
        workspace_name: 'Small Hours',
      }),
    });
    cookie = setup.headers.get('set-cookie').split(';')[0];
    const data = await setup.json();
    wsSlug = data.workspace.slug;
  });

  after(async () => {
    await app.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('always ensures a prepared presentation exists for every workspace', async () => {
    const res = await fetch(`${baseUrl}/api/v1/workspaces/${wsSlug}/brand`, {
      headers: { Cookie: cookie },
    });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.ok(data.prepared_deck);
    assert.equal(data.prepared_deck.slug, 'prepared-overview');
    assert.ok(data.prepared_deck.slides.length >= 3);
  });

  it('fetches logo, palette, fonts, and tagline from a website and refreshes the prepared deck', async () => {
    // Add an always_follow rule first so it appears in the refreshed prepared deck
    await fetch(`${baseUrl}/api/v1/workspaces/${wsSlug}/learnings`, {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'No passing controllers',
        body: 'Everyone uses their own phone.',
        kind: 'rule',
        always_follow: true,
      }),
    });

    const res = await fetch(`${baseUrl}/api/v1/workspaces/${wsSlug}/brand/fetch`, {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://example-brand.se' }),
    });
    assert.equal(res.status, 200);
    const data = await res.json();

    assert.ok(data.brand.logo_url.startsWith('/uploads/brand-'));
    assert.ok(data.brand.logo_url.endsWith('.svg'));
    assert.equal(data.brand.tagline, 'Fast multiplayer games on your TV.');
    assert.ok(data.brand.colors.some((c) => c.hex === '#E5534B' && c.role === 'accent'));
    assert.ok(data.brand.colors.some((c) => c.hex === '#08121E' && c.role === 'background'));
    assert.ok(data.brand.fonts.some((f) => f.name === 'Space Grotesk'));
    assert.ok(data.logo_candidates.length >= 1);

    // Verify downloaded logo is served locally
    const logoRes = await fetch(`${baseUrl}${data.brand.logo_url}`);
    assert.equal(logoRes.status, 200);
    assert.equal(logoRes.headers.get('content-type'), 'image/svg+xml');

    // Prepared deck should now include the fetched tagline and the always_follow rule
    assert.ok(
      data.prepared_deck.slides.some((s) => s.subtitle?.includes('Fast multiplayer games')),
    );
    assert.ok(
      data.prepared_deck.slides.some((s) => (s.bullets || []).includes('No passing controllers')),
    );
  });

  it('stops reading a logo as soon as it passes the size limit', async () => {
    const logo = countedStream('png', 1024);
    const fetchImpl = async () => new Response(logo.body, { headers: { 'Content-Type': 'image/png' } });
    await assert.rejects(
      downloadLogoToUploads('https://big.example/logo.png', tempDir, fetchImpl, {
        lookup: async () => [{ address: '93.184.216.34' }],
        maxBytes: 2048,
      }),
      /exceeds/,
    );
    assert.ok(logo.pulled < 10, `read ${logo.pulled} chunks`);
    assert.equal(logo.cancelled, true);
  });

  it('rejects a web page served at an image URL and writes no file', async () => {
    const uploadsDir = mkdtempSync(join(tempDir, 'logos-'));
    const fetchImpl = async () =>
      new Response('<!doctype html><title>App</title>', { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
    await assert.rejects(
      downloadLogoToUploads('https://spa.example/img/logo.png', uploadsDir, fetchImpl, {
        lookup: async () => [{ address: '93.184.216.34' }],
      }),
      /web page/,
    );
    assert.deepEqual(readdirSync(uploadsDir), []);
  });

  it('uses the next logo candidate when the first one returns a web page', async () => {
    const uploadsDir = mkdtempSync(join(tempDir, 'logos-'));
    const fetched = [];
    const fetchImpl = async (url) => {
      fetched.push(String(url));
      if (url === 'https://spa.example/favicon.webp') {
        return new Response('webp', { headers: { 'Content-Type': 'image/webp' } });
      }
      return new Response(
        '<title>App</title><link rel="icon" href="/favicon.webp" /><img class="logo" src="/img/logo.png" />',
        { headers: { 'Content-Type': 'text/html' } },
      );
    };
    const brand = await fetchBrandFromWebsite('https://spa.example/', uploadsDir, fetchImpl, {
      lookup: async () => [{ address: '93.184.216.34' }],
    });
    assert.ok(fetched.includes('https://spa.example/img/logo.png'));
    assert.match(brand.logo_url, /^\/uploads\/brand-.+\.webp$/);
    assert.equal(readdirSync(uploadsDir).length, 1);
  });

  it('still saves a .png URL served as application/octet-stream', async () => {
    const uploadsDir = mkdtempSync(join(tempDir, 'logos-'));
    const fetchImpl = async () =>
      new Response('png', { headers: { 'Content-Type': 'application/octet-stream' } });
    const logoUrl = await downloadLogoToUploads('https://big.example/logo.png', uploadsDir, fetchImpl, {
      lookup: async () => [{ address: '93.184.216.34' }],
    });
    assert.match(logoUrl, /^\/uploads\/brand-.+\.png$/);
    assert.equal(readdirSync(uploadsDir).length, 1);
  });

  it('truncates large pages and stylesheets without reading them in full', async () => {
    const page = countedStream('<title>Big</title><link rel="stylesheet" href="/big.css">', 64 * 1024);
    const css = countedStream(':root { --accent: #E5534B; }', 64 * 1024);
    const fetchImpl = async (url) => {
      if (url === 'https://big.example/') return new Response(page.body, { headers: { 'Content-Type': 'text/html' } });
      if (url === 'https://big.example/big.css') return new Response(css.body, { headers: { 'Content-Type': 'text/css' } });
      return new Response('Not Found', { status: 404 });
    };
    const brand = await fetchBrandFromWebsite('https://big.example/', tempDir, fetchImpl, {
      lookup: async () => [{ address: '93.184.216.34' }],
    });
    assert.equal(brand.siteName, 'Big');
    assert.ok(brand.colors.some((c) => c.hex === '#E5534B'));
    assert.ok(page.pulled < 30, `read ${page.pulled} page chunks`);
    assert.ok(css.pulled < 10, `read ${css.pulled} stylesheet chunks`);
    assert.ok(page.cancelled && css.cancelled);
  });

  it('decodes numeric HTML entities, and each entity only once', async () => {
    const fetched = [];
    const fetchImpl = async (url) => {
      fetched.push(String(url));
      if (url === 'https://entities.example/') {
        return new Response(
          `<title>Acme &#8211; Outdoor&#x27;s</title>
          <meta name="description" content="Use &amp;lt; and &#99999999; here" />
          <img class="logo" src="/logo.php?id=1&#038;size=2" />`,
          { headers: { 'Content-Type': 'text/html' } },
        );
      }
      if (url === 'https://entities.example/logo.php?id=1&size=2') {
        return new Response('png', { headers: { 'Content-Type': 'image/png' } });
      }
      return new Response('Not Found', { status: 404 });
    };
    const brand = await fetchBrandFromWebsite('https://entities.example/', tempDir, fetchImpl, {
      lookup: async () => [{ address: '93.184.216.34' }],
    });
    assert.equal(brand.siteName, "Acme – Outdoor's");
    assert.equal(brand.tagline, 'Use &lt; and &#99999999; here');
    assert.ok(fetched.includes('https://entities.example/logo.php?id=1&size=2'));
    assert.ok(brand.logo_url.endsWith('.png'));
  });

  it('blocks loopback and metadata SSRF targets', async () => {
    const res = await fetch(`${baseUrl}/api/v1/workspaces/${wsSlug}/brand/fetch`, {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'http://169.254.169.254/latest/meta-data/' }),
    });
    assert.equal(res.status, 400);
  });

  it('never fetches an internal address, whether typed, looked up or redirected to', async () => {
    const lookup = async (host) => [{ address: host === 'intranet.example' ? '192.168.1.5' : '93.184.216.34' }];
    const never = async (url) => assert.fail(`fetched ${url}`);
    for (const url of ['127.0.0.2', '127.1', '0177.0.0.1', '10.0.0.1', '192.168.1.1', '172.16.0.1', 'http://[::1]/', 'http://[fc00::1]/', 'http://[fe80::1]/', 'localhost', 'intranet.example']) {
      await assert.rejects(fetchBrandFromWebsite(url, tempDir, never, { lookup }), /Only public pages/, url);
      await assert.rejects(downloadLogoToUploads(url, tempDir, never, { lookup }), /Only public pages/, url);
    }
    const fetched = [];
    const redirecting = async (url) => {
      fetched.push(url);
      return new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/latest/meta-data/' } });
    };
    await assert.rejects(fetchBrandFromWebsite('site.example', tempDir, redirecting, { lookup }), /Only public pages/);
    assert.deepEqual(fetched, ['https://site.example/'], 'the internal hop is never fetched');
  });

  it('follows a public redirect and reports the address it ended on', async () => {
    const lookup = async () => [{ address: '93.184.216.34' }];
    const site = async (url) =>
      url === 'https://site.example/'
        ? new Response(null, { status: 301, headers: { location: 'https://www.site.example/' } })
        : url === 'https://www.site.example/'
          ? new Response('<title>Site</title>', { headers: { 'content-type': 'text/html' } })
          : new Response('', { status: 404 });
    const brand = await fetchBrandFromWebsite('site.example', tempDir, site, { lookup });
    assert.deepEqual([brand.website, brand.siteName], ['https://www.site.example/', 'Site']);
  });

  it('never takes a text colour variable as the brand accent', async () => {
    const lookup = async () => [{ address: '93.184.216.34' }];
    const site = async (url) =>
      url === 'https://site.example/'
        ? new Response(
            '<style>:root { --bg: #08121E; --text-primary: #F4F7FA; --accent: #E5534B; }</style>',
            { headers: { 'content-type': 'text/html' } },
          )
        : new Response('', { status: 404 });
    const brand = await fetchBrandFromWebsite('site.example', tempDir, site, { lookup });
    const hexFor = (role) => brand.colors.find((c) => c.role === role)?.hex;
    assert.equal(hexFor('accent'), '#E5534B');
    assert.equal(hexFor('text'), '#F4F7FA');
  });

  it('strips !important from font names and lists each font once', async () => {
    const lookup = async () => [{ address: '93.184.216.34' }];
    const site = async (url) =>
      url === 'https://site.example/'
        ? new Response(
            '<style>h1 { font-family: "Inter" !important; } body { font-family: Inter, sans-serif; }</style>',
            { headers: { 'content-type': 'text/html' } },
          )
        : new Response('', { status: 404 });
    const brand = await fetchBrandFromWebsite('site.example', tempDir, site, { lookup });
    assert.deepEqual(brand.fonts.map((f) => f.name), ['Inter']);
  });

  it('decodes &amp; in a logo URL before requesting it', async () => {
    const lookup = async () => [{ address: '93.184.216.34' }];
    const logoUrl = 'https://site.example/_next/image?url=%2Flogo.png&w=256&q=75';
    const fetched = [];
    const site = async (url) => {
      fetched.push(url);
      if (url === 'https://site.example/') {
        return new Response('<img class="logo" src="/_next/image?url=%2Flogo.png&amp;w=256&amp;q=75">', {
          headers: { 'content-type': 'text/html' },
        });
      }
      return url === logoUrl
        ? new Response('png', { headers: { 'content-type': 'image/png' } })
        : new Response('', { status: 404 });
    };
    const brand = await fetchBrandFromWebsite('site.example', tempDir, site, { lookup });
    assert.deepEqual(fetched, ['https://site.example/', logoUrl]);
    assert.equal(brand.logo_candidates[0].url, logoUrl);
    assert.match(brand.logo_url, /^\/uploads\/brand-.+\.png$/);
  });
});

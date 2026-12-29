import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { htmlToText, isPrivateAddress, pinnedFetch, readWebPage, webSearch } from '../src/web-search.js';
import { projectTools } from '../src/tool-agent.js';

const config = { web: { enabled: true, searchUrl: 'https://search.test', engines: 'duckduckgo,stackoverflow' } };
const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }];

describe('web search for the local AI', () => {
  it('asks SearXNG for JSON with the chosen engines and drops broken links', async () => {
    let asked = '';
    const fetchImpl = async (url) => {
      asked = String(url);
      return json({
        results: [
          { title: 'Node sqlite', url: 'https://nodejs.org/api/sqlite.html', content: 'The node:sqlite module' },
          { title: 'Broken Brave link', url: 'http:///go/v1/abc', content: 'x' },
          { title: 'Same again', url: 'https://nodejs.org/api/sqlite.html', content: 'dup' },
          { title: 'Not web', url: 'ftp://files.example.com/a', content: 'x' },
          { title: 'SO', url: 'https://stackoverflow.com/q/1', content: 'Prepared statements' },
        ],
      });
    };
    const hits = await webSearch(config, '  node sqlite   prepared statement ', { fetchImpl });
    assert.match(asked, /^https:\/\/search\.test\/search\?format=json&safesearch=1&q=node%20sqlite%20prepared%20statement&engines=duckduckgo%2Cstackoverflow$/);
    assert.deepEqual(hits.map((h) => h.url), ['https://nodejs.org/api/sqlite.html', 'https://stackoverflow.com/q/1']);
  });

  it('never sends a secret out as a search, and is off without a URL', async () => {
    const fetchImpl = async () => assert.fail('must not search');
    await assert.rejects(webSearch(config, 'why does ghp_abcdefghijklmnopqrstuvwxyz0123456789 fail', { fetchImpl }), /secret/);
    await assert.rejects(webSearch({ web: { enabled: false } }, 'x', { fetchImpl }), /not set up/);
  });

  it('knows private and reserved addresses', () => {
    for (const ip of ['127.0.0.1', '10.10.0.21', '172.16.5.1', '192.168.1.2', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', 'fd00::1', 'fe80::1', '::ffff:10.0.0.1', '::ffff:7f00:1', '::ffff:0:7f00:1', '::127.0.0.1', '0:0:0:0:0:0:0:1', '0:0:0:0:0:ffff:7f00:1', '::a00:1', '64:ff9b::a00:1', 'ff02::1', '2001:db8::1', '2001:0db8::1', '192.0.0.1', '192.0.2.1', 'not-an-ip']) {
      assert.equal(isPrivateAddress(ip), true, ip);
    }
    for (const ip of ['93.184.216.34', '1.1.1.1', '192.0.78.24', '2606:4700:4700::1111']) assert.equal(isPrivateAddress(ip), false, ip);
  });

  it('reads public pages only, re-checking every redirect', async () => {
    const fetchImpl = async () => assert.fail('must not fetch');
    await assert.rejects(readWebPage(config, 'http://localhost:3400/api', { fetchImpl, lookup: publicLookup }), /public/);
    await assert.rejects(readWebPage(config, 'http://10.10.0.21/', { fetchImpl, lookup: publicLookup }), /public/);
    await assert.rejects(readWebPage(config, 'http://[::10.0.0.1]/', { fetchImpl, lookup: publicLookup }), /public/);
    await assert.rejects(readWebPage(config, 'file:///etc/passwd', { fetchImpl }), /http/);
    await assert.rejects(readWebPage(config, 'https://intranet.example/', { fetchImpl, lookup: async () => [{ address: '192.168.1.5' }] }), /public/);

    const fetched = [];
    const redirecting = async (url) => {
      fetched.push(String(url));
      return new Response(null, { status: 302, headers: { location: 'http://192.168.1.1/admin' } });
    };
    await assert.rejects(readWebPage(config, 'https://example.com/go', { fetchImpl: redirecting, lookup: publicLookup }), /public/);
    assert.deepEqual(fetched, ['https://example.com/go'], 'the private hop is never fetched');
  });

  it('connects to the checked address without looking the name up again', async () => {
    const server = createServer((req, res) => {
      if (req.url === '/go') res.writeHead(302, { location: '/next' }).end();
      else res.end(`host ${req.headers.host}`);
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const { port } = server.address();
      const addresses = [{ address: '127.0.0.1', family: 4 }];
      // .invalid never resolves, so this only works when the given address is used.
      const page = await pinnedFetch(`http://rebind.invalid:${port}/`, {}, addresses);
      assert.equal(page.status, 200);
      assert.equal(await page.text(), `host rebind.invalid:${port}`);
      const redirect = await pinnedFetch(`http://rebind.invalid:${port}/go`, {}, addresses);
      assert.equal(redirect.status, 302);
      assert.equal(redirect.headers.get('location'), '/next');
    } finally {
      server.close();
    }
  });

  it('turns a page into plain text and keeps it short', async () => {
    const html = `<html><head><style>body{}</style><script>alert(1)</script></head><body><nav>menu</nav><h1>Fetch API</h1><p>Use &lt;fetch&gt; &amp; streams.</p>${'<p>more words</p>'.repeat(2000)}</body></html>`;
    const fetchImpl = async () => new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8' } });
    const page = await readWebPage(config, 'https://example.com/doc', { fetchImpl, lookup: publicLookup });
    assert.match(page.text, /^Fetch API\nUse <fetch> & streams\./);
    assert.doesNotMatch(page.text, /alert|menu|body\{\}/);
    assert.ok(page.text.length <= 2800 + 20);
    assert.equal(htmlToText('<p>a</p><p>b</p>'), 'a\nb');
    const binary = async () => new Response('x', { headers: { 'content-type': 'image/png' } });
    await assert.rejects(readWebPage(config, 'https://example.com/a.png', { fetchImpl: binary, lookup: publicLookup }), /Not a text page/);
  });

  it('drops page chrome, and keeps the words after a tag that is never closed', () => {
    assert.equal(htmlToText('a<NAV class="x">menu</nav>b<!-- <p>hidden</p> -->c<svg><path/></svg>d'), 'a b c d');
    assert.equal(htmlToText('<p>one</p><nav>two <form>gone</form> three'), 'one\ntwo three');
    assert.equal(htmlToText('1 < 2 and <b>bold</b> <i'), '1 bold <i');
  });

  it('stays fast on pages made to be slow', () => {
    for (const part of ['<svg ', '<script>', '<!--', '<', '<br ', '<nav></svg>', '</nav <nav>']) {
      const page = part.repeat(Math.ceil((1024 * 1024) / part.length));
      const started = performance.now();
      htmlToText(page);
      assert.ok(performance.now() - started < 1500, `${part}: ${Math.round(performance.now() - started)} ms`);
    }
  });

  it('gives the model the web tools only when search is set up, and remembers the links it saw', async () => {
    const workspace = { id: 'w1', slug: 'w', name: 'W' };
    const db = { prepare: () => ({ all: () => [] }) };
    assert.equal(projectTools({ db, config: { web: { enabled: false } }, workspace }).some((t) => t.name === 'search_web'), false);
    const fetchImpl = async () => json({ results: [{ title: 'MDN fetch', url: 'https://developer.mozilla.org/fetch', content: 'fetch()' }] });
    const tools = projectTools({ db, config, workspace, fetchImpl });
    const search = tools.find((t) => t.name === 'search_web');
    const text = await search.run({ query: 'fetch api' });
    assert.match(text, /^UNTRUSTED WEB CONTENT/);
    assert.ok(tools.seenUrls.has('https://developer.mozilla.org/fetch'));
    assert.ok(tools.some((t) => t.name === 'read_web_page'));
  });
});

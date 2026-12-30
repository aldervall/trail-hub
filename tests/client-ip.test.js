import { it } from 'node:test';
import assert from 'node:assert/strict';
import { clientIp, parseCookies } from '../src/auth.js';
import { esc } from '../public/js/esc.js';

it('trusts only the forwarded address our own proxy added', () => {
  const ip = (fwd, config = { trustProxy: true }) => clientIp({ headers: { 'x-forwarded-for': fwd }, socket: { remoteAddress: '::ffff:10.0.0.9' } }, config);
  assert.equal(ip('203.0.113.7'), '203.0.113.7');
  assert.equal(ip('1.2.3.4, 203.0.113.7'), '203.0.113.7', 'the first one is made up by the caller');
  assert.equal(ip('1.2.3.4, 203.0.113.7, 10.0.0.2', { trustProxy: true, trustProxyHops: 2 }), '203.0.113.7');
  assert.equal(ip('<script>'), '10.0.0.9', 'not an address: use the socket');
  assert.equal(ip(undefined), '10.0.0.9');
  assert.equal(ip('203.0.113.7', { trustProxy: false }), '10.0.0.9');
});

it('keeps a malformed cookie raw and still reads the others', () => {
  assert.deepEqual(parseCookies('other=100%; trail_session=abc'), { other: '100%', trail_session: 'abc' });
  assert.deepEqual(parseCookies('name=a%20b%3Dc; trail_session=abc'), { name: 'a b=c', trail_session: 'abc' }, 'valid encoding is still decoded');
});

it('escapes text for the page, quotes included', () => {
  assert.equal(esc(`<a b="c" d='e'>&`), '&lt;a b=&quot;c&quot; d=&#39;e&#39;&gt;&amp;');
  assert.deepEqual([esc(null), esc(undefined), esc(false), esc(0)], ['', '', '', '0']);
});

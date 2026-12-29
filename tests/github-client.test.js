import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { generateKeyPairSync } from 'node:crypto';
import { createGitHubClient, readState, signState } from '../src/github.js';

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });

describe('GitHub install state', () => {
  const secret = 'state-secret';

  it('rejects a signature with non-ASCII characters instead of throwing', () => {
    assert.equal(readState(secret, 'abc.' + 'é'.repeat(43)), null);
  });

  it('accepts a signed state until it expires', () => {
    const now = Date.now();
    const state = signState(secret, { workspaceId: 'w1', userId: 'u1' }, now);
    assert.deepEqual(readState(secret, state, now + 9 * 60_000), { workspaceId: 'w1', userId: 'u1', issuedAt: now });
    assert.equal(readState(secret, state, now + 11 * 60_000), null);
  });
});

describe('GitHub client when GitHub does not answer', () => {
  let server;
  let client;
  let seen;
  let answer; // (request number for this path, res) => void

  before(async () => {
    server = createServer((req, res) => {
      req.resume();
      const key = `${req.method} ${req.url}`;
      seen.push(key);
      answer(key, res, seen.filter((k) => k === key).length);
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const github = { appId: '1', privateKey, apiUrl: `http://127.0.0.1:${server.address().port}` };
    client = () => createGitHubClient(github, { timeoutMs: 500 });
  });
  after(() => {
    server.closeAllConnections();
    server.close();
  });
  beforeEach(() => {
    seen = [];
  });

  const send = (res, data, status = 200) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(data));
  const token = (res) => send(res, { token: 't', expires_at: new Date(Date.now() + 3_600_000).toISOString() });
  const isToken = (key) => key.includes('access_tokens');
  const half = (res) => res.writeHead(200, { 'content-type': 'application/json' }).write('{"full_'); // the body never ends

  it('gives up on a body that never ends, after one more try', async () => {
    answer = (key, res) => (isToken(key) ? token(res) : half(res));
    await assert.rejects(client().getRepo('1', 'a/b'), (err) => err.timeout === true && !err.ambiguous && /timed out/.test(err.message));
    assert.equal(seen.filter((k) => k === 'GET /repos/a/b').length, 2);
  });

  it('reads again after a timeout or a dropped connection, also for the token', async () => {
    answer = (key, res, n) => {
      if (n === 1) return isToken(key) ? res.destroy() : half(res);
      return isToken(key) ? token(res) : send(res, { full_name: 'a/b' });
    };
    assert.deepEqual(await client().getRepo('1', 'a/b'), { full_name: 'a/b' });
  });

  it('never sends a write twice, and says that GitHub may have done it', async () => {
    for (const [how, check] of [[half, (err) => err.timeout], [(res) => res.destroy(), (err) => err.network], [(res) => send(res, { message: 'bad gateway' }, 502), (err) => err.status === 502]]) {
      seen = [];
      answer = (key, res) => (isToken(key) ? token(res) : how(res));
      await assert.rejects(client().createIssue('1', 'a/b', { title: 't', body: 'b' }), (err) => err.ambiguous === true && Boolean(check(err)));
      assert.equal(seen.filter((k) => !isToken(k)).length, 1);
    }
    answer = (key, res) => (isToken(key) ? token(res) : send(res, { message: 'no' }, 403));
    await assert.rejects(client().createIssue('1', 'a/b', { title: 't', body: 'b' }), (err) => err.status === 403 && !err.ambiguous);
  });

  it('a missing file is null; a missing branch or commit is an error', async () => {
    let message = 'Not Found';
    answer = (key, res) => (isToken(key) ? token(res) : send(res, { message }, 404));
    const c = client();
    assert.equal(await c.getFile('1', 'a/b', 'src/new.js', 'main'), null);
    message = 'No commit found for the ref gone';
    await assert.rejects(c.getFile('1', 'a/b', 'src/new.js', 'gone'), { status: 404 });
  });

  it('finds its own PR by branch, and a review by commit and text', async () => {
    answer = (key, res) => {
      if (isToken(key)) return token(res);
      if (key.includes('/reviews')) return send(res, [{ commit_id: 'old', body: 'mine' }, { commit_id: 'new', body: 'theirs' }, { commit_id: 'new', body: 'mine too' }]);
      return send(res, [{ number: 1, head: { ref: 'other' } }, { number: 2, head: { ref: 'fix/x' } }]);
    };
    const c = client();
    assert.equal((await c.findPull('1', 'a/b', 'fix/x')).number, 2);
    assert.ok(seen.includes('GET /repos/a/b/pulls?state=open&head=a%3Afix%2Fx'));
    assert.equal(await c.findPull('1', 'a/b', 'fix/y'), null);
    assert.equal((await c.findReview('1', 'a/b', 3, { commitId: 'new', starts: 'mine' })).body, 'mine too');
  });
});

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { createGitHubClient } from '../src/github.js';

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const github = { appId: '42', privateKey, apiUrl: 'https://api.github.test' };
const now = 1_800_000_000_000;

function setup(t, { status = 429, reset, remaining = '0', succeedAfter = Infinity } = {}) {
  const delays = [];
  let requests = 0;
  t.mock.method(Date, 'now', () => now);
  // Capture the requested delay, including NaN, without sleeping or keeping a
  // real timer alive. Test-context mocks are restored after each test.
  t.mock.method(globalThis, 'setTimeout', (resolve, delay) => {
    delays.push(delay);
    queueMicrotask(resolve);
    return { unref() {} };
  });
  const client = createGitHubClient(github, {
    fetchImpl: async (url, init) => {
      assert.equal(url, 'https://api.github.test/app/installations/123');
      assert.equal(init.method, 'GET');
      requests += 1;
      if (requests > succeedAfter) return Response.json({ id: 123 });
      const headers = {};
      if (remaining !== null) headers['x-ratelimit-remaining'] = remaining;
      if (reset !== undefined) headers['x-ratelimit-reset'] = reset;
      return Response.json({ message: 'rate limited' }, { status, headers });
    },
  });
  return { client, delays, requests: () => requests };
}

// These tests characterize the existing retry policy. In particular, NaN is
// not bounded by Math.min/Math.max: removing the wait guard changes behavior.
describe('GitHub client rate-limit retries', () => {
  for (const status of [403, 429]) {
    for (const { name, reset, delay } of [
      { name: 'missing reset', reset: undefined, delay: 1000 },
      { name: 'past reset', reset: String(now / 1000 - 10), delay: 1000 },
      { name: 'near reset', reset: String(now / 1000 + 5), delay: 5000 },
      { name: 'far reset', reset: String(now / 1000 + 120), delay: 60_000 },
    ]) {
      it(`${status}: ${name} retries twice with a bounded delay, then preserves the API error`, async (t) => {
        const { client, delays, requests } = setup(t, { status, reset });
        await assert.rejects(client.getInstallation('123'), {
          status,
          message: `GitHub GET /app/installations/123 → ${status}: rate limited`,
        });
        assert.equal(requests(), 3);
        assert.deepEqual(delays, [delay, delay]);
      });
    }

    it(`${status}: a malformed reset fails immediately without scheduling a NaN delay`, async (t) => {
      const { client, delays, requests } = setup(t, { status, reset: 'not-a-number' });
      await assert.rejects(client.getInstallation('123'), { status });
      assert.equal(requests(), 1);
      assert.deepEqual(delays, []);
    });

    it(`${status}: a successful retry returns its response and stops retrying`, async (t) => {
      const { client, delays, requests } = setup(t, { status, succeedAfter: 1 });
      assert.deepEqual(await client.getInstallation('123'), { id: 123 });
      assert.equal(requests(), 2);
      assert.deepEqual(delays, [1000]);
    });
  }

  it('429 retries even without a remaining-quota header', async (t) => {
    const { client, delays, requests } = setup(t, { remaining: null });
    await assert.rejects(client.getInstallation('123'), { status: 429 });
    assert.equal(requests(), 3);
    assert.deepEqual(delays, [1000, 1000]);
  });

  for (const remaining of [null, '1']) {
    it(`403 with remaining=${remaining} is not treated as a rate limit`, async (t) => {
      const { client, delays, requests } = setup(t, { status: 403, remaining });
      await assert.rejects(client.getInstallation('123'), { status: 403 });
      assert.equal(requests(), 1);
      assert.deepEqual(delays, []);
    });
  }
});

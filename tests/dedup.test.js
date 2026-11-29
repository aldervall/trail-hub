import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../src/db.js';
import { createUserWithStarterWorkspace } from '../src/auth.js';
import { createLearning } from '../src/memory.js';
import { findNearDuplicate } from '../src/embeddings.js';

// Fake embedder: texts mentioning "retry" point one way, everything else another.
const fetchImpl = async (_url, init) => {
  const { input } = JSON.parse(init.body);
  const data = input.map((t, index) => ({ index, embedding: /retry/i.test(t) ? [1, 0.05, 0] : [0, 1, 0] }));
  return new Response(JSON.stringify({ data }), { status: 200, headers: { 'content-type': 'application/json' } });
};
const config = { ai: { embeddings: { enabled: true, baseUrl: 'http://embed.test/v1', model: 'm' }, curation: { dedupThreshold: 0.9 } } };

describe('near-duplicate memory proposals', () => {
  const db = openDatabase(':memory:');
  const { workspace, user } = createUserWithStarterWorkspace(db, { username: 'a', password: 'passw0rd-long-enough', displayName: 'A' });
  const author = { id: user.id, display_name: 'A' };
  createLearning(db, workspace.id, author, { title: 'Always retry flaky GitHub calls', body: 'Wrap GitHub requests in a retry with backoff.', status: 'held' });

  it('catches an exact title without the embedder', async () => {
    const hit = await findNearDuplicate(db, { ai: { embeddings: { enabled: false } } }, workspace.id, { title: 'always RETRY flaky GitHub calls!', body: 'x' });
    assert.ok(hit);
    assert.equal(hit.score, 1);
  });

  it('catches a reworded duplicate by similarity, including held proposals', async () => {
    const hit = await findNearDuplicate(db, config, workspace.id, { title: 'GitHub requests need backoff', body: 'Use retry when the API flakes.' }, { fetchImpl });
    assert.ok(hit, 'near duplicate found');
    assert.ok(hit.score >= 0.9);
  });

  it('lets a genuinely new memory through, and survives an embedder failure', async () => {
    assert.equal(await findNearDuplicate(db, config, workspace.id, { title: 'Use tabs', body: 'Indent with tabs.' }, { fetchImpl }), null);
    const broken = async () => { throw new Error('down'); };
    assert.equal(await findNearDuplicate(db, config, workspace.id, { title: 'Something else', body: 'retry' }, { fetchImpl: broken }), null);
  });
});

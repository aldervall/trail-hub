/**
 * Local embeddings for memory recall. Vectors live beside each learning in
 * `learning_embeddings` and are rebuilt when the learning text changes. Ranking
 * blends the existing lexical score with cosine similarity, and falls back to
 * lexical-only recall whenever the embedder is off or unavailable.
 */

import { createHash } from 'node:crypto';
import { traceCall } from './llm-trace.js';
import { listLearnings, rankLearnings } from './memory.js';

const DEFAULT_EMBED = {
  enabled: true,
  baseUrl: 'http://10.10.0.5:11434/v1',
  model: 'snowflake-arctic-embed2-8k',
  timeoutMs: 60_000,
  batchSize: 16,
};

function embedConfig(config) {
  return { ...DEFAULT_EMBED, ...(config?.ai?.embeddings || {}) };
}

export function learningText(item) {
  return [
    item.title,
    item.description,
    item.body,
    item.repo ? `repo: ${item.repo}` : '',
    (item.files || []).join(' '),
    (item.tags || []).map((t) => `#${t}`).join(' '),
  ]
    .filter(Boolean)
    .join('\n')
    // ≈ 7.5k tokens: fits the 8192-token embedder window (Ollama silently
    // truncates beyond num_ctx/num_batch, which default to 2048 for BERT).
    .slice(0, 24_000);
}

function contentHash(text) {
  return createHash('sha256').update(text).digest('hex');
}

export async function embedTexts(texts, { config, fetchImpl = fetch } = {}) {
  const cfg = embedConfig(config);
  const input = Array.isArray(texts) ? texts : [texts];
  if (!input.length) return [];
  const endpoint = cfg.baseUrl.endsWith('/embeddings') ? cfg.baseUrl : `${cfg.baseUrl}/embeddings`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), cfg.timeoutMs);
  const trace = traceCall({ kind: 'embed', model: cfg.model, endpoint });
  try {
    const r = await fetchImpl(endpoint, {
      method: 'POST',
      signal: controller.signal,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: cfg.model, input }),
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(data?.error?.message || data?.message || `Embeddings HTTP ${r.status}`);
    const rows = Array.isArray(data?.data) ? [...data.data].sort((a, b) => (a.index || 0) - (b.index || 0)) : [];
    const vectors = rows.map((row) => row.embedding).filter((v) => Array.isArray(v) && v.length);
    if (vectors.length !== input.length) {
      throw new Error(`Embedder returned ${vectors.length} vectors for ${input.length} inputs`);
    }
    trace.end({ promptTokens: Number(data?.usage?.prompt_tokens || 0) });
    return vectors;
  } catch (err) {
    trace.end({ ok: false, error: err?.name === 'AbortError' ? `timeout after ${cfg.timeoutMs}ms` : err?.message });
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

export function cosine(a = [], b = []) {
  const len = Math.min(a.length, b.length);
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < len; i += 1) {
    dot += Number(a[i]) * Number(b[i]);
    normA += Number(a[i]) ** 2;
    normB += Number(b[i]) ** 2;
  }
  if (!normA || !normB) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

/** Embeds new or changed active learnings; returns counts instead of throwing. */
export async function indexLearnings(db, config, { workspaceId, fetchImpl = fetch, force = false, limit = 100 } = {}) {
  const cfg = embedConfig(config);
  if (!cfg.enabled) return { indexed: 0, skipped: 0, enabled: false };
  try {
    const all = listLearnings(db, workspaceId, { status: 'active', excludePersonal: true });
    const existing = new Map(
      db
        .prepare('SELECT learning_id, model, content_hash FROM learning_embeddings WHERE workspace_id = ?')
        .all(workspaceId)
        .map((row) => [row.learning_id, row]),
    );
    const stale = [];
    for (const item of all) {
      const text = learningText(item);
      const hash = contentHash(text);
      const row = existing.get(item.id);
      if (!force && row?.model === cfg.model && row?.content_hash === hash) continue;
      stale.push({ id: item.id, text, hash });
    }
    const todo = stale.slice(0, limit);
    let indexed = 0;
    const ids = [];
    const ts = new Date().toISOString();
    const upsert = db.prepare(
      `INSERT INTO learning_embeddings (learning_id, workspace_id, model, content_hash, dim, vector_json, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(learning_id) DO UPDATE SET
         workspace_id = excluded.workspace_id, model = excluded.model,
         content_hash = excluded.content_hash, dim = excluded.dim,
         vector_json = excluded.vector_json, updated_at = excluded.updated_at`,
    );
    for (let i = 0; i < todo.length; i += cfg.batchSize) {
      const batch = todo.slice(i, i + cfg.batchSize);
      const vectors = await embedTexts(batch.map((entry) => entry.text), { config, fetchImpl });
      batch.forEach((entry, j) => {
        const vector = vectors[j];
        upsert.run(entry.id, workspaceId, cfg.model, entry.hash, vector.length, JSON.stringify(vector), ts);
        indexed += 1;
        ids.push(entry.id);
      });
    }
    return { indexed, ids, skipped: all.length - indexed, enabled: true };
  } catch (err) {
    return { indexed: 0, ids: [], skipped: 0, enabled: true, error: String(err?.message || err) };
  }
}

// Agents re-ask the same questions constantly; keep recent query vectors so
// get_context / search_learnings skip the embedder round-trip on a repeat.
const QUERY_CACHE_MAX = 200;
const queryCache = new Map();

async function queryVectorFor(query, { config, fetchImpl }) {
  const key = `${embedConfig(config).model}\u0000${query}`;
  if (queryCache.has(key)) {
    const hit = queryCache.get(key);
    queryCache.delete(key);
    queryCache.set(key, hit);
    return hit;
  }
  const [vector] = await embedTexts([query], { config, fetchImpl });
  if (vector) {
    queryCache.set(key, vector);
    if (queryCache.size > QUERY_CACHE_MAX) queryCache.delete(queryCache.keys().next().value);
  }
  return vector;
}

/** Lexical recall first, then a cosine blend. Never fails because of the embedder. */
export async function rankLearningsSemantic(
  items,
  query,
  { db, config, workspaceId, repo = '', files = [], limit = 25, fetchImpl = fetch } = {},
) {
  const cfg = embedConfig(config);
  const poolSize = Math.max(limit * 3, 30);
  const lexical = rankLearnings(items, query, { repo, files, limit: poolSize });
  if (!cfg.enabled || !query || !lexical.length) return lexical.slice(0, limit);
  try {
    const queryVector = await queryVectorFor(query, { config, fetchImpl });
    if (!queryVector) return lexical.slice(0, limit);
    const ids = lexical.map((item) => item.id);
    const placeholders = ids.map(() => '?').join(',');
    const rows = db
      .prepare(`SELECT learning_id, vector_json FROM learning_embeddings WHERE workspace_id = ? AND learning_id IN (${placeholders})`)
      .all(workspaceId, ...ids);
    const byId = new Map(rows.map((row) => [row.learning_id, row.vector_json]));
    const blended = lexical.map((item, index) => {
      const stored = byId.get(item.id);
      const vector = stored ? JSON.parse(stored) : null;
      const similarity = vector ? cosine(queryVector, vector) : 0;
      const rankScore = 1 - index / lexical.length;
      return { item, score: rankScore * 0.4 + similarity * 0.6 + (item.always_follow ? 0.05 : 0) };
    });
    blended.sort((a, b) => b.score - a.score);
    return blended.slice(0, limit).map((entry) => entry.item);
  } catch {
    return lexical.slice(0, limit);
  }
}

const normTitle = (s) => String(s || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/**
 * Is this proposed memory already (nearly) known? Compares against the team's
 * active and held memories by embedding similarity, with an exact-title check
 * as the fallback when the embedder is off. Returns { learning, score } or null.
 */
export async function findNearDuplicate(
  db,
  config,
  workspaceId,
  candidate,
  { threshold = Number(config?.ai?.curation?.dedupThreshold ?? 0.9), fetchImpl = fetch } = {},
) {
  const pool = db
    .prepare(
      `SELECT id, title FROM learnings
        WHERE workspace_id = ? AND status IN ('active','held') AND scope != 'personal'
        ORDER BY updated_at DESC LIMIT 300`,
    )
    .all(workspaceId);
  if (!pool.length) return null;
  const sameTitle = pool.find((l) => normTitle(l.title) === normTitle(candidate.title));
  if (sameTitle) return { learning: sameTitle, score: 1 };

  const cfg = embedConfig(config);
  if (!cfg.enabled) return null;
  try {
    const [vector] = await embedTexts([learningText(candidate)], { config, fetchImpl });
    if (!vector) return null;
    const placeholders = pool.map(() => '?').join(',');
    const stored = new Map(
      db
        .prepare(`SELECT learning_id, vector_json FROM learning_embeddings WHERE workspace_id = ? AND model = ? AND learning_id IN (${placeholders})`)
        .all(workspaceId, cfg.model, ...pool.map((l) => l.id))
        .map((r) => [r.learning_id, JSON.parse(r.vector_json)]),
    );
    // Held proposals are not indexed yet: embed a few on the fly.
    const missing = pool.filter((l) => !stored.has(l.id)).slice(0, 30);
    if (missing.length) {
      const rows = db
        .prepare(`SELECT * FROM learnings WHERE id IN (${missing.map(() => '?').join(',')})`)
        .all(...missing.map((l) => l.id))
        .map((r) => ({ ...r, files: safeArray(r.files_json), tags: safeArray(r.tags_json) }));
      const vectors = await embedTexts(rows.map(learningText), { config, fetchImpl });
      rows.forEach((r, i) => vectors[i] && stored.set(r.id, vectors[i]));
    }
    let best = null;
    for (const l of pool) {
      const v = stored.get(l.id);
      const score = v ? cosine(vector, v) : 0;
      if (!best || score > best.score) best = { learning: l, score };
    }
    return best && best.score >= threshold ? best : null;
  } catch {
    return null; // never block a proposal because the embedder hiccuped
  }
}

function safeArray(text) {
  try {
    const v = JSON.parse(text || '[]');
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

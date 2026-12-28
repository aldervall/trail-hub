/**
 * Continuous improvement for stored learnings. A local model and the embedder
 * keep every project's memory sharp:
 *  - a semantic pass (no LLM) links related notes and spots near-duplicates,
 *  - a rotating curation pass asks the local model for sharper wording,
 *    merges and stale notes.
 * High-confidence changes are applied automatically behind strict gates and
 * can always be reverted; everything else waits for a person as a suggestion.
 */

import { aiOptions, projectAiOptions } from './ai-options.js';
import { aiSchedules } from './ai-schedules.js';
import { createHash, randomUUID } from 'node:crypto';
import { createLearningLink, deleteLearningLink, listLearnings, updateLearning } from './memory.js';
import { runWithLlmContext } from './llm-trace.js';
import { TASK, intentFor } from './ai-intent.js';
import { issuesWaiting, rankProjects } from './ai-priority.js';
import { LocalAiOffError, allTargetsOff, callLocalChat, hasAnyTarget, hasTargetFor, parseJsonObject } from './local-llm.js';
import { cosine, indexLearnings } from './embeddings.js';
import { createGitHubClient } from './github.js';
import { createGitHubReviewer } from './github-review.js';
import { CURATION_RUBRIC, curationSystem } from './prompts.js';

const KINDS = ['sharpen', 'merge', 'stale'];
const DAY_MS = 86_400_000;
const DISMISS_COOLDOWN_DAYS = 14;
const STALE_MIN_AGE_DAYS = 90;
const MAX_SEMANTIC_NOTES = 600;
// Small local models run with 4–8k token windows; keep the notes block well
// inside that (≈ 4 chars per token) so the answer always fits.
const DEFAULT_PROMPT_CHARS = 9000;
const MIN_BODY_CHARS = 240;

const SUGGESTION_SCHEMA = {
  type: 'object',
  properties: {
    suggestions: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          kind: { type: 'string', enum: KINDS },
          learning_id: { type: 'string' },
          title: { type: 'string' },
          body: { type: 'string' },
          duplicate_of: { type: 'string' },
          rationale: { type: 'string' },
          confidence: { type: 'number', minimum: 0, maximum: 1 },
        },
        required: ['kind', 'learning_id', 'rationale', 'confidence'],
      },
    },
  },
  required: ['suggestions'],
};

export function curationSettings(config) {
  const c = config?.ai?.curation || {};
  const unit = (value, fallback) => {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 && n <= 1 ? n : fallback;
  };
  const count = (value, fallback) => {
    const n = Number(value);
    return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
  };
  return {
    enabled: Boolean(c.enabled),
    batchSize: Math.max(1, count(c.batchSize, 20)),
    autoApply: c.autoApply !== false,
    autoConfidence: unit(c.autoConfidence, 0.9),
    staleConfidence: Math.max(unit(c.autoConfidence, 0.9), unit(c.staleConfidence, 0.95)),
    linkThreshold: unit(c.linkThreshold, 0.82),
    mergeThreshold: unit(c.mergeThreshold, 0.95),
    maxAutoPerPass: count(c.maxAutoPerPass, 5),
    maxLinksPerPass: count(c.maxLinksPerPass, 10),
    promptChars: Math.max(2000, count(c.promptChars, DEFAULT_PROMPT_CHARS)),
  };
}

/** Fit the batch into the prompt budget: shorter excerpts first, then fewer notes. */
function fitBatch(batch, promptChars) {
  let notes = [...batch];
  while (notes.length > 1) {
    const perNote = Math.floor(promptChars / notes.length);
    if (perNote >= MIN_BODY_CHARS + 120) break;
    notes = notes.slice(0, -1);
  }
  const perNote = Math.floor(promptChars / Math.max(1, notes.length));
  return {
    notes,
    bodyChars: (item) => Math.max(MIN_BODY_CHARS, Math.min(1400, perNote - String(item.title || '').length - 60)),
  };
}

function buildPrompt(workspace, learnings, { mergeHints = [], avoid = [], bodyChars = () => 1400 } = {}) {
  const notes = learnings
    .map((item, index) => {
      const body = String(item.body);
      const limit = bodyChars(item);
      const excerpt = body.length > limit ? `${body.slice(0, limit)} …(truncated)` : body;
      const meta =
        item.kind === 'skill'
          ? ` [skill${item.description ? ` — when to use: ${item.description}` : ''}]`
          : item.always_follow || item.kind === 'rule'
            ? ' [rule]'
            : '';
      return `${index + 1}. id=${item.id}${meta}\n   title: ${item.title}\n   body: ${excerpt}`;
    })
    .join('\n');
  const systemPrompt = curationSystem({ project: workspace.name });
  const prompt = [
    'Review these learnings for: sharper title/body wording, near-duplicates to merge, and clearly stale notes.',
    'For "sharpen", include the complete replacement title and body. Keep every fact, command and path.',
    'For a [skill], sharpen its steps so they are concrete, ordered, and self-contained (keep every command, path, and flag). Skill edits always wait for a person to review.',
    'Never "sharpen" a note whose body is marked …(truncated): you have not seen all of it.',
    'For "merge", include duplicate_of with the id of the canonical note to keep.',
    'For "stale", give a rationale; do not include new text.',
    'Only use learning ids from the list below.',
    CURATION_RUBRIC,
    mergeHints.length
      ? `The embedder flags these pairs as near-duplicates (check them first):\n${mergeHints
          .map((h) => `- ${h.learning_id} looks like ${h.duplicate_of} (similarity ${h.score.toFixed(2)})`)
          .join('\n')}`
      : '',
    avoid.length
      ? `People rejected these earlier proposals; do not propose anything like them again:\n${avoid
          .map((r) => `- ${r.kind}: ${r.rationale}`)
          .join('\n')}`
      : '',
    // callLocalChat appends the JSON schema once; repeating it here only costs tokens.
    '',
    notes,
  ]
    .filter((line) => line !== '')
    .join('\n');
  return { systemPrompt, prompt };
}

function sourceHash(suggestion) {
  return createHash('sha256')
    .update(
      [
        suggestion.kind,
        suggestion.learning_id || '',
        suggestion.title || '',
        suggestion.body || '',
        suggestion.duplicate_of || '',
        suggestion.rationale || '',
      ].join('\u0000'),
    )
    .digest('hex');
}

function logActivity(db, workspaceId, userId, kind, targetId, summary) {
  db.prepare(
    'INSERT INTO activity (id, workspace_id, user_id, kind, target_id, summary, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).run(randomUUID(), workspaceId, userId || null, kind, targetId || '', summary, new Date().toISOString());
}

function insertSuggestion(db, workspaceId, s) {
  const id = randomUUID();
  const ts = new Date().toISOString();
  const info = db
    .prepare(
      `INSERT OR IGNORE INTO learning_suggestions
         (id, workspace_id, learning_id, duplicate_of, kind, title, body, rationale, source_hash, status,
          created_by, created_at, updated_at, confidence)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?)`,
    )
    .run(
      id,
      workspaceId,
      s.learning_id,
      s.duplicate_of || null,
      s.kind,
      s.title || '',
      s.body || '',
      s.rationale,
      sourceHash(s),
      s.created_by || 'local-curation',
      ts,
      ts,
      Number.isFinite(s.confidence) ? s.confidence : null,
    );
  if (!info.changes) return null;
  return db.prepare('SELECT * FROM learning_suggestions WHERE id = ?').get(id);
}

/** Learning ids (per kind) that people dismissed or reverted recently: do not re-propose. */
function rejectedRecently(db, workspaceId) {
  const since = new Date(Date.now() - DISMISS_COOLDOWN_DAYS * DAY_MS).toISOString();
  const rows = db
    .prepare(
      `SELECT learning_id, kind FROM learning_suggestions
        WHERE workspace_id = ? AND status IN ('dismissed', 'reverted') AND updated_at >= ?`,
    )
    .all(workspaceId, since);
  return new Set(rows.map((r) => `${r.kind}:${r.learning_id}`));
}

/**
 * Executes one suggestion against the learning. `status` is 'applied' for a
 * person's click and 'auto_applied' for the worker. Stores the previous state
 * so revertLearningSuggestion can undo it exactly.
 */
function applyRow(db, workspaceId, row, user, status = 'applied') {
  const learning = db
    .prepare('SELECT id, title, body, status FROM learnings WHERE id = ? AND workspace_id = ?')
    .get(row.learning_id, workspaceId);
  if (!learning) return null;
  const previous = JSON.stringify({ title: learning.title, body: learning.body, status: learning.status });

  let updated = null;
  let linkId = '';
  if (row.kind === 'sharpen') {
    updated = updateLearning(db, workspaceId, row.learning_id, user, { title: row.title, body: row.body });
  } else if (row.kind === 'merge') {
    if (!row.duplicate_of) return null;
    updated = updateLearning(db, workspaceId, row.learning_id, user, { status: 'superseded' });
    if (updated) {
      try {
        const link = createLearningLink(db, workspaceId, {
          from_id: row.duplicate_of,
          to_id: row.learning_id,
          relation: 'replaces',
        });
        linkId = link?.id || '';
      } catch {
        /* the link is a bonus; the status change is the actual improvement */
      }
    }
  } else if (row.kind === 'stale') {
    updated = updateLearning(db, workspaceId, row.learning_id, user, { status: 'archived' });
  } else if (row.kind === 'link') {
    if (!row.duplicate_of) return null;
    try {
      const link = createLearningLink(db, workspaceId, {
        from_id: row.learning_id,
        to_id: row.duplicate_of,
        relation: 'relates_to',
      });
      linkId = link?.id || '';
      updated = link ? learning : null;
    } catch {
      updated = null;
    }
  }
  if (!updated) return null;

  db.prepare(
    'UPDATE learning_suggestions SET status = ?, previous_json = ?, link_id = ?, updated_at = ? WHERE id = ?',
  ).run(status, previous, linkId, new Date().toISOString(), row.id);
  logActivity(
    db,
    workspaceId,
    user?.id,
    status === 'auto_applied' ? 'curation_auto_applied' : 'curation_applied',
    row.learning_id,
    `${status === 'auto_applied' ? 'Local AI auto-applied' : 'Applied local-AI suggestion'}: ${row.kind}`,
  );
  return { ...row, status, previous_json: previous, link_id: linkId };
}

/**
 * Sharpened notes are always applied (the team decided they never wait for a
 * person; every change can be undone). Only protected notes are never
 * rewritten, and a note edited after the suggestion keeps the person's edit.
 */
function sharpenApplies(row, learning) {
  if (!row.title || !row.body) return false;
  return !(learning.updated_at && row.created_at && learning.updated_at > row.created_at);
}

/** The strict gates for applying a model proposal without a person. */
function passesAutoGate(settings, row, { learning, other, similarity }) {
  if (!settings.autoApply || !learning) return false;
  const confidence = Number(row.confidence);
  if (learning.always_follow || learning.kind === 'skill' || learning.kind === 'rule') return false;
  if (row.kind === 'sharpen') return sharpenApplies(row, learning);
  if (row.kind === 'merge') {
    if (!other || other.always_follow || other.kind === 'skill' || other.kind === 'rule') return false;
    return confidence >= settings.autoConfidence && similarity >= settings.mergeThreshold;
  }
  if (row.kind === 'stale') {
    const age = Date.now() - Date.parse(learning.updated_at || learning.created_at || 0);
    return confidence >= settings.staleConfidence && learning.reuse_count === 0 && age >= STALE_MIN_AGE_DAYS * DAY_MS;
  }
  return false;
}

function loadVectors(db, config, workspaceId) {
  const model = config?.ai?.embeddings?.model || '';
  const rows = db
    .prepare(
      `SELECT e.learning_id, e.vector_json
         FROM learning_embeddings e
         JOIN learnings l ON l.id = e.learning_id
        WHERE e.workspace_id = ? AND (? = '' OR e.model = ?)
          AND l.status = 'active' AND l.scope != 'personal'
        ORDER BY l.updated_at DESC
        LIMIT ?`,
    )
    .all(workspaceId, model, model, MAX_SEMANTIC_NOTES);
  const vectors = new Map();
  for (const row of rows) {
    try {
      const v = JSON.parse(row.vector_json);
      if (Array.isArray(v) && v.length) vectors.set(row.learning_id, v);
    } catch {
      /* skip a corrupt row; the next embedding pass rewrites it */
    }
  }
  return vectors;
}

/**
 * Embedding-only pass: auto-links related notes and returns near-duplicate
 * pairs for the curation model to confirm. No LLM call.
 */
export function runSemanticPass(db, config, workspace) {
  const settings = curationSettings(config);
  const vectors = loadVectors(db, config, workspace.id);
  const ids = [...vectors.keys()];
  const meta = new Map(
    listLearnings(db, workspace.id, { status: 'active', excludePersonal: true }).map((l) => [l.id, l]),
  );
  const pairKey = (a, b) => (a < b ? `${a}|${b}` : `${b}|${a}`);
  const linked = new Set(
    db
      .prepare('SELECT from_id, to_id FROM learning_links WHERE workspace_id = ?')
      .all(workspace.id)
      .map((r) => pairKey(r.from_id, r.to_id)),
  );
  const rejected = new Set(
    db
      .prepare(
        `SELECT learning_id, duplicate_of FROM learning_suggestions
          WHERE workspace_id = ? AND kind = 'link' AND duplicate_of IS NOT NULL`,
      )
      .all(workspace.id)
      .map((r) => pairKey(r.learning_id, r.duplicate_of)),
  );

  const candidates = [];
  for (let i = 0; i < ids.length; i += 1) {
    for (let j = i + 1; j < ids.length; j += 1) {
      const score = cosine(vectors.get(ids[i]), vectors.get(ids[j]));
      if (score >= settings.linkThreshold) candidates.push({ a: ids[i], b: ids[j], score });
    }
  }
  candidates.sort((x, y) => y.score - x.score);

  const mergeHints = [];
  const links = [];
  const pending = [];
  for (const c of candidates) {
    const A = meta.get(c.a);
    const B = meta.get(c.b);
    if (!A || !B) continue;
    if (c.score >= settings.mergeThreshold) {
      if (mergeHints.length < 5) {
        // Keep the more reused (then older) note; the other becomes the duplicate.
        const keepA = A.reuse_count !== B.reuse_count ? A.reuse_count > B.reuse_count : A.created_at <= B.created_at;
        const keep = keepA ? A : B;
        const drop = keepA ? B : A;
        mergeHints.push({ learning_id: drop.id, duplicate_of: keep.id, score: c.score });
      }
      continue;
    }
    const key = pairKey(c.a, c.b);
    if (linked.has(key) || rejected.has(key)) continue;
    if (links.length + pending.length >= settings.maxLinksPerPass) break;
    const row = insertSuggestion(db, workspace.id, {
      kind: 'link',
      learning_id: c.a,
      duplicate_of: c.b,
      rationale: `Related by meaning (similarity ${c.score.toFixed(2)})`,
      confidence: c.score,
      created_by: 'local-embedder',
    });
    if (!row) continue;
    linked.add(key);
    if (settings.autoApply) {
      const applied = applyRow(db, workspace.id, row, null, 'auto_applied');
      if (applied) links.push({ from: c.a, to: c.b, score: c.score, from_title: A.title, to_title: B.title });
    } else {
      pending.push(row.id);
    }
  }
  return { links, mergeHints, vectors, suggested: pending.length, compared: ids.length };
}

export async function runCurationForWorkspace(
  db,
  config,
  workspace,
  { fetchImpl = fetch, mergeHints = [], vectors = null } = {},
) {
  const settings = curationSettings(config);
  if (!settings.enabled) return { enabled: false, suggested: 0, inspected: 0, autoApplied: [], inspectedIds: [] };
  const all = listLearnings(db, workspace.id, { status: 'active', excludePersonal: true });
  const byId = new Map(all.map((item) => [item.id, item]));
  const cursor = new Map(
    db
      .prepare('SELECT id, last_curated_at FROM learnings WHERE workspace_id = ?')
      .all(workspace.id)
      .map((r) => [r.id, r.last_curated_at || '']),
  );

  // Rotation: never-reviewed notes first, then the longest-unreviewed. Notes in
  // a near-duplicate pair always join the batch so the model can confirm them.
  const hints = mergeHints.filter((h) => byId.has(h.learning_id) && byId.has(h.duplicate_of));
  const hinted = new Set(hints.flatMap((h) => [h.learning_id, h.duplicate_of]));
  const rotated = [...all]
    .filter((item) => !hinted.has(item.id))
    .sort(
      (a, b) =>
        (cursor.get(a.id) || '').localeCompare(cursor.get(b.id) || '') || a.updated_at.localeCompare(b.updated_at),
    );
  const wanted = [...all.filter((item) => hinted.has(item.id)), ...rotated].slice(
    0,
    Math.max(settings.batchSize, hinted.size),
  );
  const { notes: batch, bodyChars } = fitBatch(wanted, settings.promptChars);
  if (!batch.length) return { enabled: true, suggested: 0, inspected: 0, autoApplied: [], inspectedIds: [] };

  const avoid = db
    .prepare(
      `SELECT kind, rationale FROM learning_suggestions
        WHERE workspace_id = ? AND status IN ('dismissed', 'reverted') AND kind != 'link'
        ORDER BY updated_at DESC LIMIT 5`,
    )
    .all(workspace.id);
  const truncated = new Set(batch.filter((item) => String(item.body).length > bodyChars(item)).map((item) => item.id));
  const { systemPrompt, prompt } = buildPrompt(workspace, batch, { mergeHints: hints, avoid, bodyChars });
  const result = await callLocalChat({ systemPrompt, prompt, jsonSchema: SUGGESTION_SCHEMA, purpose: 'memory', config, fetchImpl });
  const parsed = result.structured_output || parseJsonObject(result.result);
  const suggestions = Array.isArray(parsed?.suggestions) ? parsed.suggestions : [];
  const inBatch = new Map(batch.map((item) => [item.id, item]));
  const rejected = rejectedRecently(db, workspace.id);
  const vectorsById = vectors || (hints.length ? loadVectors(db, config, workspace.id) : new Map());

  let suggested = 0;
  const autoApplied = [];
  for (const raw of suggestions) {
    const kind = KINDS.includes(raw?.kind) ? raw.kind : null;
    const learning = inBatch.get(String(raw?.learning_id || ''));
    const rationale = String(raw?.rationale || '').trim().slice(0, 500);
    if (!kind || !learning || !rationale) continue;
    if (rejected.has(`${kind}:${learning.id}`)) continue;
    const title = kind === 'sharpen' ? String(raw.title || '').trim().slice(0, 300) : '';
    const body = kind === 'sharpen' ? String(raw.body || '').trim() : '';
    const duplicateOf = kind === 'merge' ? String(raw.duplicate_of || '').trim() : '';
    if (kind === 'sharpen' && (!title || !body)) continue;
    // A rewrite of a note the model only saw part of would drop the rest.
    if (kind === 'sharpen' && truncated.has(learning.id)) continue;
    if (kind === 'sharpen' && title === learning.title && body === learning.body) continue;
    if (kind === 'merge' && (!duplicateOf || duplicateOf === learning.id || !inBatch.has(duplicateOf))) continue;
    const confidence = Math.min(1, Math.max(0, Number(raw.confidence)));
    const row = insertSuggestion(db, workspace.id, {
      kind,
      learning_id: learning.id,
      duplicate_of: duplicateOf,
      title,
      body,
      rationale,
      confidence: Number.isFinite(confidence) ? confidence : null,
    });
    if (!row) continue;

    const other = duplicateOf ? inBatch.get(duplicateOf) : null;
    const a = vectorsById.get(learning.id);
    const b = other ? vectorsById.get(other.id) : null;
    const similarity = a && b ? cosine(a, b) : 0;
    if (
      (kind === 'sharpen' || autoApplied.length < settings.maxAutoPerPass) &&
      passesAutoGate(settings, row, { learning, other, similarity })
    ) {
      try {
        const applied = applyRow(db, workspace.id, row, null, 'auto_applied');
        if (applied) {
          autoApplied.push({
            id: row.id,
            kind,
            learning_id: learning.id,
            duplicate_of: duplicateOf || null,
            title: title || learning.title,
            files: (learning.files || []).slice(0, 3),
            repo: learning.repo || '',
          });
          continue;
        }
      } catch {
        /* a rejected update (e.g. secret guard) leaves the suggestion pending */
      }
    }
    suggested += 1;
  }

  const ts = new Date().toISOString();
  const mark = db.prepare('UPDATE learnings SET last_curated_at = ? WHERE id = ? AND workspace_id = ?');
  for (const item of batch) mark.run(ts, item.id, workspace.id);

  if (suggested || autoApplied.length) {
    const parts = [];
    if (autoApplied.length) parts.push(`auto-applied ${autoApplied.length}`);
    if (suggested) parts.push(`suggested ${suggested}`);
    logActivity(db, workspace.id, null, 'curation_suggestions', '', `Local AI ${parts.join(' and ')} improvement(s) for ${workspace.name}`);
  }
  return {
    enabled: true,
    suggested,
    inspected: batch.length,
    inspectedIds: batch.map((item) => item.id),
    autoApplied,
    provider: result.provider,
  };
}

/**
 * Applies every waiting suggestion that can be undone without losing anything.
 * Still left for a person: always-follow rules and skills, rewrites that drop a
 * fact or would overwrite a newer edit, merges of notes that are not alike, and
 * archiving a note that is new or in use.
 */
export function acceptPending(db, config, workspace) {
  if (aiOptions(db, config).accept.value !== 'on') return [];
  const settings = curationSettings(config);
  const vectors = loadVectors(db, config, workspace.id);
  const done = [];
  const waiting = db
    .prepare("SELECT * FROM learning_suggestions WHERE workspace_id = ? AND status = 'pending' ORDER BY created_at")
    .all(workspace.id);
  for (const row of waiting) {
    // Read again each time: an earlier change may have merged or archived a note.
    const active = new Map(listLearnings(db, workspace.id, { status: 'active', excludePersonal: true }).map((l) => [l.id, l]));
    const learning = active.get(row.learning_id);
    const other = row.duplicate_of ? active.get(row.duplicate_of) : null;
    const guarded = (l) => l.always_follow || l.kind === 'skill' || l.kind === 'rule';
    if (!learning || (row.duplicate_of && !other)) continue;
    if (row.kind !== 'link' && (guarded(learning) || (other && guarded(other)))) continue;
    if (row.kind === 'sharpen') {
      if (!sharpenApplies(row, learning)) continue;
    } else if (row.kind === 'merge') {
      const a = vectors.get(learning.id);
      const b = other && vectors.get(other.id);
      if (!a || !b || cosine(a, b) < settings.linkThreshold) continue;
    } else if (row.kind === 'stale') {
      const age = Date.now() - Date.parse(learning.updated_at || learning.created_at || 0);
      if (learning.reuse_count > 0 || !(age >= STALE_MIN_AGE_DAYS * DAY_MS)) continue;
    } else if (row.kind !== 'link') continue;
    try {
      if (!applyRow(db, workspace.id, row, null, 'auto_applied')) continue;
    } catch {
      continue; // a refused change, such as one holding a secret, keeps waiting
    }
    done.push({
      id: row.id,
      kind: row.kind,
      learning_id: learning.id,
      duplicate_of: row.duplicate_of || null,
      title: row.title || learning.title,
      files: (learning.files || []).slice(0, 3),
      repo: learning.repo || '',
    });
  }
  return done;
}

export function listSuggestions(db, workspaceId, { status = 'pending', limit = 100 } = {}) {
  const common = `SELECT s.*, l.title AS learning_title, d.title AS duplicate_title
    FROM learning_suggestions s
    LEFT JOIN learnings l ON l.id = s.learning_id
    LEFT JOIN learnings d ON d.id = s.duplicate_of`;
  const rows = status && status !== 'all'
    ? db
        .prepare(`${common} WHERE s.workspace_id = ? AND s.status = ? ORDER BY s.updated_at DESC LIMIT ?`)
        .all(workspaceId, status, limit)
    : db
        .prepare(`${common} WHERE s.workspace_id = ? ORDER BY s.updated_at DESC LIMIT ?`)
        .all(workspaceId, limit);
  return rows.map((row) => ({ ...row }));
}

export function applyLearningSuggestion(db, workspaceId, suggestionId, user) {
  const row = db
    .prepare("SELECT * FROM learning_suggestions WHERE id = ? AND workspace_id = ? AND status = 'pending'")
    .get(suggestionId, workspaceId);
  if (!row) return null;
  return applyRow(db, workspaceId, row, user, 'applied');
}

export function dismissLearningSuggestion(db, workspaceId, suggestionId) {
  const info = db
    .prepare("UPDATE learning_suggestions SET status = 'dismissed', updated_at = ? WHERE id = ? AND workspace_id = ? AND status = 'pending'")
    .run(new Date().toISOString(), suggestionId, workspaceId);
  return info.changes > 0;
}

/** Undo an applied or auto-applied change, restoring the exact previous state. */
export function revertLearningSuggestion(db, workspaceId, suggestionId, user) {
  const row = db
    .prepare(
      "SELECT * FROM learning_suggestions WHERE id = ? AND workspace_id = ? AND status IN ('applied', 'auto_applied')",
    )
    .get(suggestionId, workspaceId);
  if (!row) return null;
  let previous = null;
  try {
    previous = row.previous_json ? JSON.parse(row.previous_json) : null;
  } catch {
    previous = null;
  }
  if (row.link_id) deleteLearningLink(db, workspaceId, row.link_id);
  if (previous && row.kind !== 'link') {
    const restored = updateLearning(db, workspaceId, row.learning_id, user, {
      title: previous.title,
      body: previous.body,
      status: previous.status,
    });
    if (!restored) return null;
  } else if (!previous && row.kind !== 'link') {
    return null;
  }
  db.prepare("UPDATE learning_suggestions SET status = 'reverted', updated_at = ? WHERE id = ?").run(
    new Date().toISOString(),
    row.id,
  );
  logActivity(db, workspaceId, user?.id, 'curation_reverted', row.learning_id, `Reverted local-AI change: ${row.kind}`);
  return { ...row, status: 'reverted' };
}

function publicSemantic(semantic) {
  return {
    links: semantic.links?.length || 0,
    mergeHints: semantic.mergeHints?.length || 0,
    suggested: semantic.suggested || 0,
    compared: semantic.compared || 0,
  };
}

const AUTO_TOOL = { sharpen: 'ai_sharpen', merge: 'ai_merge', stale: 'ai_stale' };
const today = () => new Date().toISOString().slice(0, 10);
const memNodes = (ws, ids = []) => [`ws:${ws.id}`, ...ids.filter(Boolean).map((id) => `mem:${id}`)];

/** One background service for embedding refresh, semantic linking and curation across every project. */
export function createImprovementWorker(db, config, { fetchImpl = fetch, liveHub = null, mcpPool = null, githubClient = null } = {}) {
  let timer = null;
  let running = false;
  let stopped = true;
  let nextEmbeddingsAt = Infinity;
  let nextCurationAt = Infinity;
  let nextGithubAt = Infinity;
  let lastCurationAt = 0;
  let lastGithubAt = 0;

  const embeddingIntervalMs = Math.max(60_000, Number(config?.ai?.embeddings?.intervalMs) || 300_000);
  const schedules = () => aiSchedules(db, config);
  const CONTINUE_MS = Math.max(1000, Number(config?.ai?.curation?.continueMs) || 60_000);
  const retryMs = Math.max(60_000, Number(config?.ai?.curation?.retryMs) || 300_000);
  const indexLimit = Math.max(1, Number(config?.ai?.embeddings?.indexLimit) || 500);
  const stats = {
    runs: 0,
    failures: 0,
    consecutiveFailures: 0,
    lastRunAt: null,
    lastSuccessAt: null,
    lastError: null,
    nextRunAt: null,
    last: null,
    current: null,
    lastProvider: null,
    queue: [], // "Up next": each project's ranked tasks, best project first
    queueAt: null,
    today: { date: today(), embedded: 0, links: 0, autoApplied: 0, suggested: 0, inspected: 0, reviewed: 0, issues: 0, fixes: 0, merges: 0, toolCalls: 0, deduped: 0 },
    recent: [],
  };

  const workspaces = () => db.prepare('SELECT id, slug, name FROM workspaces').all();
  const errorText = (err) => String(err?.message || err);
  const inProject = (ws, task, fn) => runWithLlmContext({ workspaceId: ws.id, workspaceSlug: ws.slug, task }, fn);

  function bump(field, n) {
    if (stats.today.date !== today()) {
      stats.today = { date: today(), embedded: 0, links: 0, autoApplied: 0, suggested: 0, inspected: 0, reviewed: 0, issues: 0, fixes: 0, merges: 0, toolCalls: 0, deduped: 0 };
    }
    stats.today[field] += n || 0;
  }

  function remember(ws, kind, title) {
    stats.recent.unshift({ at: new Date().toISOString(), kind, workspace: ws.name, workspaceSlug: ws.slug, title });
    stats.recent.length = Math.min(stats.recent.length, 12);
  }

  const publish = (workspace, tool, summary, { nodeIds = [], meta = {} } = {}) => {
    if (!liveHub || !workspace?.id) return;
    try {
      liveHub.recordEvent({
        workspaceId: workspace.id,
        workspaceSlug: workspace.slug || '',
        workspaceName: workspace.name || '',
        // No user id: memory_events.user_id references users(id), and the
        // service is not a user. actor_name carries "Local AI" instead.
        user: { id: null, display_name: 'Local AI', username: 'local-ai', role: 'service' },
        tool,
        query: 'local AI',
        nodeIds,
        summary,
        // What it is trying to do, in plain words, for the TV log.
        meta: intentFor(tool, meta) ? { ...meta, intent: intentFor(tool, meta) } : meta,
      });
    } catch (err) {
      // Live telemetry must not break curation, but it must not vanish silently either.
      console.warn(`[local-ai] could not publish ${tool} for ${workspace.slug}: ${errorText(err)}`);
    }
  };

  async function embedWorkspace(ws) {
    const result = await indexLearnings(db, config, { workspaceId: ws.id, fetchImpl, limit: indexLimit });
    if ((result.indexed || 0) > 0) {
      bump('embedded', result.indexed);
      publish(ws, 'ai_embedding', `Embedded ${result.indexed} memory note(s) in ${ws.name}`, {
        nodeIds: memNodes(ws, (result.ids || []).slice(0, 40)),
        meta: { indexed: result.indexed, model: config?.ai?.embeddings?.model },
      });
    }
    return result;
  }

  /** When each ranked task last ran on a project, and the task done last (for rotation). */
  function lastRuns(workspaceId) {
    const rows = db.prepare('SELECT task, last_run_at FROM project_ai_tasks WHERE workspace_id = ? ORDER BY last_run_at DESC').all(workspaceId);
    return { last: rows[0]?.task || '', at: Object.fromEntries(rows.map((r) => [r.task, r.last_run_at])) };
  }
  const markRun = (workspaceId, task) =>
    db
      .prepare(
        `INSERT INTO project_ai_tasks (workspace_id, task, last_run_at) VALUES (?, ?, ?)
         ON CONFLICT(workspace_id, task) DO UPDATE SET last_run_at = excluded.last_run_at`,
      )
      .run(workspaceId, task, new Date().toISOString());

  /** Shared notes, and how many are new or changed since the memory check last looked at them. */
  const noteCounts = (workspaceId) => {
    const row = db
      .prepare(
        `SELECT COUNT(*) AS total, SUM(CASE WHEN last_curated_at IS NULL OR updated_at > last_curated_at THEN 1 ELSE 0 END) AS changed
           FROM learnings WHERE workspace_id = ? AND status = 'active' AND scope != 'personal'`,
      )
      .get(workspaceId);
    return { total: Number(row.total) || 0, changed: Number(row.changed) || 0 };
  };

  async function curateWorkspace(ws) {
    markRun(ws.id, 'memory');
    stats.current = { workspace: ws.name, workspaceSlug: ws.slug, phase: 'linking', since: new Date().toISOString() };
    publish(ws, 'ai_working', `Local AI started a memory check on ${ws.name}`, {
      nodeIds: memNodes(ws),
      meta: { phase: 'start' },
    });

    const semantic = runSemanticPass(db, config, ws);
    if (semantic.links.length) {
      bump('links', semantic.links.length);
      for (const link of semantic.links.slice(0, 3)) remember(ws, 'link', `${link.from_title} ↔ ${link.to_title}`);
      publish(ws, 'ai_link', `Linked ${semantic.links.length} related memor${semantic.links.length === 1 ? 'y' : 'ies'} in ${ws.name}`, {
        nodeIds: memNodes(ws, semantic.links.flatMap((l) => [l.from, l.to]).slice(0, 40)),
        meta: {
          links: semantic.links.length,
          pairs: semantic.links.slice(0, 3).map((l) => [l.from_title, l.to_title]),
          graphChanged: true,
        },
      });
    }

    stats.current.phase = 'curating';
    const curation = await runCurationForWorkspace(db, config, ws, {
      fetchImpl,
      mergeHints: semantic.mergeHints,
      vectors: semantic.vectors,
    });
    const accepted = acceptPending(db, config, ws);
    if (accepted.length) {
      curation.autoApplied = [...(curation.autoApplied || []), ...accepted];
      curation.suggested = Math.max(0, (curation.suggested || 0) - accepted.length);
    }
    if (curation.provider) stats.lastProvider = { ...curation.provider, at: new Date().toISOString() };
    bump('inspected', curation.inspected);
    bump('suggested', curation.suggested + (semantic.suggested || 0));
    bump('autoApplied', curation.autoApplied?.length || 0);

    for (const change of curation.autoApplied || []) {
      remember(ws, change.kind, change.title);
      publish(ws, AUTO_TOOL[change.kind] || 'ai_curation', `Local AI ${change.kind === 'stale' ? 'archived' : change.kind === 'link' ? 'linked' : change.kind === 'merge' ? 'merged' : 'sharpened'} "${change.title}"`, {
        nodeIds: memNodes(ws, [change.learning_id, change.duplicate_of]),
        meta: { kind: change.kind, suggestion_id: change.id, title: change.title, files: change.files || [], repo: change.repo || '', graphChanged: true },
      });
    }
    if (curation.suggested > 0) {
      publish(ws, 'ai_curation', `Suggested ${curation.suggested} improvement(s) for ${ws.name}`, {
        nodeIds: memNodes(ws),
        meta: { suggested: curation.suggested, inspected: curation.inspected || 0 },
      });
    }
    publish(
      ws,
      'ai_improvement_done',
      `Reviewed ${curation.inspected || 0} notes · ${semantic.links.length} links · ${curation.autoApplied?.length || 0} auto · ${curation.suggested || 0} suggested`,
      {
        nodeIds: memNodes(ws, (curation.inspectedIds || []).slice(0, 40)),
        meta: { semantic: publicSemantic(semantic), suggested: curation.suggested, autoApplied: curation.autoApplied?.length || 0 },
      },
    );
    return { semantic: publicSemantic(semantic), curation };
  }

  async function indexAll() {
    if (!config?.ai?.embeddings?.enabled) return { indexed: 0, workspaces: 0, errors: [] };
    let indexed = 0;
    const errors = [];
    const rows = workspaces();
    for (const ws of rows) {
      stats.current = { workspace: ws.name, workspaceSlug: ws.slug, phase: 'embedding', since: new Date().toISOString() };
      try {
        const result = await inProject(ws, TASK.embed, () => embedWorkspace(ws));
        indexed += result.indexed || 0;
        if (result.error) errors.push(`${ws.slug}: ${result.error}`);
      } catch (err) {
        errors.push(`${ws.slug}: ${errorText(err)}`);
      }
    }
    return { indexed, workspaces: rows.length, errors };
  }

  async function curateAll() {
    if (!config?.ai?.curation?.enabled) return { suggested: 0, autoApplied: 0, links: 0, workspaces: 0, errors: [] };
    let suggested = 0;
    let autoApplied = 0;
    let links = 0;
    const errors = [];
    const rows = workspaces().filter((ws) => projectAiOptions(db, ws.id).memory);
    for (const ws of rows) {
      try {
        const result = await inProject(ws, TASK.memory, () => curateWorkspace(ws));
        suggested += result.curation.suggested || 0;
        autoApplied += result.curation.autoApplied?.length || 0;
        links += result.semantic.links || 0;
      } catch (err) {
        if (err instanceof LocalAiOffError) break; // switched off mid-pass: stop quietly, nothing is broken
        // One broken project must not stop the others.
        errors.push(`${ws.slug}: ${errorText(err)}`);
        publish(ws, 'ai_improvement_error', `Local AI could not review ${ws.name}: ${errorText(err)}`, {
          nodeIds: memNodes(ws),
          meta: { error: errorText(err) },
        });
      }
    }
    return { suggested, autoApplied, links, workspaces: rows.length, errors };
  }

  // GitHub: PR reviews and repository sweeps for projects with the app connected.
  const reviewer = config?.github?.enabled
    ? createGitHubReviewer(db, config, {
        client: githubClient || createGitHubClient(config.github, { fetchImpl }),
        mcpPool,
        fetchImpl,
        publish: (ws, tool, summary, opts) => {
          if (tool === 'ai_github_review') remember(ws, 'review', summary.replace(/^Reviewed /, ''));
          if (tool === 'ai_github_issue') remember(ws, 'issue', summary.replace(/^Opened issue on /, ''));
          if (tool === 'ai_github_fix') remember(ws, 'fix', summary.replace(/^Opened fix PR on /, ''));
          if (tool === 'ai_github_handoff') remember(ws, 'handoff', summary.replace(/^Handed off issue on /, ''));
          publish(ws, tool, summary, opts);
        },
        count: (field, n) => bump(field, n),
      })
    : null;

  async function githubAll({ phases = ['reviews', 'work'] } = {}) {
    if (!reviewer) return { reviewed: 0, workspaces: 0, errors: [] };
    const rows = db
      .prepare('SELECT DISTINCT w.id, w.slug, w.name, w.ai_brief_json FROM workspaces w JOIN github_repos r ON r.workspace_id = w.id WHERE r.enabled = 1')
      .all();
    let reviewed = 0;
    const errors = [];
    // Every project's PR reviews first, then the slow sweeps and fixes.
    for (const phase of phases) {
      for (const ws of rows) {
        stats.current = { workspace: ws.name, workspaceSlug: ws.slug, phase: phase === 'reviews' ? 'reviewing' : 'sweeping', since: new Date().toISOString() };
        try {
          for (const r of await reviewer.runWorkspace(ws, { phase })) {
            reviewed += r.reviewed;
            errors.push(...r.errors.map((e) => `${ws.slug}/${r.repo}: ${e}`));
          }
        } catch (err) {
          errors.push(`${ws.slug}: ${errorText(err)}`);
        }
      }
    }
    return { reviewed, workspaces: rows.length, errors };
  }

  // "@AI-vall" requests from the repo team: they go before every ranked task.
  const openRequests = () =>
    db
      .prepare(
        `SELECT r.*, w.slug, w.name FROM ai_requests r JOIN workspaces w ON w.id = r.workspace_id
          WHERE r.status IN ('queued', 'working') ORDER BY r.created_at`,
      )
      .all();
  const setRequest = (id, status, url = '') =>
    db.prepare('UPDATE ai_requests SET status = ?, result_url = ?, updated_at = ? WHERE id = ?').run(status, url, new Date().toISOString(), id);

  /** Runs every open request, oldest first. Stops quietly if the local AI is switched off. */
  async function runRequests() {
    const errors = [];
    const ran = [];
    if (!reviewer) return { ran, errors };
    for (const req of openRequests()) {
      const ws = { id: req.workspace_id, slug: req.slug, name: req.name };
      stats.current = { workspace: ws.name, workspaceSlug: ws.slug, phase: 'request', task: 'request', since: new Date().toISOString() };
      setRequest(req.id, 'working');
      try {
        const r = await reviewer.runRequest(ws, req);
        setRequest(req.id, r.status, r.url);
        ran.push({ workspace: ws.slug, task: 'request', repo: req.repo, number: req.number, status: r.status });
      } catch (err) {
        if (err instanceof LocalAiOffError || err?.name === 'LocalAiOffError') {
          setRequest(req.id, 'queued');
          break;
        }
        setRequest(req.id, 'failed');
        errors.push(`${ws.slug}/${req.repo}#${req.number}: ${errorText(err)}`);
      }
    }
    return { ran, errors };
  }

  /**
   * "@AI-vall …" from the repo team on an issue or PR (webhook). Stores the request,
   * answers with 👀 at once and starts on it if the worker is idle.
   */
  async function summon({ repo, number, pull = false, request = '', by = '', commentId = '' }) {
    if (!reviewer || !repo || !Number(number)) return 0;
    const rows = db.prepare('SELECT workspace_id, installation_id FROM github_repos WHERE full_name = ? AND enabled = 1').all(repo);
    if (!rows.length) return 0;
    const now = new Date().toISOString();
    for (const row of rows) {
      const open = db
        .prepare("SELECT id FROM ai_requests WHERE workspace_id = ? AND repo = ? AND number = ? AND status IN ('queued', 'working')")
        .get(row.workspace_id, repo, Number(number));
      if (open) {
        db.prepare('UPDATE ai_requests SET request = ?, requested_by = ?, comment_id = ?, updated_at = ? WHERE id = ?').run(request, by, String(commentId || ''), now, open.id);
      } else {
        db.prepare(
          `INSERT INTO ai_requests (id, workspace_id, repo, number, kind, request, requested_by, comment_id, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?)`,
        ).run(randomUUID(), row.workspace_id, repo, Number(number), pull ? 'pull' : 'issue', request, by, String(commentId || ''), now, now);
      }
      const ws = db.prepare('SELECT id, slug, name FROM workspaces WHERE id = ?').get(row.workspace_id);
      if (ws) {
        publish(ws, 'ai_request', `@${by || 'someone'} asked AI-vall on ${repo}#${number}`, {
          nodeIds: memNodes(ws),
          meta: { repo, number: Number(number), by, pull: Boolean(pull) },
        });
      }
    }
    const gh = reviewer.client;
    await gh?.addReaction?.(rows[0].installation_id, repo, { number: Number(number), commentId }).catch(() => {});
    if (!running && !stopped && !allTargetsOff(config)) {
      setImmediate(() => runOnce({ embeddings: false, curation: false, github: false, requestsOnly: true }).catch(() => {}));
    }
    stats.queue = withRequests(stats.queue);
    return rows.length;
  }

  /** The up-next list with open requests on top and the ranked rows numbered after them. */
  function withRequests(rows) {
    const asked = requestRows();
    let rank = 0;
    for (const row of asked) row.rank = ++rank;
    return asked.concat(rows.filter((q) => q.task !== 'request').map((q) => ({ ...q, rank: q.rank ? ++rank : null })));
  }

  /** Up-next rows for open requests: always first, marked with a star on screen. */
  const requestRows = () =>
    openRequests().map((r) => ({
      rank: 0,
      star: true,
      workspace: r.name,
      slug: r.slug,
      task: 'request',
      repo: r.repo,
      intent: r.kind === 'pull' ? TASK.change : TASK.fix,
      why: `asked by @${r.requested_by || 'the team'} on #${r.number}`,
      score: 1000,
      next: [],
    }));

  /**
   * Ranks every project's tasks (src/ai-priority.js). `memory` / `github` say which
   * kinds are due this pass. Returns projects best first, each with its ranked tasks.
   */
  async function rankAll({ memory = true, github = true } = {}) {
    const plan = schedules();
    const memoryOn = memory && plan.memory.enabled && config?.ai?.curation?.enabled;
    const githubOn = github && plan.github.enabled && Boolean(reviewer);
    const projects = [];
    for (const ws of workspaces()) {
      const runs = lastRuns(ws.id);
      const signals = {
        lastTask: runs.last,
        memory: memoryOn && projectAiOptions(db, ws.id).memory
          ? { enabled: true, ...noteCounts(ws.id), lastRunAt: runs.at.memory || null, intervalMs: plan.memory.intervalMs }
          : null,
        repos: githubOn ? await reviewer.signals(ws).catch(() => []) : [],
      };
      projects.push({ ws, signals });
    }
    return rankProjects(projects);
  }

  /** What the TV and the Local AI page show as "Up next": one row per project, best first. */
  function setQueue(ranked) {
    let rank = 0;
    stats.queue = withRequests(ranked
      .filter((p) => p.ranked.length)
      .map((p) => {
        const [top, ...rest] = p.ranked;
        const row = (c) => ({ task: c.task, repo: c.repo, intent: c.intent, why: c.why, score: c.score });
        return { rank: top.score ? (rank += 1) : null, workspace: p.ws.name, slug: p.ws.slug, ...row(top), next: rest.map(row) };
      }));
    stats.queueAt = new Date().toISOString();
  }

  /** The scheduled pass: each project gets its single best task, best project first. */
  async function rankedPass(due) {
    // People asked for these: before anything ranked.
    const asked = due.github ? await runRequests() : { ran: [], errors: [] };
    const errors = [...asked.errors];
    const ran = [...asked.ran];
    const ranked = await rankAll(due);
    setQueue(ranked);
    for (const { ws, ranked: tasks } of ranked) {
      const top = tasks[0];
      if (!top?.score) continue;
      publish(ws, 'ai_plan', `${top.intent}${top.repo ? ` in ${top.repo}` : ''} — ${top.why}`, {
        nodeIds: memNodes(ws),
        meta: { task: top.task, repo: top.repo || undefined, why: top.why, score: top.score, chosen: top.intent },
      });
    }
    for (const { ws, ranked: tasks } of ranked) {
      const top = tasks[0];
      if (!top?.score) continue;
      stats.current = { workspace: ws.name, workspaceSlug: ws.slug, phase: top.task === 'memory' ? 'curating' : 'sweeping', task: top.task, since: new Date().toISOString() };
      try {
        if (top.task === 'memory') {
          await inProject(ws, TASK.memory, () => curateWorkspace(ws));
        } else {
          markRun(ws.id, top.task);
          const r = await reviewer.runTask(ws, top.task, top.repo);
          errors.push(...r.errors.map((e) => `${ws.slug}/${top.repo}: ${e}`));
        }
        ran.push({ workspace: ws.slug, task: top.task, repo: top.repo });
      } catch (err) {
        if (err instanceof LocalAiOffError) break;
        errors.push(`${ws.slug}: ${errorText(err)}`);
        if (top.task === 'memory') {
          publish(ws, 'ai_improvement_error', `Local AI could not review ${ws.name}: ${errorText(err)}`, { nodeIds: memNodes(ws), meta: { error: errorText(err) } });
        }
      }
    }
    // The AI's own PRs merge once their checks pass, whatever task the project got.
    if (due.github && reviewer) {
      for (const { ws, signals } of ranked) {
        for (const r of signals.repos) {
          const merged = await reviewer.runTask(ws, 'merge', r.repo).catch((err) => ({ errors: [errorText(err)] }));
          errors.push(...(merged.errors || []).map((e) => `${ws.slug}/${r.repo}: ${e}`));
        }
      }
    }
    // Show what comes next, now that this pass has changed the picture.
    const next = await rankAll(due).catch(() => ranked);
    setQueue(next);
    // Issues still waiting: the next pass comes right away instead of after the interval.
    return { ran, errors, issuesLeft: issuesWaiting(next) };
  }

  async function runOnce(options = {}) {
    if (running) return { skipped: true, reason: 'running' };
    running = true;
    stats.lastRunAt = new Date().toISOString();
    try {
      // Embeddings run on their own server; each chat function needs an enabled endpoint for its purpose.
      const memoryOff = allTargetsOff(config) || (hasAnyTarget(config) && !hasTargetFor(config, 'memory'));
      const githubOff = allTargetsOff(config) || (hasAnyTarget(config) && !hasTargetFor(config, 'github'));
      const off = { skipped: true, reason: 'switched off', errors: [] };
      const embeddings = options.embeddings === false ? { skipped: true, errors: [] } : await indexAll();
      let curation;
      let github;
      let ranked = null;
      if (options.requestsOnly) {
        ranked = githubOff ? off : await runRequests();
        curation = { skipped: true, errors: [] };
        github = { skipped: true, errors: [] };
        stats.queue = withRequests(stats.queue);
      } else if (options.ranked) {
        // Scheduled: people's PRs first, then each project's best-ranked task.
        const due = { memory: options.curation !== false && !memoryOff, github: options.github !== false && !githubOff };
        github = !due.github ? { skipped: true, errors: [] } : await githubAll({ phases: ['reviews'] });
        ranked = !due.memory && !due.github ? off : await rankedPass(due);
        curation = { skipped: !due.memory, errors: [] };
      } else {
        curation = options.curation === false ? { skipped: true, errors: [] } : memoryOff ? off : await curateAll();
        github = options.github === false ? { skipped: true, errors: [] } : githubOff ? off : await githubAll({ phases: options.githubPhases });
      }
      const errors = [...(embeddings.errors || []), ...(curation.errors || []), ...(github.errors || []), ...(ranked?.errors || [])];
      const result = { embeddings, curation, github, ranked, errors };
      stats.runs += 1;
      stats.lastRunAt = new Date().toISOString();
      stats.last = result;
      if (errors.length) {
        stats.failures += 1;
        stats.consecutiveFailures += 1;
        stats.lastError = errors.join('; ');
        console.warn(`[local-ai] pass finished with ${errors.length} error(s): ${stats.lastError}`);
      } else {
        stats.consecutiveFailures = 0;
        stats.lastError = null;
        stats.lastSuccessAt = stats.lastRunAt;
      }
      return result;
    } catch (err) {
      stats.runs += 1;
      stats.failures += 1;
      stats.consecutiveFailures += 1;
      stats.lastRunAt = new Date().toISOString();
      stats.lastError = errorText(err);
      return { embeddings: { indexed: 0, errors: [] }, curation: { suggested: 0, errors: [] }, errors: [stats.lastError] };
    } finally {
      stats.current = null;
      running = false;
      // A pull request that arrived during this pass must not wait for the next scheduled one.
      if (reviewer?.pending() && !options.githubPhases) reviewQueued();
      // An "@AI-vall" request that came in while this pass ran is done now, not at the next pass.
      else if (!options.requestsOnly && !stopped && !allTargetsOff(config) && openRequests().some((r) => r.status === 'queued')) {
        setImmediate(() => runOnce({ embeddings: false, curation: false, github: false, requestsOnly: true }).catch(() => {}));
      }
    }
  }

  function backoffMs() {
    if (!stats.consecutiveFailures) return 0;
    return Math.min(schedules().memory.intervalMs, retryMs * 2 ** Math.min(stats.consecutiveFailures - 1, 4));
  }

  /** Sets the next time for the parts that just ran. Counted from the end, so a slow pass never runs back to back. */
  function planNext({ embeddings, curation, github }) {
    const now = Date.now();
    const backoff = backoffMs();
    const plan = schedules();
    if (embeddings) nextEmbeddingsAt = now + embeddingIntervalMs + backoff;
    if (curation) lastCurationAt = now;
    if (github) lastGithubAt = now;
    if (curation) nextCurationAt = plan.memory.enabled ? now + plan.memory.intervalMs + backoff : Infinity;
    if (github) nextGithubAt = plan.github.enabled ? now + plan.github.intervalMs + backoff : Infinity;
    if (backoff && config?.ai?.embeddings?.enabled) nextEmbeddingsAt = Math.min(nextEmbeddingsAt, now + backoff);
  }

  function scheduleNext() {
    if (stopped) return;
    if (timer) clearTimeout(timer);
    timer = null;
    const now = Date.now();
    const next = Math.min(nextEmbeddingsAt, nextCurationAt, nextGithubAt);
    stats.nextRunAt = Number.isFinite(next) ? new Date(Math.max(now, next)).toISOString() : null;
    if (!Number.isFinite(next)) return;
    timer = setTimeout(async () => {
      timer = null;
      if (stopped) return;
      const tick = Date.now();
      const plan = schedules();
      const due = {
        embeddings: Boolean(config?.ai?.embeddings?.enabled) && tick >= nextEmbeddingsAt,
        curation: plan.memory.enabled && tick >= nextCurationAt,
        github: plan.github.enabled && tick >= nextGithubAt,
      };
      if (due.embeddings || due.curation || due.github) {
        const result = await runOnce({ ...due, ranked: true });
        if (result.skipped) {
          // Another pass is busy: try again soon.
          const soon = Date.now() + 30_000;
          if (due.embeddings) nextEmbeddingsAt = soon;
          if (due.curation) nextCurationAt = soon;
          if (due.github) nextGithubAt = soon;
        } else {
          planNext(due);
          // Keep solving while issues are left, unless the pass failed (then the backoff holds).
          if (due.github && result.ranked?.issuesLeft && !stats.consecutiveFailures) nextGithubAt = Math.min(nextGithubAt, Date.now() + CONTINUE_MS);
        }
      }
      scheduleNext();
    }, Math.max(1000, next - now));
    timer.unref?.();
  }

  /** A schedule changed: keep counting from the last run, so a shorter time can start a check at once. */
  function reschedule() {
    const plan = schedules();
    nextCurationAt = plan.memory.enabled ? lastCurationAt + plan.memory.intervalMs : Infinity;
    nextGithubAt = plan.github.enabled ? lastGithubAt + plan.github.intervalMs : Infinity;
    scheduleNext();
  }

  /** Starts the next GitHub pass now (or right after the one that is running). False when GitHub work is switched off. */
  function githubSoon() {
    if (stopped || !schedules().github.enabled || allTargetsOff(config)) return false;
    nextGithubAt = Date.now();
    scheduleNext();
    return true;
  }

  /** "Run now" for one project: embed, link and curate, with live TV events. */
  async function runWorkspace(workspace) {
    const embeddings = config?.ai?.embeddings?.enabled
      ? await inProject(workspace, TASK.embed, () => embedWorkspace(workspace))
      : { enabled: false, indexed: 0 };
    if (!config?.ai?.curation?.enabled) {
      return { embeddings, semantic: { links: 0 }, curation: { enabled: false, suggested: 0 } };
    }
    try {
      const { semantic, curation } = await inProject(workspace, TASK.memory, () => curateWorkspace(workspace));
      return { embeddings, semantic, curation };
    } finally {
      if (!running) stats.current = null;
    }
  }

  function start() {
    if (!stopped) return;
    stopped = false;
    const plan = schedules();
    const first = { embeddings: Boolean(config?.ai?.embeddings?.enabled), curation: plan.memory.enabled, github: plan.github.enabled };
    // First pass happens on boot, so new memories are indexed and reviewed at once.
    setImmediate(async () => {
      if (stopped) return;
      await runOnce({ ...first, ranked: true });
      planNext(first);
      scheduleNext();
    });
  }

  function stop() {
    stopped = true;
    if (timer) clearTimeout(timer);
    timer = null;
  }

  function status() {
    const iso = (value) => (Number.isFinite(value) ? new Date(value).toISOString() : null);
    const ran = (value) => (value ? iso(value) : null);
    const plan = schedules();
    if (stats.today.date !== today()) bump('embedded', 0);
    return {
      running: running || Boolean(stats.current),
      chatPaused: allTargetsOff(config),
      embeddingIntervalMs,
      curationIntervalMs: plan.memory.intervalMs,
      retryMs,
      nextEmbeddingsAt: iso(nextEmbeddingsAt),
      nextCurationAt: iso(nextCurationAt),
      schedules: {
        memory: { ...plan.memory, lastRunAt: ran(lastCurationAt), nextRunAt: iso(nextCurationAt) },
        github: { ...plan.github, lastRunAt: ran(lastGithubAt), nextRunAt: iso(nextGithubAt) },
      },
      ...stats,
      today: { ...stats.today },
      recent: [...stats.recent],
      queue: stats.queue.map((row) => ({ ...row, next: [...row.next] })),
    };
  }

  /** Reviews the pull requests GitHub told us about. File sweeps keep to the schedule. */
  function reviewQueued() {
    if (running || stopped || allTargetsOff(config) || !schedules().github.enabled) return;
    setImmediate(() => runOnce({ embeddings: false, curation: false, githubPhases: ['reviews'] }).catch(() => {}));
  }

  /** A webhook arrived: queue the PR and review it now if the worker is idle. */
  function enqueuePull(repo, number) {
    if (!reviewer || !schedules().github.enabled) return 0;
    const n = reviewer.enqueue(repo, number);
    if (n) reviewQueued();
    return n;
  }

  return { start, stop, runOnce, runWorkspace, indexAll, curateAll, githubAll, enqueuePull, summon, reschedule, githubSoon, reviewer, status };
}

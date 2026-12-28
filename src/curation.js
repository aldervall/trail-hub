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
import { llmContext, onLlmEvent, runWithLlmContext } from './llm-trace.js';
import { TASK, intentFor } from './ai-intent.js';
import { heldKey, issuesWaiting, rankProjects } from './ai-priority.js';
import { REASON, explainError, workerProblem, workerState } from './ai-status.js';
import { parseJson } from './db.js';
import { LocalAiOffError, allTargetsOff, callLocalChat, localTargets, parseJsonObject } from './local-llm.js';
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
const RECENT_KEPT = 60; // for the whole hub; each viewer sees the newest of their own projects
const STALL_MARGIN_MS = 2 * 60_000;
const today = () => new Date().toISOString().slice(0, 10);
const emptyDay = () => ({ date: today(), embedded: 0, links: 0, autoApplied: 0, suggested: 0, inspected: 0, reviewed: 0, issues: 0, fixes: 0, merges: 0, files: 0, toolCalls: 0, deduped: 0 });
const memNodes = (ws, ids = []) => [`ws:${ws.id}`, ...ids.filter(Boolean).map((id) => `mem:${id}`)];
const errorText = (err) => String(err?.message || err);
const isOff = (err) => err instanceof LocalAiOffError || err?.name === 'LocalAiOffError';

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
  let githubAsked = false; // someone asked for a GitHub pass while one was running
  let pullsQueued = 0; // how many PRs webhooks have announced, to see if one came in during a pass
  const missed = new Set(); // lanes whose turn passed while their AI was switched off

  const embeddingIntervalMs = Math.max(60_000, Number(config?.ai?.embeddings?.intervalMs) || 300_000);
  const schedules = () => aiSchedules(db, config);
  const CONTINUE_MS = Math.max(1000, Number(config?.ai?.curation?.continueMs) || 60_000);
  const retryMs = Math.max(60_000, Number(config?.ai?.curation?.retryMs) || 300_000);
  const indexLimit = Math.max(1, Number(config?.ai?.embeddings?.indexLimit) || 500);
  // The longest one model call may take (src/local-llm.js), and some room.
  const chat = config?.ai?.localChat || {};
  const stallMs = (Number(chat.maxTimeoutMs) || Math.max((Number(chat.timeoutMs) || 120_000) * 6, 15 * 60_000)) + STALL_MARGIN_MS;

  const saved = (id) => parseJson(db.prepare('SELECT value_json FROM ai_worker_state WHERE id = ?').get(id)?.value_json, null);
  function save(id, value) {
    try {
      db.prepare(
        `INSERT INTO ai_worker_state (id, value_json, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
      ).run(id, JSON.stringify(value), new Date().toISOString());
    } catch (err) {
      console.warn(`[local-ai] could not save ${id}: ${errorText(err)}`); // the numbers are not worth failing the work for
    }
  }
  const savedDay = saved('today');
  const savedRecent = saved('recent');

  const stats = {
    runs: 0,
    failures: 0,
    lastRunAt: null,
    lastSuccessAt: null,
    lastError: null,
    nextRunAt: null,
    last: null,
    lastProvider: null,
    queue: [], // "Up next": each project's ranked tasks, best project first
    queueAt: null,
    today: savedDay?.date === today() ? { ...emptyDay(), ...savedDay } : emptyDay(),
    recent: Array.isArray(savedRecent) ? savedRecent : [],
  };

  const workspaces = () => db.prepare('SELECT id, slug, name FROM workspaces').all();
  const inProject = (ws, task, fn) => runWithLlmContext({ workspaceId: ws.id, workspaceSlug: ws.slug, task }, fn);

  function bump(field, n) {
    if (stats.today.date !== today()) stats.today = emptyDay();
    if (!n) return;
    stats.today[field] += n;
    save('today', stats.today);
  }

  function remember(ws, kind, title) {
    stats.recent.unshift({ at: new Date().toISOString(), kind, workspaceId: ws.id, workspace: ws.name, workspaceSlug: ws.slug, title });
    stats.recent.length = Math.min(stats.recent.length, RECENT_KEPT);
    save('recent', stats.recent);
  }

  // ---- What is being worked on right now ----

  // One entry per pass or "Run now". Each changes and closes only its own, so they never wipe each other.
  const works = new Set();
  let stopListening = null;

  /** The work this code runs for did something: a model call, an event, or the next PR or issue (`detail`). */
  function progress(detail = null) {
    const { work } = llmContext();
    if (!work) return;
    work.progressAt = Date.now();
    if (detail && work.now) work.now = { ...work.now, ...detail };
  }

  function onModelCall(ev) {
    progress();
    const { work } = llmContext();
    // Not the memory check's calls: they may go to another server than the GitHub work.
    if (work && ev.type === 'llm_end' && ev.kind === 'chat' && ev.ok && work.now?.task !== 'memory') work.answered = true;
  }

  /** Has the AI server answered another GitHub call in this pass? Then one that timed out says something about its own task. */
  const serverAnswered = () => Boolean(llmContext().work?.answered);

  function openWork() {
    const work = {
      now: null,
      answered: false,
      progressAt: Date.now(),
      show(ws, fields) {
        work.progressAt = Date.now();
        work.now = { workspace: ws.name, workspaceSlug: ws.slug, workspaceId: ws.id, phase: '', task: '', intent: '', repo: '', number: null, ...fields, since: new Date().toISOString() };
      },
      close() {
        works.delete(work);
        if (works.size) return;
        stopListening?.();
        stopListening = null;
      },
    };
    works.add(work);
    stopListening ||= onLlmEvent(onModelCall);
    return work;
  }

  const publish = (workspace, tool, summary, { nodeIds = [], meta = {} } = {}) => {
    progress();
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
        onProgress: (ws, detail) => progress(detail),
        serverAnswered,
      })
    : null;

  // ---- Failures: per lane (embeddings, memory, github) and per project ----

  const lanes = Object.fromEntries(
    ['embeddings', 'memory', 'github'].map((id) => [id, { failures: 0, reason: null, since: null, down: false, lastRunAt: null, lastSuccessAt: null }]),
  );
  // Tasks that failed in one project while the server was fine: workspace id -> task key -> { lane, failures, reason, until }.
  // Only that task steps aside, for longer each time; the project's other tasks and the other projects go on.
  const held = new Map();

  /** True when no enabled model may do this lane's work. Embeddings run on their own server. */
  function laneOff(lane) {
    if (lane === 'embeddings') return false;
    // Not hasTargetFor: it also moves the turn between the servers, and this is asked a lot.
    const targets = localTargets(config);
    const claude = targets.find((t) => t.id === 'claude-code');
    if (claude && claude.functions?.[lane] !== false) return !claude.enabled;
    return targets.length > 0 && !targets.some((t) => t.id !== 'claude-code' && t.enabled);
  }

  const hasHeld = (lane) => [...held.values()].some((tasks) => [...tasks.values()].some((h) => h.lane === lane));
  const isHeld = (ws, task, repo = '') => held.get(ws.id)?.get(heldKey(task, repo))?.until > Date.now();
  function release(ws, task, repo = '') {
    const tasks = held.get(ws.id);
    if (tasks?.delete(heldKey(task, repo)) && !tasks.size) held.delete(ws.id);
  }
  function hold(lane, ws, task, repo, reason) {
    if (!held.has(ws.id)) held.set(ws.id, new Map());
    const tasks = held.get(ws.id);
    const failures = (tasks.get(heldKey(task, repo))?.failures || 0) + 1;
    tasks.set(heldKey(task, repo), { lane, failures, reason, until: Date.now() + retryMs * 2 ** Math.min(failures - 1, 6) });
  }

  /** One pass or "Run now": what it is doing, and per lane what worked and what failed. */
  function newPass(extra = {}) {
    const tallies = {};
    return {
      work: openWork(),
      tallies,
      tried: new Set(),
      tally: (lane) => (tallies[lane] ||= { lane, ok: 0, upkeepOk: 0, idle: false, off: laneOff(lane), failed: [], from: 0, errors: [], settled: false }),
      ...extra,
    };
  }

  /**
   * One task on one project is over. `worked`: it did something, or is known to have used the AI.
   * `upkeep`: needs no AI (merging), so it says nothing about the AI. `undo` forgets that the task
   * ran, for when it was not the project's fault.
   */
  function finish(tally, ws, task, repo, errors, { worked = true, upkeep = false, holds = true, undo = null } = {}) {
    // Switched off while it worked: whatever broke, nothing is wrong with the project or the server.
    if (errors.length && laneOff(tally.lane)) {
      tally.off = true;
      undo?.();
      return;
    }
    tally.errors.push(...errors.map((e) => `${ws.slug}${repo ? `/${repo}` : ''}: ${e}`));
    if (!errors.length || worked) {
      if (upkeep) tally.upkeepOk += 1;
      else if (worked) {
        tally.ok += 1;
        noAnswerAt.delete(turnKey(ws, task));
      }
      release(ws, task, repo);
      return;
    }
    tally.failed.push({ ws, task, repo, upkeep, holds, undo, ...explainError(errors[0], tally.lane) });
  }
  /** The same for an error that was thrown. */
  function finishThrown(tally, ws, task, repo, err, options) {
    if (isOff(err)) {
      tally.off = true;
      options?.undo?.();
    } else finish(tally, ws, task, repo, [errorText(err)], { ...options, worked: false });
  }

  /** Two projects in a row got no answer and none did: the rest would only wait for the same. */
  const serverGone = (tally) => !tally.ok && tally.failed.slice(tally.from).filter((f) => !f.upkeep && f.down).length >= 2;

  // When a project's task last got no answer. Those go last, so two slow ones cannot keep the rest from ever being tried.
  const noAnswerAt = new Map();
  const turnKey = (ws, task) => `${ws.id}|${task}`;
  const slowLast = (rows, task) => rows.sort((a, b) => (noAnswerAt.get(turnKey(a.ws, task(a))) || 0) - (noAnswerAt.get(turnKey(b.ws, task(b))) || 0));

  /** Turns a pass's outcome into the lane's state, and the failures into waits. Once per pass and lane. */
  function settle(tally) {
    if (!tally || tally.settled) return;
    tally.settled = true;
    const lane = lanes[tally.lane];
    const main = tally.failed.filter((f) => !f.upkeep);
    const broken = !tally.ok && Boolean(main.length || (tally.failed.length && !tally.upkeepOk));
    if (tally.off && !tally.ok && !broken) return; // switched off: neither a success nor a failure
    const now = new Date().toISOString();
    // Not every "no answer" can be told from its text, but the same one from several projects is the server.
    const unanswered = tally.failed.filter((f) => f.down || f.reason === REASON.server);
    const down = broken && (unanswered.some((f) => f.down) || new Set(unanswered.map((f) => f.ws.id)).size > 1);
    for (const f of tally.failed) {
      if (f.down && f.ws.id) noAnswerAt.set(turnKey(f.ws, f.task), Date.now());
      if (down && unanswered.includes(f)) f.undo?.();
      else if (f.holds) hold(tally.lane, f.ws, f.task, f.repo, f.reason);
    }
    lane.lastRunAt = now;
    if (broken) {
      lane.failures += 1;
      lane.down = down;
      lane.reason = (main[0] || tally.failed[0]).reason;
      lane.since ||= now;
    } else if (tally.ok || !lane.failures || (tally.idle && !hasHeld(tally.lane))) {
      // A pass that tried nothing only clears old trouble when nothing is left that could fail.
      Object.assign(lane, { failures: 0, reason: null, since: null, down: false, lastSuccessAt: now });
    }
  }

  function backoffMs(id) {
    const lane = lanes[id];
    if (!lane.down) return 0; // a failing project waits on its own (see hold), not the whole lane
    const plan = schedules();
    return Math.min((id === 'github' ? plan.github : plan.memory).intervalMs, retryMs * 2 ** Math.min(lane.failures - 1, 4));
  }

  /** Runs `fn` as a pass of its own, for work that no scheduled pass started. */
  async function alone(fn) {
    const pass = newPass();
    try {
      return await runWithLlmContext({ work: pass.work }, () => fn(pass));
    } finally {
      Object.values(pass.tallies).forEach(settle);
      pass.work.close();
    }
  }

  // ---- Embeddings and memory checks ----

  async function embedWorkspace(ws, pass) {
    const tally = pass.tally('embeddings');
    pass.work.show(ws, { phase: 'embedding', task: 'embed', intent: TASK.embed });
    const result = await indexLearnings(db, config, { workspaceId: ws.id, fetchImpl, limit: indexLimit });
    if (result.error && result.unreachable && !result.indexed) {
      finish(tally, ws, 'embed', '', [result.error], { worked: false, holds: false });
      tally.failed.at(-1).down = true;
    } else {
      // The server works. A note it rejects is that project's trouble only, and never keeps its other notes waiting.
      if (result.indexed || result.failed) tally.ok += 1;
      if (result.error) {
        tally.errors.push(`${ws.slug}: ${result.error}`);
        hold('embeddings', ws, 'embed', '', explainError(result.error, 'embeddings').reason);
      } else release(ws, 'embed');
    }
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
  /** Records that a task runs now. Returns a function that forgets it again. */
  function markRun(workspaceId, task) {
    const set = (at) =>
      db
        .prepare(
          `INSERT INTO project_ai_tasks (workspace_id, task, last_run_at) VALUES (?, ?, ?)
           ON CONFLICT(workspace_id, task) DO UPDATE SET last_run_at = excluded.last_run_at`,
        )
        .run(workspaceId, task, at);
    const before = lastRuns(workspaceId).at[task];
    set(new Date().toISOString());
    return () => (before ? set(before) : db.prepare('DELETE FROM project_ai_tasks WHERE workspace_id = ? AND task = ?').run(workspaceId, task));
  }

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

  const curating = new Map(); // workspace id -> the memory check running on it

  /** One memory check. A "Run now" and a pass on the same project share it, so notes are not sent twice. */
  async function curateWorkspace(ws, pass) {
    const tally = pass.tally('memory');
    const undo = curating.has(ws.id) ? null : markRun(ws.id, 'memory');
    pass.work.show(ws, { phase: 'linking', task: 'memory', intent: TASK.memory });
    if (!curating.has(ws.id)) curating.set(ws.id, inProject(ws, TASK.memory, () => checkMemories(ws, pass.work)).finally(() => curating.delete(ws.id)));
    try {
      const result = await curating.get(ws.id);
      finish(tally, ws, 'memory', '', [], { worked: result.curation.inspected > 0 }); // no notes: the AI was not asked
      return result;
    } catch (err) {
      finishThrown(tally, ws, 'memory', '', err, { undo });
      if (!tally.off) {
        publish(ws, 'ai_improvement_error', `Local AI could not review ${ws.name}: ${explainError(errorText(err), 'memory').reason}`, {
          nodeIds: memNodes(ws),
          meta: { error: errorText(err) },
        });
      }
      throw err;
    }
  }

  async function checkMemories(ws, work) {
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

    work.show(ws, { phase: 'curating', task: 'memory', intent: TASK.memory });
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

  async function indexAll(pass) {
    if (!config?.ai?.embeddings?.enabled) return { indexed: 0, workspaces: 0, errors: [] };
    const tally = pass.tally('embeddings');
    let indexed = 0;
    const rows = workspaces();
    for (const ws of rows) {
      if (serverGone(tally)) break;
      try {
        indexed += (await inProject(ws, TASK.embed, () => embedWorkspace(ws, pass))).indexed || 0;
      } catch (err) {
        finishThrown(tally, ws, 'embed', '', err);
      }
    }
    tally.idle = !tally.ok && !tally.failed.length;
    settle(tally);
    return { indexed, workspaces: rows.length, errors: tally.errors };
  }

  async function curateAll(pass) {
    if (!config?.ai?.curation?.enabled) return { suggested: 0, autoApplied: 0, links: 0, workspaces: 0, errors: [] };
    const tally = pass.tally('memory');
    let suggested = 0;
    let autoApplied = 0;
    let links = 0;
    const rows = workspaces().filter((ws) => projectAiOptions(db, ws.id).memory);
    for (const ws of rows) {
      if (tally.off) break; // switched off mid-pass: stop quietly, nothing is broken
      // One broken project must not stop the others: its error is in the tally.
      const result = await curateWorkspace(ws, pass).catch(() => null);
      suggested += result?.curation.suggested || 0;
      autoApplied += result?.curation.autoApplied?.length || 0;
      links += result?.semantic.links || 0;
    }
    return { suggested, autoApplied, links, workspaces: rows.length, errors: tally.errors };
  }

  // ---- GitHub ----

  async function githubAll(pass, { phases = ['reviews', 'work'], skipHeld = false } = {}) {
    if (!reviewer) return { reviewed: 0, workspaces: 0, errors: [] };
    const tally = pass.tally('github');
    const rows = db
      .prepare('SELECT DISTINCT w.id, w.slug, w.name, w.ai_brief_json FROM workspaces w JOIN github_repos r ON r.workspace_id = w.id WHERE r.enabled = 1')
      .all();
    let reviewed = 0;
    // Every project's PR reviews first, then the slow sweeps and fixes.
    for (const phase of phases) {
      const reviews = phase === 'reviews';
      tally.from = tally.failed.length;
      for (const { ws } of slowLast(rows.map((ws) => ({ ws })), () => (reviews ? 'review' : 'work'))) {
        if (tally.off || serverGone(tally)) break;
        if (reviews && skipHeld && isHeld(ws, 'review')) continue;
        pass.work.show(ws, reviews ? { phase: 'reviewing', task: 'review', intent: TASK.review } : { phase: 'sweeping', task: 'sweep', intent: TASK.sweep });
        try {
          const results = await reviewer.runWorkspace(ws, { phase });
          reviewed += results.reduce((n, r) => n + r.reviewed, 0);
          const errors = results.flatMap((r) => r.errors.map((e) => `${r.repo}: ${e}`));
          finish(tally, ws, reviews ? 'review' : 'work', '', errors, { worked: results.some(progressed), holds: reviews });
        } catch (err) {
          finishThrown(tally, ws, reviews ? 'review' : 'work', '', err, { holds: reviews });
        }
      }
    }
    return { reviewed, workspaces: rows.length, errors: tally.errors };
  }

  /** Did a GitHub task get something done, whatever else went wrong in it? */
  const progressed = (r) =>
    Boolean(r.reviewed || r.prs || r.handoffs || r.merged || r.swept > r.errors.length || r.rechecked?.checked);

  // "@AI-vall" requests from the repo team: they go before every ranked task.
  const openRequests = () =>
    db
      .prepare(
        `SELECT r.*, w.slug, w.name FROM ai_requests r JOIN workspaces w ON w.id = r.workspace_id
          WHERE r.status IN ('queued', 'working') ORDER BY r.created_at, r.rowid`,
      )
      .all();
  const setRequest = (id, status, url = '') =>
    db.prepare('UPDATE ai_requests SET status = ?, result_url = ?, updated_at = ? WHERE id = ?').run(status, url, new Date().toISOString(), id);

  /** Runs every open request, oldest first, also those that come in meanwhile. Stops quietly if the local AI is switched off. */
  async function runRequests(pass) {
    const ran = [];
    if (!reviewer) return { ran, errors: [] };
    const tally = pass.tally('github');
    const errors = [];
    while (!tally.off) {
      const req = openRequests().find((r) => !pass.tried.has(r.id)); // each one once a pass
      if (!req) break;
      pass.tried.add(req.id);
      const ws = { id: req.workspace_id, slug: req.slug, name: req.name };
      pass.work.show(ws, { phase: 'request', task: 'request', intent: TASK.request, repo: req.repo, number: Number(req.number) });
      setRequest(req.id, 'working');
      try {
        const r = await reviewer.runRequest(ws, req);
        setRequest(req.id, r.status, r.url);
        if (r.status === 'queued') tally.off = true; // the AI was switched off while it worked
        else ran.push({ workspace: ws.slug, task: 'request', repo: req.repo, number: req.number, status: r.status });
      } catch (err) {
        const before = tally.errors.length;
        finishThrown(tally, ws, 'request', req.repo, err, { holds: false });
        setRequest(req.id, tally.off ? 'queued' : 'failed');
        errors.push(...tally.errors.slice(before));
      }
    }
    return { ran, errors };
  }

  /** Does the open requests now, unless a pass is busy: that one looks for new requests when it ends. */
  function requestsSoon() {
    if (running || stopped || laneOff('github')) return;
    setImmediate(() => runOnce({ embeddings: false, curation: false, github: false, requestsOnly: true }).catch(() => {}));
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
      // Only one that has not started: a follow-up on work already going on is a request of its own.
      const waiting = db
        .prepare("SELECT id FROM ai_requests WHERE workspace_id = ? AND repo = ? AND number = ? AND status = 'queued'")
        .get(row.workspace_id, repo, Number(number));
      if (waiting) {
        db.prepare('UPDATE ai_requests SET request = ?, requested_by = ?, comment_id = ?, updated_at = ? WHERE id = ?').run(request, by, String(commentId || ''), now, waiting.id);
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
    requestsSoon();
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
      workspaceId: r.workspace_id,
      workspace: r.name,
      slug: r.slug,
      task: 'request',
      repo: r.repo,
      intent: r.kind === 'pull' ? TASK.change : TASK.fix,
      why: `asked by @${r.requested_by || 'the team'} on #${r.number}`,
      score: 1000,
      next: [],
    }));

  // ---- Ranking ----

  const repoSignals = new Map(); // workspace id -> what GitHub said last, so a memory pass can still show GitHub's rows

  async function signalsFor(ws, fresh) {
    if (fresh) {
      const now = await reviewer.signals(ws).catch(() => null);
      if (now) repoSignals.set(ws.id, now);
    }
    const on = new Set(db.prepare('SELECT full_name FROM github_repos WHERE workspace_id = ? AND enabled = 1').all(ws.id).map((r) => r.full_name));
    return (repoSignals.get(ws.id) || []).filter((r) => on.has(r.repo));
  }

  /** Drops waits for work that is gone: a task switched off, a repo removed, or no issue left to solve. */
  function dropOldHolds(ws, { signals, ranked }) {
    for (const [key, h] of held.get(ws.id) || []) {
      const [task, repo] = [key.slice(0, key.indexOf(':')), key.slice(key.indexOf(':') + 1)];
      if (task === 'embed' || (h.lane === 'memory' && !signals.memory) || (h.lane === 'github' && !signals.github)) continue;
      if (task === 'review' ? signals.repos.length : task === 'merge' ? signals.repos.some((r) => r.repo === repo) : false) continue;
      const c = ranked.find((r) => r.task === task && r.repo === repo);
      if (!c || (['fix', 'recheck'].includes(task) && !c.score && !c.heldUntil)) release(ws, task, repo);
    }
  }

  /**
   * Ranks every project's tasks (src/ai-priority.js), of both kinds: a pass for one kind must
   * not empty the other's rows on screen. `due.github` asks GitHub again; else its last answer counts.
   * Returns projects best first, each with its ranked tasks.
   */
  async function rankAll(due, pass) {
    const plan = schedules();
    const memoryOn = plan.memory.enabled && !laneOff('memory');
    const githubOn = plan.github.enabled && Boolean(reviewer) && !laneOff('github');
    const projects = [];
    for (const ws of workspaces()) {
      pass.work.show(ws, { phase: 'ranking', task: 'rank', intent: TASK.rank });
      const runs = lastRuns(ws.id);
      const signals = {
        lastTask: runs.last,
        memory: memoryOn && projectAiOptions(db, ws.id).memory
          ? { enabled: true, ...noteCounts(ws.id), lastRunAt: runs.at.memory || null, intervalMs: plan.memory.intervalMs }
          : null,
        github: githubOn,
        repos: githubOn ? await signalsFor(ws, due.github) : [],
        held: Object.fromEntries([...(held.get(ws.id) || [])].map(([key, h]) => [key, h.until])),
      };
      projects.push({ ws, signals });
    }
    const ranked = rankProjects(projects);
    for (const p of ranked) dropOldHolds(p.ws, p);
    return ranked;
  }

  /** What the TV and the Local AI page show as "Up next": one row per project, best first. */
  function setQueue(ranked) {
    let rank = 0;
    stats.queue = withRequests(ranked
      .filter((p) => p.ranked.length)
      .map((p) => {
        const [top, ...rest] = p.ranked;
        const row = (c) => ({ task: c.task, repo: c.repo, intent: c.intent, why: c.why, score: c.score });
        const stuck = p.ranked.find((c) => c.stuck)?.why || null;
        return { rank: top.score ? (rank += 1) : null, workspaceId: p.ws.id, workspace: p.ws.name, slug: p.ws.slug, ...row(top), stuck, next: rest.map(row) };
      }));
    stats.queueAt = new Date().toISOString();
  }

  /** The scheduled pass: each project gets its single best task, best project first. */
  async function rankedPass(due, pass) {
    // People asked for these: before anything ranked.
    const ran = due.github ? (await runRequests(pass)).ran : [];
    const plan = schedules();
    const ranked = await rankAll(due, pass);
    setQueue(ranked);
    const laneOf = (c) => (c.task === 'memory' ? 'memory' : 'github');
    const turns = slowLast(
      ranked
        .map(({ ws, ranked: tasks }) => ({ ws, top: tasks.find((c) => c.score && due[laneOf(c)]) }))
        .filter((t) => t.top)
        .sort((a, b) => b.top.score - a.top.score),
      (t) => t.top.task,
    );
    // Reviews that got no answer say nothing sure about the server: the ranked work gets its own tries.
    if (due.github) pass.tally('github').from = pass.tally('github').failed.length;
    for (const { ws, top } of turns) {
      publish(ws, 'ai_plan', `${top.intent}${top.repo ? ` in ${top.repo}` : ''} — ${top.why}`, {
        nodeIds: memNodes(ws),
        meta: { task: top.task, repo: top.repo || undefined, why: top.why, score: top.score, chosen: top.intent },
      });
    }
    for (const { ws, top } of turns) {
      const tally = pass.tally(laneOf(top));
      if (tally.off || serverGone(tally)) continue;
      if (top.task === 'memory') {
        if (!(await curateWorkspace(ws, pass).catch(() => null))) continue;
      } else {
        pass.work.show(ws, { phase: 'sweeping', task: top.task, intent: top.intent, repo: top.repo });
        const undo = markRun(ws.id, top.task);
        try {
          const r = await reviewer.runTask(ws, top.task, top.repo);
          finish(tally, ws, top.task, top.repo, r.errors, { worked: !r.errors.length || progressed(r), undo });
        } catch (err) {
          finishThrown(tally, ws, top.task, top.repo, err, { undo });
          continue;
        }
      }
      ran.push({ workspace: ws.slug, task: top.task, repo: top.repo });
    }
    // The AI's own PRs merge once their checks pass, whatever task the project got.
    if (due.github && reviewer) {
      const tally = pass.tally('github');
      const githubGone = () => !tally.upkeepOk && tally.failed.filter((f) => f.down && f.reason === REASON.github).length >= 2;
      for (const { ws, signals } of ranked) {
        for (const { repo } of signals.repos) {
          if (tally.off || githubGone() || isHeld(ws, 'merge', repo)) continue;
          pass.work.show(ws, { phase: 'merging', task: 'merge', intent: TASK.merge, repo });
          try {
            const r = await reviewer.runTask(ws, 'merge', repo);
            finish(tally, ws, 'merge', repo, r.errors, { upkeep: true, worked: !r.errors.length || progressed(r) });
          } catch (err) {
            finishThrown(tally, ws, 'merge', repo, err, { upkeep: true });
          }
        }
      }
    }
    for (const lane of ['memory', 'github']) {
      if (!due[lane] || !plan[lane].enabled) continue;
      pass.tally(lane).idle = !turns.some((t) => laneOf(t.top) === lane);
      settle(pass.tally(lane)); // before ranking again, so what failed steps aside
    }
    // Show what comes next, now that this pass has changed the picture.
    const next = await rankAll(due, pass).catch(() => ranked);
    setQueue(next);
    const waits = next.flatMap((p) => p.ranked.filter((c) => c.task === 'fix' && c.heldUntil).map((c) => c.heldUntil));
    return {
      ran,
      errors: [...new Set(Object.values(pass.tallies).filter((t) => t.lane !== 'embeddings').flatMap((t) => t.errors))],
      // Issues still waiting: the next pass comes right away instead of after the interval.
      issuesLeft: due.github && issuesWaiting(next),
      // An issue whose fix failed is due again then.
      retryAt: due.github && waits.length ? Math.min(...waits) : null,
    };
  }

  // ---- Passes and their timing ----

  async function runOnce(options = {}) {
    if (running) return { skipped: true, reason: 'running' };
    running = true;
    if (options.github !== false && !options.githubPhases) githubAsked = false;
    reviewer?.startPass?.(); // a review that timed out in an earlier pass is not judged by this pass's answers
    const pass = newPass({ options, pullsQueued, pending: reviewer?.pending() || 0 });
    stats.lastRunAt = new Date().toISOString();
    try {
      return await runWithLlmContext({ work: pass.work }, () => runPass(options, pass));
    } catch (err) {
      for (const tally of Object.values(pass.tallies)) {
        if (!tally.settled && !tally.off) tally.failed.push({ ws: {}, holds: false, ...explainError(errorText(err), tally.lane), down: false });
        settle(tally);
      }
      stats.runs += 1;
      stats.failures += 1;
      stats.lastRunAt = new Date().toISOString();
      stats.lastError = errorText(err);
      return { embeddings: { indexed: 0, errors: [] }, curation: { suggested: 0, errors: [] }, errors: [stats.lastError], off: [] };
    } finally {
      pass.work.close();
      running = false;
      // Any pass may end because the AI was switched off, also one a webhook started: its lane still waits for its turn.
      const waits = ['memory', 'github'].filter((lane) => pass.off?.includes(lane) || pass.tallies[lane]?.off);
      for (const lane of waits) missed.add(lane);
      if (!options.ranked && waits.some((lane) => !laneOff(lane))) wake(); // on again already
      else whatCameIn(pass);
    }
  }

  async function runPass(options, pass) {
    // Embeddings run on their own server; each chat function needs an enabled endpoint for its purpose.
    const skipped = { skipped: true, errors: [] };
    const off = { skipped: true, reason: 'switched off', errors: [] };
    const wants = {
      memory: !options.requestsOnly && options.curation !== false,
      github: Boolean(options.requestsOnly) || options.github !== false,
    };
    const due = { memory: wants.memory && !laneOff('memory'), github: wants.github && !laneOff('github') };
    const embeddings = options.embeddings === false ? skipped : await indexAll(pass);
    let curation;
    let github;
    let ranked = null;
    if (options.requestsOnly) {
      ranked = due.github ? await runRequests(pass) : off;
      curation = skipped;
      github = skipped;
      stats.queue = withRequests(stats.queue);
    } else if (options.ranked) {
      // Scheduled: people's PRs first, then each project's best-ranked task.
      github = due.github ? await githubAll(pass, { phases: ['reviews'], skipHeld: true }) : skipped;
      ranked = due.memory || due.github ? await rankedPass(due, pass) : wants.memory || wants.github ? off : skipped;
      curation = { skipped: !due.memory, errors: [] };
    } else {
      curation = !wants.memory ? skipped : due.memory ? await curateAll(pass) : off;
      github = !wants.github ? skipped : due.github ? await githubAll(pass, { phases: options.githubPhases }) : off;
    }
    const tallies = Object.values(pass.tallies);
    tallies.forEach(settle);
    const errors = tallies.flatMap((t) => t.errors);
    const result = {
      embeddings,
      curation,
      github,
      ranked,
      errors,
      // Lanes that did not get their turn because their AI is, or was, switched off.
      off: ['memory', 'github'].filter((lane) => wants[lane] && (!due[lane] || pass.tallies[lane]?.off)),
    };
    pass.off = result.off;
    stats.runs += 1;
    stats.lastRunAt = new Date().toISOString();
    stats.last = result;
    const trouble = Object.values(lanes).some((l) => l.failures);
    if (errors.length) {
      stats.failures += 1;
      stats.lastError = errors.join('; ');
      console.warn(`[local-ai] pass finished with ${errors.length} error(s): ${stats.lastError}`);
    } else if (!trouble) {
      stats.lastError = null;
      if (tallies.some((t) => !t.off)) stats.lastSuccessAt = stats.lastRunAt;
    }
    return result;
  }

  /** Work that arrived while a pass ran does not wait for the next scheduled one. */
  function whatCameIn(pass = null) {
    if (stopped || !reviewer) return;
    const pulls = reviewer.pending();
    // After a review-only pass: only for a new PR, or when it got through some. Else one it cannot reach would loop.
    if (pulls && (!pass?.options.githubPhases || pullsQueued !== pass.pullsQueued || pulls < pass.pending) && reviewQueued()) return;
    if (openRequests().some((r) => r.status === 'queued' && !pass?.tried.has(r.id))) requestsSoon();
  }

  /** Sets the next time for the parts that just ran. Counted from the end, so a slow pass never runs back to back. */
  function planNext(due, result) {
    const now = Date.now();
    const plan = schedules();
    /** Next time for a chat lane. One that was off did not run: it goes as soon as its AI is on. */
    const next = (lane, enabled, ran) => {
      if (result.off?.includes(lane)) {
        missed.add(lane);
        return !enabled ? Infinity : laneOff(lane) ? now + plan[lane].intervalMs : now;
      }
      missed.delete(lane);
      ran();
      return enabled ? now + plan[lane].intervalMs + backoffMs(lane) : Infinity;
    };
    if (due.embeddings) nextEmbeddingsAt = now + embeddingIntervalMs + backoffMs('embeddings');
    if (due.curation) nextCurationAt = next('memory', plan.memory.enabled, () => (lastCurationAt = now));
    if (!due.github) return;
    nextGithubAt = next('github', plan.github.enabled, () => (lastGithubAt = now));
    if (!plan.github.enabled || laneOff('github')) return;
    if (githubAsked) nextGithubAt = now;
    // Keep solving while issues are left, unless the server is down (then the backoff holds).
    else if (!lanes.github.down) {
      if (result.ranked?.issuesLeft) nextGithubAt = Math.min(nextGithubAt, now + CONTINUE_MS);
      else if (result.ranked?.retryAt) nextGithubAt = Math.min(nextGithubAt, Math.max(result.ranked.retryAt, now + CONTINUE_MS));
    }
  }

  /** Runs what is due and plans the next turn. */
  async function runDue(due) {
    const result = await runOnce({ ...due, ranked: true });
    if (stopped) return;
    if (result.skipped) {
      // Another pass is busy: try again soon.
      const soon = Date.now() + 30_000;
      if (due.embeddings) nextEmbeddingsAt = soon;
      if (due.curation) nextCurationAt = soon;
      if (due.github) nextGithubAt = soon;
    } else planNext(due, result);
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
      if (due.embeddings || due.curation || due.github) await runDue(due);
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

  /** A model was switched on or set up: work that waited for it starts soon. Other times stay as planned. */
  function wake() {
    if (stopped) return;
    const plan = schedules();
    const waited = (lane) => plan[lane].enabled && !laneOff(lane) && (missed.has(lane) || lanes[lane].down);
    if (waited('memory')) nextCurationAt = Date.now();
    if (waited('github')) nextGithubAt = Date.now();
    scheduleNext();
    whatCameIn();
  }

  /** Starts the next GitHub pass now (or right after the one that is running). False when GitHub work is switched off. */
  function githubSoon() {
    if (stopped || !schedules().github.enabled || allTargetsOff(config)) return false;
    // A person asked for a README: an earlier failure must not keep it waiting.
    for (const tasks of held.values()) for (const key of tasks.keys()) if (key.startsWith('readme:')) tasks.delete(key);
    githubAsked = running;
    nextGithubAt = Date.now();
    scheduleNext();
    return true;
  }

  const manual = new Map(); // workspace id -> its "Run now" in progress

  /** "Run now" for one project: embed, link and curate, with live TV events. A second click joins the first. */
  function runWorkspace(workspace) {
    if (!manual.has(workspace.id)) manual.set(workspace.id, alone((pass) => runNow(workspace, pass)).finally(() => manual.delete(workspace.id)));
    return manual.get(workspace.id);
  }

  async function runNow(workspace, pass) {
    const embeddings = config?.ai?.embeddings?.enabled
      ? await inProject(workspace, TASK.embed, () => embedWorkspace(workspace, pass))
      : { enabled: false, indexed: 0 };
    if (!config?.ai?.curation?.enabled) {
      return { embeddings, semantic: { links: 0 }, curation: { enabled: false, suggested: 0 } };
    }
    return { embeddings, ...(await curateWorkspace(workspace, pass)) };
  }

  function start() {
    if (!stopped) return;
    stopped = false;
    const plan = schedules();
    const first = { embeddings: Boolean(config?.ai?.embeddings?.enabled), curation: plan.memory.enabled, github: plan.github.enabled };
    // First pass happens on boot, so new memories are indexed and reviewed at once.
    setImmediate(async () => {
      if (stopped) return;
      await runDue(first);
      scheduleNext();
    });
  }

  function stop() {
    stopped = true;
    if (timer) clearTimeout(timer);
    timer = null;
  }

  /** Everything about the worker, for the whole hub. What one person may see of it: workerView (src/ai-status.js). */
  function status() {
    const iso = (value) => (Number.isFinite(value) ? new Date(value).toISOString() : null);
    const ran = (value) => (value ? iso(value) : null);
    const plan = schedules();
    bump('embedded', 0); // a new day starts at zero, also before its first pass
    const now = [...works].map((w) => w.now).filter(Boolean);
    const working = running || works.size > 0;
    const on = {
      embeddings: Boolean(config?.ai?.embeddings?.enabled),
      memory: plan.memory.enabled && !laneOff('memory'),
      github: plan.github.enabled && !laneOff('github'),
    };
    const nextAt = { embeddings: nextEmbeddingsAt, memory: nextCurationAt, github: nextGithubAt };
    const laneStatus = Object.fromEntries(
      Object.entries(lanes).map(([id, { down, ...lane }]) => [id, { enabled: on[id], ...lane, nextRunAt: on[id] ? iso(nextAt[id]) : null }]),
    );
    return {
      state: workerState({ working, paused: !on.memory && !on.github, lanes: laneStatus }),
      slow: [...works].some((w) => Date.now() - w.progressAt > stallMs),
      problem: workerProblem(laneStatus),
      lanes: laneStatus,
      projects: workspaces().map((ws) => {
        const trouble = [...(held.get(ws.id)?.values() || [])].at(-1);
        const busy = now.some((w) => w.workspaceId === ws.id);
        return { slug: ws.slug, state: busy ? 'working' : trouble ? 'attention' : 'waiting', reason: trouble?.reason || (busy ? null : stats.queue.find((q) => q.workspaceId === ws.id)?.stuck) || null };
      }),
      running: working,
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
      consecutiveFailures: Math.max(...Object.values(lanes).map((l) => l.failures)),
      current: now.at(-1) || null,
      works: now,
      today: { ...stats.today },
      recent: [...stats.recent],
      queue: stats.queue.map((row) => ({ ...row, next: [...row.next] })),
    };
  }

  /** Reviews the pull requests GitHub told us about. File sweeps keep to the schedule. */
  function reviewQueued() {
    if (running || stopped || laneOff('github') || !schedules().github.enabled) return false;
    setImmediate(() => runOnce({ embeddings: false, curation: false, githubPhases: ['reviews'] }).catch(() => {}));
    return true;
  }

  /** A webhook arrived: queue the PR and review it now if the worker is idle. */
  function enqueuePull(repo, number) {
    if (!reviewer || !schedules().github.enabled) return 0;
    const n = reviewer.enqueue(repo, number);
    if (n) {
      pullsQueued += 1;
      reviewQueued();
    }
    return n;
  }

  return {
    start,
    stop,
    runOnce,
    runWorkspace,
    indexAll: () => alone(indexAll),
    curateAll: () => alone(curateAll),
    githubAll: (options) => alone((pass) => githubAll(pass, options)),
    enqueuePull,
    summon,
    reschedule,
    wake,
    githubSoon,
    serverAnswered,
    reviewer,
    status,
  };
}

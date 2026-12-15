import { randomUUID } from 'node:crypto';
import { nowIso, parseJson, serializeBrand, serializeDeck, serializeLearning, serializeWorkspace } from './db.js';
import { logActivity } from './auth.js';
import { gateLearning, secretReason, trailTerms } from './memory-guard.js';

function cleanStringArray(val) {
  if (!Array.isArray(val)) return [];
  const seen = new Set();
  const out = [];
  for (const item of val) {
    const s = String(item || '').trim();
    if (!s || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
  }
  return out;
}

export function listLearnings(db, workspaceId, filters = {}) {
  const clauses = ['workspace_id = ?'];
  const params = [workspaceId];

  if (filters.status && filters.status !== 'all') {
    clauses.push('status = ?');
    params.push(filters.status);
  } else if (!filters.status) {
    clauses.push("status = 'active'");
  }

  if (filters.kind && filters.kind !== 'all') {
    clauses.push('kind = ?');
    params.push(filters.kind);
  }

  if (filters.scope && filters.scope !== 'all') {
    clauses.push('scope = ?');
    params.push(filters.scope);
  }

  if (filters.repo) {
    clauses.push('repo = ?');
    params.push(filters.repo);
  }

  // Personal scope privacy: only visible to the author who saved it
  if (filters.viewerUserId) {
    clauses.push("(scope != 'personal' OR author_id = ?)");
    params.push(filters.viewerUserId);
  } else if (filters.excludePersonal) {
    clauses.push("scope != 'personal'");
  }

  const rows = db
    .prepare(
      `SELECT * FROM learnings WHERE ${clauses.join(' AND ')} ORDER BY always_follow DESC, reuse_count DESC, updated_at DESC`,
    )
    .all(...params);

  let items = rows.map(serializeLearning);

  if (filters.tag) {
    const t = String(filters.tag).trim().toLowerCase();
    items = items.filter((item) => item.tags.some((x) => x.toLowerCase() === t));
  }

  if (filters.q || (Array.isArray(filters.files) && filters.files.length)) {
    items = rankLearnings(items, filters.q || '', {
      repo: filters.repo || '',
      files: filters.files || [],
    });
  }

  return items;
}

export function tokenizeQuery(query) {
  return trailTerms(query);
}

function dirOf(pathStr) {
  const idx = pathStr.lastIndexOf('/');
  return idx === -1 ? '' : pathStr.slice(0, idx).toLowerCase();
}

/**
 * Trail-Code-compatible ranked recall:
 * - Splits camelCase/snake_case identifiers and folds plurals/verbs.
 * - Matches touched files and sibling folders (`files` option).
 * - Enforces a relevance bar so unrelated notes don't pollute context.
 */
export function rankLearnings(items, query, { repo = '', files = [], limit = 25 } = {}) {
  const tokens = trailTerms(query);
  const queryLower = String(query || '').trim().toLowerCase();
  const repoLower = String(repo || '').trim().toLowerCase();
  const queryFiles = (Array.isArray(files) ? files : [])
    .map((f) => String(f || '').trim().toLowerCase())
    .filter(Boolean);
  const queryDirs = new Set(queryFiles.map(dirOf).filter(Boolean));

  const scored = [];
  for (const item of items) {
    let score = 0;
    let titleHits = 0;
    let bodyHits = 0;
    let fileHits = 0;

    const titleLower = item.title.toLowerCase();
    const descLower = item.description.toLowerCase();
    const bodyLower = item.body.toLowerCase();
    const titleTerms = new Set(trailTerms(item.title));
    const bodyTerms = new Set(trailTerms(`${item.description} ${item.body}`));
    const tagTerms = new Set(item.tags.flatMap((t) => trailTerms(t)));
    const itemFiles = item.files.map((f) => f.toLowerCase());

    if (queryLower) {
      if (titleLower.includes(queryLower)) {
        score += 20;
        titleHits += 2;
      }
      if (descLower.includes(queryLower)) {
        score += 10;
        bodyHits += 1;
      }
      if (bodyLower.includes(queryLower)) {
        score += 8;
        bodyHits += 1;
      }
    }

    for (const tok of tokens) {
      if (titleTerms.has(tok) || titleLower.includes(tok)) {
        score += 8;
        titleHits++;
      } else if (tagTerms.has(tok)) {
        score += 7;
        titleHits++;
      } else if (bodyTerms.has(tok) || bodyLower.includes(tok)) {
        score += 3;
        bodyHits++;
      }
      if (itemFiles.some((f) => f.includes(tok))) {
        score += 7;
        fileHits++;
      }
      if (item.repo.toLowerCase().includes(tok)) {
        score += 4;
      }
    }

    for (const qf of queryFiles) {
      if (itemFiles.some((f) => f === qf || qf.endsWith(`/${f}`) || f.endsWith(`/${qf}`))) {
        score += 14;
        fileHits++;
      } else if (queryDirs.size && itemFiles.some((f) => queryDirs.has(dirOf(f)))) {
        score += 5;
        fileHits++;
      }
    }

    // Relevance bar (mirrors Trail-Code's `findNotes`):
    // Must clear title hit, 2+ term hits, file hit, or be an always_follow guardrail.
    const hasSearch = tokens.length > 0 || queryFiles.length > 0;
    const clearsBar =
      !hasSearch ||
      item.always_follow ||
      titleHits >= 1 ||
      fileHits >= 1 ||
      bodyHits >= 2 ||
      (tokens.length === 1 && bodyHits >= 1);

    if (!clearsBar) continue;

    if (item.always_follow) score += 8;
    if (repoLower && item.repo.toLowerCase() === repoLower) score += 6;
    if (!item.repo) score += 1;
    score += Math.min(item.reuse_count, 10) * 0.5;

    scored.push({ item, score });
  }

  scored.sort((a, b) => b.score - a.score || b.item.reuse_count - a.item.reuse_count);
  return scored.slice(0, limit).map((s) => s.item);
}

export function createLearning(db, workspaceId, user, payload) {
  const title = String(payload.title || '').trim();
  const body = String(payload.body || '').trim();
  if (!title) throw new Error('title is required');
  if (!body) throw new Error('body is required');

  const kind = ['learning', 'skill', 'rule'].includes(payload.kind) ? payload.kind : 'learning';
  const scope = ['team', 'repo', 'personal'].includes(payload.scope)
    ? payload.scope
    : payload.personal
      ? 'personal'
      : payload.repo
        ? 'repo'
        : 'team';
  const source = String(payload.source || 'agent').trim();
  const alwaysFollow = kind === 'rule' || Boolean(payload.always_follow);
  const description = String(payload.description || '').trim();
  const repo = String(payload.repo || '').trim();
  const files = cleanStringArray(payload.files);
  const tags = cleanStringArray(payload.tags);
  const replacesId = payload.replaces_id ? String(payload.replaces_id).trim() : null;
  const status = payload.status === 'held' ? 'held' : 'active';

  // Run Trail-Code secret & quality/duplicate gate
  const existing = listLearnings(db, workspaceId, {
    status: 'active',
    viewerUserId: user?.id || null,
  });
  const gate = gateLearning(
    { title, description, body, files, replaces_id: replacesId },
    existing,
    { skipQualityGate: Boolean(payload.force) },
  );
  if (gate.problems.length) {
    const err = new Error(gate.problems.join(' '));
    err.status = 422;
    err.gate = gate;
    throw err;
  }

  const ts = nowIso();
  const id = randomUUID();

  if (replacesId) {
    const prev = db
      .prepare('SELECT id FROM learnings WHERE id = ? AND workspace_id = ?')
      .get(replacesId, workspaceId);
    if (!prev) throw new Error('replaces_id not found in workspace');
    db.prepare("UPDATE learnings SET status = 'superseded', updated_at = ? WHERE id = ?").run(
      ts,
      replacesId,
    );
  }

  db.prepare(
    `INSERT INTO learnings (
      id, workspace_id, kind, scope, source, title, description, body, repo, files_json, tags_json,
      always_follow, replaces_id, author_id, author_name, reuse_count, status, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`,
  ).run(
    id,
    workspaceId,
    kind,
    scope,
    source,
    title,
    description,
    body,
    repo,
    JSON.stringify(files),
    JSON.stringify(tags),
    alwaysFollow ? 1 : 0,
    replacesId,
    user?.id || null,
    user?.display_name || user?.username || 'Agent',
    status,
    ts,
    ts,
  );

  if (replacesId) {
    db.prepare(
      'INSERT OR IGNORE INTO learning_links (id, workspace_id, from_id, to_id, relation, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(randomUUID(), workspaceId, id, replacesId, 'replaces', ts);
  }

  if (repo && scope !== 'personal') {
    ensureRepoOnWorkspace(db, workspaceId, repo);
  }

  db.prepare('UPDATE workspaces SET updated_at = ? WHERE id = ?').run(ts, workspaceId);
  logActivity(db, {
    workspaceId,
    userId: user?.id || null,
    kind: kind === 'skill' ? 'skill_saved' : 'learning_saved',
    targetId: id,
    summary: `Saved ${scope} ${kind}: ${title}`,
  });

  const row = db.prepare('SELECT * FROM learnings WHERE id = ?').get(id);
  const saved = serializeLearning(row);
  if (gate.warnings.length) saved.warnings = gate.warnings;
  return saved;
}

export function updateLearning(db, workspaceId, id, user, payload) {
  const existing = db
    .prepare('SELECT * FROM learnings WHERE id = ? AND workspace_id = ?')
    .get(id, workspaceId);
  if (!existing) return null;

  const current = serializeLearning(existing);
  const title = payload.title !== undefined ? String(payload.title).trim() : current.title;
  const body = payload.body !== undefined ? String(payload.body).trim() : current.body;
  if (!title || !body) throw new Error('title and body cannot be empty');

  const description =
    payload.description !== undefined ? String(payload.description).trim() : current.description;
  const secretErr = secretReason(`${title}\n${description}\n${body}`);
  if (secretErr) {
    const err = new Error(secretErr);
    err.status = 422;
    throw err;
  }

  const kind =
    payload.kind && ['learning', 'skill', 'rule'].includes(payload.kind)
      ? payload.kind
      : current.kind;
  const scope =
    payload.scope && ['team', 'repo', 'personal'].includes(payload.scope)
      ? payload.scope
      : current.scope;
  const repo = payload.repo !== undefined ? String(payload.repo).trim() : current.repo;
  const files = payload.files !== undefined ? cleanStringArray(payload.files) : current.files;
  const tags = payload.tags !== undefined ? cleanStringArray(payload.tags) : current.tags;
  const alwaysFollow =
    payload.always_follow !== undefined
      ? Boolean(payload.always_follow)
      : kind === 'rule'
        ? true
        : current.always_follow;
  const status =
    payload.status && ['active', 'held', 'superseded', 'archived'].includes(payload.status)
      ? payload.status
      : current.status;
  const ts = nowIso();

  db.prepare(
    `UPDATE learnings
     SET kind = ?, scope = ?, title = ?, description = ?, body = ?, repo = ?, files_json = ?, tags_json = ?,
         always_follow = ?, status = ?, updated_at = ?
     WHERE id = ? AND workspace_id = ?`,
  ).run(
    kind,
    scope,
    title,
    description,
    body,
    repo,
    JSON.stringify(files),
    JSON.stringify(tags),
    alwaysFollow ? 1 : 0,
    status,
    ts,
    id,
    workspaceId,
  );

  if (repo && scope !== 'personal') {
    ensureRepoOnWorkspace(db, workspaceId, repo);
  }
  db.prepare('UPDATE workspaces SET updated_at = ? WHERE id = ?').run(ts, workspaceId);
  logActivity(db, {
    workspaceId,
    userId: user?.id || null,
    kind: 'learning_updated',
    targetId: id,
    summary: `Updated ${kind}: ${title}`,
  });

  return serializeLearning(db.prepare('SELECT * FROM learnings WHERE id = ?').get(id));
}

export function getTeamOverview(db, workspaceId, viewerUserId = null) {
  const active = listLearnings(db, workspaceId, { status: 'active', viewerUserId });
  const recent = [...active]
    .sort((a, b) => b.created_at.localeCompare(a.created_at))
    .slice(0, 10)
    .map((l) => ({
      id: l.id,
      title: l.title,
      kind: l.kind,
      scope: l.scope,
      repo: l.repo,
      author: l.author_name,
      reuse_count: l.reuse_count,
      created_at: l.created_at,
    }));

  const topReused = [...active]
    .filter((l) => l.reuse_count > 0)
    .sort((a, b) => b.reuse_count - a.reuse_count)
    .slice(0, 8)
    .map((l) => ({ id: l.id, title: l.title, reuse_count: l.reuse_count, author: l.author_name }));

  // File hotspots touched by 2+ learnings (overlap map)
  const fileMap = new Map();
  for (const l of active) {
    for (const f of l.files) {
      if (!fileMap.has(f)) fileMap.set(f, []);
      fileMap.get(f).push({ id: l.id, title: l.title, author: l.author_name });
    }
  }
  const overlappingFiles = [...fileMap.entries()]
    .filter(([, list]) => list.length >= 2)
    .sort((a, b) => b[1].length - a[1].length)
    .slice(0, 12)
    .map(([file, items]) => ({ file, count: items.length, learnings: items }));

  return {
    total_active: active.length,
    always_follow_count: active.filter((l) => l.always_follow).length,
    skills_count: active.filter((l) => l.kind === 'skill').length,
    recent,
    top_reused: topReused,
    overlapping_files: overlappingFiles,
  };
}

export function deleteLearning(db, workspaceId, id, user) {
  const existing = db
    .prepare('SELECT id, title FROM learnings WHERE id = ? AND workspace_id = ?')
    .get(id, workspaceId);
  if (!existing) return false;
  db.prepare('DELETE FROM learnings WHERE id = ? AND workspace_id = ?').run(id, workspaceId);
  logActivity(db, {
    workspaceId,
    userId: user?.id || null,
    kind: 'learning_deleted',
    targetId: id,
    summary: `Deleted memory: ${existing.title}`,
  });
  return true;
}

export function incrementReuse(db, ids) {
  if (!ids || !ids.length) return;
  const stmt = db.prepare('UPDATE learnings SET reuse_count = reuse_count + 1 WHERE id = ?');
  for (const id of ids) {
    stmt.run(id);
  }
}

export function createLearningLink(db, workspaceId, { from_id, to_id, relation = 'relates_to' }) {
  if (!from_id || !to_id || from_id === to_id) {
    throw new Error('from_id and to_id must be two different learning ids');
  }
  const rel = ['relates_to', 'replaces', 'derived_from', 'depends_on'].includes(relation)
    ? relation
    : 'relates_to';
  const check = db.prepare('SELECT id FROM learnings WHERE id = ? AND workspace_id = ?');
  if (!check.get(from_id, workspaceId) || !check.get(to_id, workspaceId)) {
    throw new Error('Both learnings must belong to the workspace');
  }
  const id = randomUUID();
  const ts = nowIso();
  db.prepare(
    'INSERT OR IGNORE INTO learning_links (id, workspace_id, from_id, to_id, relation, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(id, workspaceId, from_id, to_id, rel, ts);
  return db
    .prepare(
      'SELECT * FROM learning_links WHERE workspace_id = ? AND from_id = ? AND to_id = ? AND relation = ?',
    )
    .get(workspaceId, from_id, to_id, rel);
}

export function deleteLearningLink(db, workspaceId, linkId) {
  const info = db
    .prepare('DELETE FROM learning_links WHERE id = ? AND workspace_id = ?')
    .run(linkId, workspaceId);
  return info.changes > 0;
}

/** Compare short names, full GitHub names and github.com/owner/name keys. */
/** The graph node of a repo: the same for every spelling of it. */
export const repoNodeIdFor = (workspaceId, repo) => `repo:${workspaceId}:${repoIdentity(repo)}`;

export function repoIdentity(value) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/^github\.com\//, '')
    .split('/')
    .pop();
}

function ignoredRepos(db, workspaceId) {
  const row = db.prepare('SELECT ignored_repos_json FROM workspaces WHERE id = ?').get(workspaceId);
  return parseJson(row?.ignored_repos_json, []).map(repoIdentity).filter(Boolean);
}

/** A repo removed from memories stays removed even if GitHub syncs it again. */
export function isRepoIgnored(db, workspaceId, repoName) {
  const target = repoIdentity(repoName);
  return Boolean(target) && ignoredRepos(db, workspaceId).includes(target);
}

export function ensureRepoOnWorkspace(db, workspaceId, repoName) {
  const clean = String(repoName || '').trim();
  if (!clean || isRepoIgnored(db, workspaceId, clean)) return;
  const row = db.prepare('SELECT repos_json FROM workspaces WHERE id = ?').get(workspaceId);
  if (!row) return;
  const repos = parseJson(row.repos_json, []);
  if (!repos.includes(clean)) {
    repos.push(clean);
    db.prepare('UPDATE workspaces SET repos_json = ?, updated_at = ? WHERE id = ?').run(
      JSON.stringify(repos),
      nowIso(),
      workspaceId,
    );
  }
}

/** Undo a removal: the repo may come back from GitHub and the CLI. Memories keep whatever tag they have now. */
export function restoreRepoToWorkspace(db, workspaceId, repoName) {
  const target = repoIdentity(repoName);
  const row = db.prepare('SELECT ignored_repos_json FROM workspaces WHERE id = ?').get(workspaceId);
  if (!target || !row) return { restored: false };
  const ignored = parseJson(row.ignored_repos_json, []);
  const remaining = ignored.filter((r) => repoIdentity(r) !== target);
  if (remaining.length === ignored.length) return { restored: false };
  db.prepare('UPDATE workspaces SET ignored_repos_json = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(remaining), nowIso(), workspaceId);
  return { restored: true, repo: repoName };
}

/**
 * Remove a repo from a project's memory module without deleting the memories.
 * Cleans the graph label, the CLI repo list and the GitHub connection, and
 * either moves the affected memories to another repo or clears their tag.
 */
export function removeRepoFromWorkspace(db, workspaceId, repoName, { reassignTo = '' } = {}) {
  const target = repoIdentity(repoName);
  if (!target) return { removed: false };
  const nextRepo = String(reassignTo || '').trim();
  if (repoIdentity(nextRepo) === target) return { removed: false, reason: 'same_repo' };

  const wsRow = db.prepare('SELECT repos_json, ignored_repos_json FROM workspaces WHERE id = ?').get(workspaceId);
  if (!wsRow) return { removed: false };
  const repos = parseJson(wsRow.repos_json, []);
  const ignored = parseJson(wsRow.ignored_repos_json, []).map(repoIdentity).filter(Boolean);
  const remaining = repos.filter((r) => repoIdentity(r) !== target);
  const counts = { workspace: repos.length - remaining.length, cliRepos: 0, githubRepos: 0, learnings: 0 };
  if (counts.workspace) {
    db.prepare('UPDATE workspaces SET repos_json = ?, updated_at = ? WHERE id = ?').run(
      JSON.stringify(remaining),
      nowIso(),
      workspaceId,
    );
  }

  for (const row of db.prepare('SELECT key FROM workspace_repos WHERE workspace_id = ?').all(workspaceId)) {
    if (repoIdentity(row.key) !== target) continue;
    db.prepare('DELETE FROM workspace_repos WHERE workspace_id = ? AND key = ?').run(workspaceId, row.key);
    counts.cliRepos += 1;
  }
  for (const row of db.prepare('SELECT full_name FROM github_repos WHERE workspace_id = ?').all(workspaceId)) {
    if (repoIdentity(row.full_name) !== target) continue;
    db.prepare('DELETE FROM github_repos WHERE workspace_id = ? AND full_name = ?').run(workspaceId, row.full_name);
    counts.githubRepos += 1;
  }
  for (const row of db.prepare('SELECT id, repo FROM learnings WHERE workspace_id = ?').all(workspaceId)) {
    if (repoIdentity(row.repo) !== target) continue;
    db.prepare('UPDATE learnings SET repo = ?, updated_at = ? WHERE id = ?').run(nextRepo, nowIso(), row.id);
    counts.learnings += 1;
  }

  const removed = Object.values(counts).some(Boolean);
  if (removed && !ignored.includes(target)) {
    ignored.push(target);
    db.prepare('UPDATE workspaces SET ignored_repos_json = ?, updated_at = ? WHERE id = ?').run(
      JSON.stringify(ignored),
      nowIso(),
      workspaceId,
    );
  }
  return {
    removed,
    repo: repoName,
    reassignTo: nextRepo,
    counts,
    repos: removed ? remaining : repos,
    ignoredRepos: ignored,
  };
}

/**
 * Builds the interactive Memory Visualization Graph for a workspace (or all accessible workspaces).
 * Nodes: workspace, repo, learning, rule (always_follow), skill, tag, brand, deck.
 * Edges: membership, in_repo, tagged, shared_file, replaces, relates_to, derived_from, depends_on, branded_by.
 */
export function buildMemoryGraph(
  db,
  workspaces,
  { includeArchived = false, includeTags = true, viewerUserId = null } = {},
) {
  const nodes = [];
  const edges = [];
  const nodeIds = new Set();
  const edgeKeys = new Set();

  function addNode(node) {
    if (nodeIds.has(node.id)) return;
    nodeIds.add(node.id);
    nodes.push(node);
  }

  function addEdge(edge) {
    if (!nodeIds.has(edge.source) || !nodeIds.has(edge.target)) return;
    if (edge.source === edge.target) return;
    const key = `${edge.source}|${edge.target}|${edge.type}|${edge.label || ''}`;
    if (edgeKeys.has(key)) return;
    edgeKeys.add(key);
    edges.push(edge);
  }

  for (const wsRow of workspaces) {
    const ws = serializeWorkspace(wsRow);
    const wsNodeId = `ws:${ws.id}`;
    addNode({
      id: wsNodeId,
      type: 'workspace',
      label: ws.name,
      subtitle: ws.team_name ? `${ws.team_name} · ${ws.slug}` : ws.slug,
      workspaceId: ws.id,
      workspaceSlug: ws.slug,
      weight: 3,
      meta: {
        description: ws.description,
        repos: ws.repos,
        slug: ws.slug,
        team: ws.team_name || '',
      },
    });

    const learnings = listLearnings(db, ws.id, {
      status: includeArchived ? 'all' : 'active',
      viewerUserId,
    });

    // One node per repo, however it is spelled ("trail-hub" from GitHub,
    // "github.com/aldervall/trail-hub" from the CLI), named by its fullest spelling.
    const repoNames = new Map(); // identity -> spellings
    for (const name of [...(ws.repos || []), ...learnings.map((l) => l.repo)]) {
      const key = repoIdentity(name);
      if (key) repoNames.set(key, [...(repoNames.get(key) || []), String(name)]);
    }
    const onGithub = new Map(
      db
        .prepare('SELECT full_name FROM github_repos WHERE workspace_id = ? AND enabled = 1')
        .all(ws.id)
        .map((r) => [repoIdentity(r.full_name), r.full_name]),
    );
    for (const [key, names] of repoNames) {
      const repoNodeId = repoNodeIdFor(ws.id, key);
      const github = onGithub.get(key) || '';
      const label = github || names.map((n) => n.replace(/^github\.com\//i, '')).sort((a, b) => b.split('/').length - a.split('/').length || a.localeCompare(b))[0];
      addNode({
        id: repoNodeId,
        type: 'repo',
        label,
        subtitle: github ? `GitHub repository in ${ws.name}` : `Repository in ${ws.name} (memories only, not connected to GitHub)`,
        workspaceId: ws.id,
        workspaceSlug: ws.slug,
        weight: 2,
        meta: { repo: label, github: Boolean(github), names: [...new Set(names)] },
      });
      addEdge({
        source: wsNodeId,
        target: repoNodeId,
        type: 'contains',
        label: 'repo',
      });
    }

    // Brand node
    const brandRow = db.prepare('SELECT * FROM brands WHERE workspace_id = ?').get(ws.id);
    const brand = serializeBrand(brandRow, ws.id);
    const brandNodeId = `brand:${ws.id}`;
    addNode({
      id: brandNodeId,
      type: 'brand',
      label: `${ws.name} Brand`,
      subtitle: brand.website || brand.tagline || `${brand.colors.length} colors · ${brand.fonts.length} fonts`,
      workspaceId: ws.id,
      workspaceSlug: ws.slug,
      weight: 1.8,
      meta: {
        website: brand.website,
        tagline: brand.tagline,
        colors: brand.colors,
        fonts: brand.fonts,
        voiceCount: brand.voice.length,
        offBrandCount: brand.off_brand.length,
      },
    });
    addEdge({
      source: wsNodeId,
      target: brandNodeId,
      type: 'brand',
      label: 'brand kit',
    });

    // Slide Decks
    const deckRows = db
      .prepare('SELECT * FROM decks WHERE workspace_id = ? ORDER BY updated_at DESC')
      .all(ws.id);
    for (const dRow of deckRows) {
      const deck = serializeDeck(dRow);
      const deckNodeId = `deck:${deck.id}`;
      addNode({
        id: deckNodeId,
        type: 'deck',
        label: deck.title,
        subtitle: `${deck.slides.length} slides${deck.audience ? ` · ${deck.audience}` : ''}`,
        workspaceId: ws.id,
        workspaceSlug: ws.slug,
        entityId: deck.id,
        weight: 1.5,
        meta: {
          slug: deck.slug,
          subtitle: deck.subtitle,
          audience: deck.audience,
          slideCount: deck.slides.length,
          feedbackCount: deck.feedback.length,
        },
      });
      addEdge({
        source: brandNodeId,
        target: deckNodeId,
        type: 'brand',
        label: 'styles',
      });
    }

    // Learnings, Rules, Skills
    const fileIndex = new Map();
    const tagIndex = new Map();

    for (const l of learnings) {
      const nodeType = l.kind === 'skill' ? 'skill' : l.always_follow ? 'rule' : 'learning';
      const lNodeId = `mem:${l.id}`;
      addNode({
        id: lNodeId,
        type: nodeType,
        label: l.title,
        subtitle: [
          l.repo || ws.name,
          l.always_follow ? 'always follow' : l.kind,
          l.reuse_count ? `${l.reuse_count}× used` : '',
        ]
          .filter(Boolean)
          .join(' · '),
        workspaceId: ws.id,
        workspaceSlug: ws.slug,
        entityId: l.id,
        weight: 1 + Math.min(l.reuse_count, 12) * 0.18 + (l.always_follow ? 0.5 : 0),
        meta: {
          id: l.id,
          kind: l.kind,
          description: l.description,
          body: l.body,
          repo: l.repo,
          files: l.files,
          tags: l.tags,
          always_follow: l.always_follow,
          author_name: l.author_name,
          reuse_count: l.reuse_count,
          status: l.status,
          updated_at: l.updated_at,
        },
      });

      if (repoIdentity(l.repo)) {
        addEdge({
          source: repoNodeIdFor(ws.id, l.repo),
          target: lNodeId,
          type: 'in_repo',
          label: 'repo',
        });
      } else {
        addEdge({
          source: wsNodeId,
          target: lNodeId,
          type: 'contains',
          label: 'workspace',
        });
      }

      for (const f of l.files) {
        const key = f.toLowerCase();
        if (!fileIndex.has(key)) fileIndex.set(key, { display: f, ids: [] });
        fileIndex.get(key).ids.push(lNodeId);
      }

      for (const t of l.tags) {
        const key = t.toLowerCase();
        if (!tagIndex.has(key)) tagIndex.set(key, { display: t, ids: [] });
        tagIndex.get(key).ids.push(lNodeId);
      }
    }

    // Tag hub nodes (for tags used across memories)
    if (includeTags) {
      for (const [key, entry] of tagIndex.entries()) {
        if (entry.ids.length < 1) continue;
        const tagNodeId = `tag:${ws.id}:${key}`;
        addNode({
          id: tagNodeId,
          type: 'tag',
          label: `#${entry.display}`,
          subtitle: `${entry.ids.length} memories`,
          workspaceId: ws.id,
          workspaceSlug: ws.slug,
          weight: 0.9 + Math.min(entry.ids.length, 8) * 0.15,
          meta: { tag: entry.display, count: entry.ids.length },
        });
        for (const memId of entry.ids) {
          addEdge({
            source: memId,
            target: tagNodeId,
            type: 'tagged',
            label: entry.display,
          });
        }
      }
    }

    // Shared-file edges between memories
    for (const entry of fileIndex.values()) {
      const list = entry.ids.slice(0, 10);
      for (let i = 0; i < list.length; i++) {
        for (let j = i + 1; j < list.length; j++) {
          addEdge({
            source: list[i],
            target: list[j],
            type: 'shared_file',
            label: entry.display,
          });
        }
      }
    }

    // Explicit links (replaces, relates_to, derived_from, depends_on)
    const linkRows = db
      .prepare('SELECT * FROM learning_links WHERE workspace_id = ?')
      .all(ws.id);
    for (const link of linkRows) {
      addEdge({
        id: link.id,
        source: `mem:${link.from_id}`,
        target: `mem:${link.to_id}`,
        type: link.relation,
        label: link.relation.replace('_', ' '),
        explicit: true,
      });
    }
  }

  // Compute node degree for sizing/stats
  const degree = new Map();
  for (const e of edges) {
    degree.set(e.source, (degree.get(e.source) || 0) + 1);
    degree.set(e.target, (degree.get(e.target) || 0) + 1);
  }
  for (const n of nodes) {
    n.degree = degree.get(n.id) || 0;
  }

  return {
    nodes,
    edges,
    stats: {
      nodeCount: nodes.length,
      edgeCount: edges.length,
      byType: nodes.reduce((acc, n) => {
        acc[n.type] = (acc[n.type] || 0) + 1;
        return acc;
      }, {}),
    },
  };
}

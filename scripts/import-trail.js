#!/usr/bin/env node
/**
 * Import existing .trail/learnings/*.md files into Trail Hub.
 *
 * Works in two modes:
 *   1. Remote HTTP mode (run from any dev computer):
 *      node scripts/import-trail.js --scan /opt --url https://trail.aldervall.se --token trl_...
 *
 *   2. Direct SQLite mode (run on the server hosting Trail Hub):
 *      node scripts/import-trail.js --scan /opt --db /opt/trail/data/trail.db
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { openDatabase, defaultBrand, nowIso, slugify } from '../src/db.js';
import { createLearning, listLearnings } from '../src/memory.js';
import { uniqueSlug } from '../src/auth.js';
import { randomUUID } from 'node:crypto';

export function parseTrailMarkdown(raw, filename = '') {
  const text = String(raw || '').replace(/\r\n/g, '\n');
  let front = {};
  let body = text.trim();

  if (text.startsWith('---\n')) {
    // The added newline also matches a closing --- at the very end of the file.
    const end = `${text}\n`.indexOf('\n---\n', 4);
    if (end !== -1) {
      const yamlBlock = text.slice(4, end);
      body = text.slice(end + 5).trim();
      front = parseSimpleYaml(yamlBlock);
    }
  }

  const title =
    String(front.title || '').trim() ||
    filename.replace(/^\d{4}-\d{2}-\d{2}-/, '').replace(/\.md$/i, '').replace(/-/g, ' ');

  const files = Array.isArray(front.touches) ? front.touches : [];
  const tags = [];
  if (Array.isArray(front.tags)) tags.push(...front.tags);
  if (front.scope && front.scope !== 'repo') tags.push(String(front.scope));
  if (front.branch) {
    const seg = String(front.branch).split('/')[0];
    if (seg && seg !== 'main' && seg !== 'master') tags.push(seg);
  }
  if (front.kind && front.kind !== 'learning' && front.kind !== 'decision') {
    tags.push(String(front.kind));
  }

  const alwaysFollow =
    front.always_follow === true ||
    front.always_follow === 'true' ||
    front.kind === 'guardrail' ||
    front.kind === 'rule';

  const kind =
    front.kind === 'skill' ? 'skill' : alwaysFollow ? 'rule' : 'learning';

  return {
    title,
    body: body || title,
    kind,
    author: String(front.author || 'Niklas').trim(),
    files,
    tags: [...new Set(tags.map((t) => String(t).trim()).filter(Boolean))],
    always_follow: alwaysFollow,
    status: front.status === 'superseded' || front.status === 'archived' ? front.status : 'active',
    date: front.date || '',
    sourceId: front.id || '',
  };
}

function parseSimpleYaml(yaml) {
  const out = {};
  let currentListKey = null;
  for (const rawLine of yaml.split('\n')) {
    const line = rawLine.trimEnd();
    if (!line.trim() || line.trim().startsWith('#')) continue;

    const listMatch = line.match(/^\s+-\s+(.+)$/);
    if (listMatch && currentListKey) {
      out[currentListKey].push(unquote(listMatch[1].trim()));
      continue;
    }

    const kvMatch = line.match(/^([a-zA-Z0-9_-]+):\s*(.*)$/);
    if (!kvMatch) continue;
    const [, key, rest] = kvMatch;
    if (!rest.trim()) {
      out[key] = [];
      currentListKey = key;
    } else {
      currentListKey = null;
      const val = unquote(rest.trim());
      if (val === 'true') out[key] = true;
      else if (val === 'false') out[key] = false;
      else if (val.startsWith('[') && val.endsWith(']')) {
        out[key] = val
          .slice(1, -1)
          .split(',')
          .map((s) => unquote(s.trim()))
          .filter(Boolean);
      } else {
        out[key] = val;
      }
    }
  }
  return out;
}

function unquote(s) {
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1);
  }
  return s;
}

export function discoverTrailRepos(scanPaths, maxDepth = 3) {
  const repos = new Map();

  function walk(dir, depth) {
    if (depth > maxDepth || !existsSync(dir)) return;
    let stat;
    try {
      stat = statSync(dir);
    } catch {
      return;
    }
    if (!stat.isDirectory()) return;

    const learningsDir = join(dir, '.trail', 'learnings');
    if (existsSync(learningsDir) && statSync(learningsDir).isDirectory()) {
      const files = readdirSync(learningsDir)
        .filter((f) => f.endsWith('.md'))
        .sort()
        .map((f) => join(learningsDir, f));
      if (files.length) {
        const repoName = basename(dir);
        repos.set(resolve(dir), { repoName, repoPath: resolve(dir), files });
      }
      return;
    }

    let entries = [];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of entries) {
      if (name === 'node_modules' || name === '.git' || name === 'data' || name.startsWith('.')) {
        continue;
      }
      walk(join(dir, name), depth + 1);
    }
  }

  for (const p of scanPaths) {
    walk(resolve(p), 0);
  }
  return [...repos.values()];
}

function prettyName(slug) {
  return slug
    .split(/[-_]+/)
    .filter(Boolean)
    .map((w) => w[0].toUpperCase() + w.slice(1))
    .join(' ');
}

export function importIntoDatabase(db, discovered, { workspaceOverride = null } = {}) {
  const admin =
    db.prepare("SELECT * FROM users WHERE role = 'admin' ORDER BY created_at ASC LIMIT 1").get() ||
    db.prepare('SELECT * FROM users ORDER BY created_at ASC LIMIT 1').get();
  if (!admin) throw new Error('Database has no users yet. Sign in once before importing.');

  const team = db.prepare('SELECT * FROM teams ORDER BY created_at ASC LIMIT 1').get();
  if (!team) throw new Error('Database has no teams yet.');

  const summary = { workspacesCreated: 0, imported: 0, skipped: 0, failed: [], repos: [] };

  for (const repo of discovered) {
    const wsSlugWanted = slugify(workspaceOverride || repo.repoName);
    let ws = db.prepare('SELECT * FROM workspaces WHERE slug = ?').get(wsSlugWanted);
    if (!ws) {
      const id = randomUUID();
      const slug = uniqueSlug(db, 'workspaces', wsSlugWanted);
      const ts = nowIso();
      const name = prettyName(workspaceOverride || repo.repoName);
      db.prepare(
        'INSERT INTO workspaces (id, team_id, slug, name, description, repos_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      ).run(
        id,
        team.id,
        slug,
        name,
        `Imported from ${repo.repoPath}`,
        JSON.stringify([repo.repoName]),
        ts,
        ts,
      );
      const brand = defaultBrand(id);
      db.prepare(
        'INSERT INTO brands (workspace_id, website, tagline, logo_url, colors_json, fonts_json, voice_json, off_brand_json, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ).run(
        id,
        brand.website,
        brand.tagline,
        brand.logo_url,
        JSON.stringify(brand.colors),
        JSON.stringify(brand.fonts),
        JSON.stringify(brand.voice),
        JSON.stringify(brand.off_brand),
        ts,
      );
      ws = db.prepare('SELECT * FROM workspaces WHERE id = ?').get(id);
      summary.workspacesCreated++;
    }

    const existing = listLearnings(db, ws.id, { status: 'all' });
    const existingTitles = new Set(existing.map((l) => l.title.trim().toLowerCase()));

    let repoImported = 0;
    let repoSkipped = 0;
    for (const filePath of repo.files) {
      const parsed = readLearningFile(filePath, summary);
      if (!parsed) continue;
      if (existingTitles.has(parsed.title.trim().toLowerCase())) {
        repoSkipped++;
        summary.skipped++;
        continue;
      }
      let saved;
      try {
        saved = createLearning(
          db,
          ws.id,
          { id: admin.id, display_name: parsed.author || admin.display_name },
          {
            title: parsed.title,
            body: parsed.body,
            kind: parsed.kind,
            repo: repo.repoName,
            files: parsed.files,
            tags: parsed.tags,
            always_follow: parsed.always_follow,
          },
        );
      } catch (err) {
        recordFailure(filePath, err, summary);
        continue;
      }
      // createLearning only saves active or held items, so set a retired status afterwards.
      if (parsed.status !== 'active') {
        db.prepare('UPDATE learnings SET status = ? WHERE id = ?').run(parsed.status, saved.id);
      }
      existingTitles.add(parsed.title.trim().toLowerCase());
      repoImported++;
      summary.imported++;
    }

    summary.repos.push({
      repo: repo.repoName,
      workspace: ws.slug,
      imported: repoImported,
      skipped: repoSkipped,
    });
  }

  return summary;
}

/** Records a file that could not be imported, so the import can go on without it. */
function recordFailure(filePath, err, summary) {
  summary.failed.push({ file: filePath, error: String(err?.message || err) });
  console.error(`  ! skipped ${filePath}: ${err?.message || err}`);
}

/**
 * Reads and parses one learning file. A file that cannot be read (permissions,
 * a file removed mid-import) is recorded in `summary.failed` and skipped, so one
 * bad file does not abort the whole import.
 */
function readLearningFile(filePath, summary) {
  try {
    return parseTrailMarkdown(readFileSync(filePath, 'utf8'), basename(filePath));
  } catch (err) {
    recordFailure(filePath, err, summary);
    return null;
  }
}

export async function importViaHttp(baseUrl, token, discovered, { workspaceOverride = null } = {}) {
  const cleanUrl = baseUrl.replace(/\/+$/, '');
  const headers = {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
  };

  async function api(path, method = 'GET', body = null) {
    const r = await fetch(`${cleanUrl}${path}`, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`${method} ${path} failed (${r.status}): ${data.error || ''}`);
    return data;
  }

  const { workspaces } = await api('/api/v1/workspaces');
  const wsBySlug = new Map(workspaces.map((w) => [w.slug, w]));
  const summary = { workspacesCreated: 0, imported: 0, skipped: 0, failed: [], repos: [] };

  for (const repo of discovered) {
    const wsSlugWanted = slugify(workspaceOverride || repo.repoName);
    let ws = wsBySlug.get(wsSlugWanted);
    if (!ws) {
      const created = await api('/api/v1/workspaces', 'POST', {
        name: prettyName(workspaceOverride || repo.repoName),
        slug: wsSlugWanted,
        description: `Imported from ${repo.repoPath}`,
        repos: [repo.repoName],
      });
      ws = created.workspace;
      wsBySlug.set(ws.slug, ws);
      summary.workspacesCreated++;
    }

    const { learnings } = await api(`/api/v1/workspaces/${encodeURIComponent(ws.slug)}/learnings?status=all`);
    const existingTitles = new Set(learnings.map((l) => l.title.trim().toLowerCase()));

    let repoImported = 0;
    let repoSkipped = 0;
    for (const filePath of repo.files) {
      const parsed = readLearningFile(filePath, summary);
      if (!parsed) continue;
      if (existingTitles.has(parsed.title.trim().toLowerCase())) {
        repoSkipped++;
        summary.skipped++;
        continue;
      }
      try {
        await api(`/api/v1/workspaces/${encodeURIComponent(ws.slug)}/learnings`, 'POST', {
          title: parsed.title,
          body: parsed.body,
          kind: parsed.kind,
          repo: repo.repoName,
          files: parsed.files,
          tags: parsed.tags,
          always_follow: parsed.always_follow,
        });
      } catch (err) {
        recordFailure(filePath, err, summary);
        continue;
      }
      existingTitles.add(parsed.title.trim().toLowerCase());
      repoImported++;
      summary.imported++;
    }

    summary.repos.push({
      repo: repo.repoName,
      workspace: ws.slug,
      imported: repoImported,
      skipped: repoSkipped,
    });
  }

  return summary;
}

function parseArgs(argv) {
  const args = { scan: [], db: '', url: '', token: '', workspace: '' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--scan' && argv[i + 1]) args.scan.push(argv[++i]);
    else if (a === '--db' && argv[i + 1]) args.db = argv[++i];
    else if (a === '--url' && argv[i + 1]) args.url = argv[++i];
    else if (a === '--token' && argv[i + 1]) args.token = argv[++i];
    else if (a === '--workspace' && argv[i + 1]) args.workspace = argv[++i];
  }
  if (!args.scan.length) args.scan.push(process.cwd());
  return args;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(new URL(import.meta.url).pathname);
if (isMain) {
  const args = parseArgs(process.argv.slice(2));
  const discovered = discoverTrailRepos(args.scan);
  if (!discovered.length) {
    console.log(`No .trail/learnings/*.md files found under: ${args.scan.join(', ')}`);
    process.exit(0);
  }
  console.log(
    `Found ${discovered.length} repo(s): ${discovered.map((r) => `${r.repoName} (${r.files.length} files)`).join(', ')}`,
  );

  if (args.db) {
    const db = openDatabase(resolve(args.db));
    try {
      const res = importIntoDatabase(db, discovered, { workspaceOverride: args.workspace || null });
      console.log(JSON.stringify(res, null, 2));
    } finally {
      db.close();
    }
  } else if (args.url && args.token) {
    const res = await importViaHttp(args.url, args.token, discovered, {
      workspaceOverride: args.workspace || null,
    });
    console.log(JSON.stringify(res, null, 2));
  } else {
    console.error(
      'Usage:\n  node scripts/import-trail.js --scan /opt --db /opt/trail/data/trail.db\n  node scripts/import-trail.js --scan /opt --url https://trail.aldervall.se --token trl_...',
    );
    process.exit(1);
  }
}

import { randomUUID } from 'node:crypto';
import {
  authenticateRequest,
  findAccessibleWorkspace,
  getAccessibleWorkspaces,
  logActivity,
} from './auth.js';
import { serializeWorkspace } from './db.js';
import {
  createLearning,
  getTeamOverview,
  incrementReuse,
  listLearnings,
  repoIdentity,
  repoNodeIdFor,
  updateLearning,
} from './memory.js';
import { checkDiffAgainstMemories } from './memory-guard.js';
import { rankLearningsSemantic } from './embeddings.js';
import { createDeck, ensurePreparedDeck, getBrand, getDeck, listDecks, listMediaAssets, updateDeck } from './slides.js';
import { readJsonBody, sendJson } from './http-utils.js';

export const PROTOCOL_VERSION = '2025-06-18';
const SERVER_INFO = { name: 'trail-hub', version: '0.1.0' };

const TOOLS = [
  {
    name: 'list_workspaces',
    description:
      'List all team workspaces accessible to your account and show which workspace is currently active.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'switch_workspace',
    description:
      'Switch the active workspace for subsequent memory, brand, and slide tool calls.',
    inputSchema: {
      type: 'object',
      properties: {
        workspace: { type: 'string', description: 'Workspace slug, id, or name.' },
      },
      required: ['workspace'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_context',
    description:
      'Retrieve your team learnings, personal learnings, always-follow rules, and skills that bear on a task or files. Call before drafting, coding, or deciding anything.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Task or topic in a few words.' },
        repo: { type: 'string', description: 'Optional repository name to prioritize.' },
        files: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional file paths you are about to read or edit.',
        },
        workspace: { type: 'string', description: 'Optional workspace slug override.' },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'search_learnings',
    description: 'Search saved learnings, rules, and skills by keyword, repo, scope, or tag.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search query.' },
        repo: { type: 'string', description: 'Optional repository filter.' },
        tag: { type: 'string', description: 'Optional tag filter.' },
        scope: { type: 'string', enum: ['team', 'repo', 'personal', 'all'] },
        kind: { type: 'string', enum: ['learning', 'rule', 'skill', 'all'] },
        workspace: { type: 'string', description: 'Optional workspace slug override.' },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'save_learning',
    description:
      'Save a new learning, always-follow rule, or reusable skill. Automatically checks for secrets, status-diary notes, and duplicates.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Short descriptive title.' },
        body: { type: 'string', description: 'Markdown body explaining what and why (or steps for a skill).' },
        kind: { type: 'string', enum: ['learning', 'rule', 'skill'], description: 'Defaults to learning.' },
        scope: {
          type: 'string',
          enum: ['team', 'repo', 'personal'],
          description: 'team/repo is shared with teammates; personal stays private to your account.',
        },
        description: { type: 'string', description: 'For a skill: when to use it.' },
        repo: { type: 'string', description: 'Optional repo name.' },
        files: { type: 'array', items: { type: 'string' }, description: 'Touched file paths or symbols.' },
        tags: { type: 'array', items: { type: 'string' }, description: 'Topic tags.' },
        always_follow: { type: 'boolean', description: 'True when this rule must always be followed.' },
        replaces_id: { type: 'string', description: 'Optional ID of an older learning this supersedes.' },
        force: { type: 'boolean', description: 'Bypass duplicate/status quality gate (secrets are still blocked).' },
        workspace: { type: 'string', description: 'Optional workspace slug override.' },
      },
      required: ['title', 'body'],
      additionalProperties: false,
    },
  },
  {
    name: 'check_diff',
    description:
      'Check a git diff or changed file list against live team & personal learnings and always-follow guardrails before committing or opening a PR.',
    inputSchema: {
      type: 'object',
      properties: {
        diff: { type: 'string', description: 'Unified git diff text.' },
        files: { type: 'array', items: { type: 'string' }, description: 'Changed file paths.' },
        repo: { type: 'string', description: 'Optional repository name.' },
        workspace: { type: 'string', description: 'Optional workspace slug override.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'team_overview',
    description:
      'See what the team recently learned, most-reused rules, and files with overlapping learnings across the workspace.',
    inputSchema: {
      type: 'object',
      properties: {
        workspace: { type: 'string', description: 'Optional workspace slug override.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'use_skill',
    description: 'Fetch a saved team skill by name so you can follow its steps.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Skill title or keyword.' },
        workspace: { type: 'string', description: 'Optional workspace slug override.' },
      },
      required: ['name'],
      additionalProperties: false,
    },
  },
  {
    name: 'edit_skill',
    description: 'Update an existing team skill’s description or steps.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Skill ID.' },
        title: { type: 'string' },
        description: { type: 'string' },
        body: { type: 'string' },
        tags: { type: 'array', items: { type: 'string' } },
        workspace: { type: 'string' },
      },
      required: ['id'],
      additionalProperties: false,
    },
  },
  {
    name: 'finish_skill',
    description: 'Record that a team skill was used and optionally note how it went.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Skill title or ID.' },
        notes: { type: 'string', description: 'Brief outcome note.' },
        workspace: { type: 'string' },
      },
      required: ['name'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_brand',
    description:
      'Return the workspace brand profile: website, tagline, logo URL, color palette, fonts, voice traits, and off-brand rules.',
    inputSchema: {
      type: 'object',
      properties: {
        workspace: { type: 'string', description: 'Optional workspace slug override.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'make_collateral',
    description:
      'Call before designing a marketing slide deck, pitch, or document. Returns the workspace brand kit, existing decks as references, and recorded deck feedback/fixes.',
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string', description: 'Type of collateral: deck, slides, pitch, one-pager, doc.' },
        task: { type: 'string', description: 'Who it is for and what it should achieve.' },
        workspace: { type: 'string', description: 'Optional workspace slug override.' },
      },
      required: ['kind'],
      additionalProperties: false,
    },
  },
  {
    name: 'save_deck',
    description:
      'Create or update a branded marketing slide deck directly in the workspace Slide Studio so it can be previewed, iterated, and exported.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Existing deck ID or slug to update; omit to create a new deck.' },
        title: { type: 'string', description: 'Deck title.' },
        subtitle: { type: 'string' },
        audience: { type: 'string' },
        notes: { type: 'string' },
        slides: {
          type: 'array',
          description:
            'Ordered slides using layouts: cover, bullets, two-col, metrics, quote, cta, image-split, image-full. Supports imageUrl, imageCaption, imageFit, and inline diagramSvg.',
          items: { type: 'object' },
        },
        workspace: { type: 'string' },
      },
      required: ['title'],
      additionalProperties: false,
    },
  },
];

export function createMcpHandler(db, config, liveHub = null, fetchImpl = fetch) {
  function collectRepoNodes(wsId, items = [], explicitRepo = '') {
    const repos = new Set();
    if (explicitRepo) repos.add(String(explicitRepo).trim());
    for (const item of items || []) {
      if (item?.repo) repos.add(String(item.repo).trim());
    }
    return [...new Set([...repos].filter((r) => repoIdentity(r)).map((r) => repoNodeIdFor(wsId, r)))];
  }

  function dedupeHits(list) {
    const seen = new Set();
    const out = [];
    for (const item of list || []) {
      if (!item?.id || seen.has(item.id)) continue;
      seen.add(item.id);
      out.push(item);
    }
    return out;
  }

  function emitLive(ws, user, payload) {
    if (!liveHub || !ws) return;
    try {
      liveHub.recordEvent({
        workspaceId: ws.id,
        workspaceSlug: ws.slug,
        workspaceName: ws.name,
        user,
        ...payload,
      });
    } catch {
      /* never fail an MCP call due to live visualization logging */
    }
  }
  // In-memory session map for Mcp-Session-Id -> active workspace id
  const sessionState = new Map();

  function resolveWorkspace(user, auth, urlWorkspace, argWorkspace, sessionId) {
    const requested = argWorkspace || urlWorkspace;
    if (requested) {
      const found = findAccessibleWorkspace(db, user, requested);
      if (found) return serializeWorkspace(found);
      const all = getAccessibleWorkspaces(db, user);
      const byName = all.find(
        (w) => w.name.toLowerCase() === String(requested).trim().toLowerCase(),
      );
      // Never fall back to another workspace than the one the caller named.
      return byName ? serializeWorkspace(byName) : null;
    }

    if (sessionId && sessionState.has(sessionId)) {
      const found = findAccessibleWorkspace(db, user, sessionState.get(sessionId));
      if (found) return serializeWorkspace(found);
    }

    if (auth.defaultWorkspaceId) {
      const found = findAccessibleWorkspace(db, user, auth.defaultWorkspaceId);
      if (found) return serializeWorkspace(found);
    }

    const all = getAccessibleWorkspaces(db, user);
    return all.length ? serializeWorkspace(all[0]) : null;
  }

  function buildInstructions(ws, viewerUserId = null) {
    if (!ws) {
      return `Connected to Trail Hub (${config.publicUrl}). Create a workspace to start storing team memories, brand kits, and marketing slides.`;
    }
    const items = listLearnings(db, ws.id, { status: 'active', viewerUserId });
    const rules = items.filter((l) => l.always_follow);
    const skills = items.filter((l) => l.kind === 'skill').slice(0, 6);
    const brand = getBrand(db, ws.id);

    const lines = [
      `Trail Hub workspace: "${ws.name}" (${ws.slug}) at ${config.publicUrl}.`,
      `Active memories: ${items.length} (${rules.length} always-follow rules, ${skills.length} skills).`,
    ];
    if (brand.website) {
      lines.push(`Brand website: ${brand.website}. Call get_brand or make_collateral before designing slides or marketing collateral.`);
    }
    if (rules.length) {
      lines.push('', 'Always follow these rules:');
      for (const r of rules.slice(0, 10)) {
        lines.push(`- ${r.title}${r.repo ? ` [${r.repo}]` : ''}`);
      }
    }
    if (skills.length) {
      lines.push('', 'Available team skills (call use_skill before running):');
      for (const s of skills) {
        lines.push(`- ${s.title}${s.description ? `: ${s.description}` : ''}`);
      }
    }
    lines.push(
      '',
      'Call get_context before drafting, coding, or making project decisions. Offer to call save_learning when a durable team decision or fix emerges.',
    );
    return lines.join('\n');
  }

  function toolResult(payload) {
    return {
      content: [
        {
          type: 'text',
          text: typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2),
        },
      ],
    };
  }

  function toolError(message) {
    return {
      isError: true,
      content: [{ type: 'text', text: message }],
    };
  }

  async function executeTool(name, args, { user, auth, urlWorkspace, sessionId }) {
    const a = args || {};
    const ws = resolveWorkspace(user, auth, urlWorkspace, a.workspace, sessionId);

    if (name === 'list_workspaces') {
      const list = getAccessibleWorkspaces(db, user).map(serializeWorkspace);
      return toolResult({
        active_workspace: ws ? { id: ws.id, slug: ws.slug, name: ws.name } : null,
        workspaces: list.map((w) => ({
          id: w.id,
          slug: w.slug,
          name: w.name,
          team: w.team_name,
          repos: w.repos,
          description: w.description,
        })),
      });
    }

    if (name === 'switch_workspace') {
      const target = resolveWorkspace(user, auth, null, a.workspace, null);
      if (!target) {
        return toolError(`Workspace "${a.workspace}" not found or not accessible.`);
      }
      if (sessionId) {
        sessionState.set(sessionId, target.id);
      }
      if (auth.tokenId) {
        db.prepare('UPDATE api_tokens SET default_workspace_id = ? WHERE id = ?').run(
          target.id,
          auth.tokenId,
        );
      }
      return toolResult({
        switched_to: { id: target.id, slug: target.slug, name: target.name },
        url: `${config.publicUrl}/#w=${target.slug}`,
      });
    }

    if (!ws) {
      const requested = a.workspace || urlWorkspace;
      return toolError(
        requested
          ? `Workspace "${requested}" not found or not accessible.`
          : 'No accessible workspace found. Create a workspace in the Trail Hub web UI first.',
      );
    }

    if (name === 'get_context') {
      const all = listLearnings(db, ws.id, { status: 'active', viewerUserId: user.id });
      const matches = await rankLearningsSemantic(all, a.query || '', {
        db,
        config,
        workspaceId: ws.id,
        repo: a.repo || '',
        files: a.files || [],
        limit: 15,
        fetchImpl,
      });
      const alwaysFollow = all.filter((l) => l.always_follow);
      const skills = matches.filter((l) => l.kind === 'skill');
      const learnings = matches.filter((l) => l.kind !== 'skill');
      incrementReuse(
        db,
        matches.map((m) => m.id),
      );
      emitLive(ws, user, {
        tool: 'get_context',
        query: a.query || '',
        repo: a.repo || matches.find((m) => m.repo)?.repo || '',
        nodeIds: [
          `ws:${ws.id}`,
          ...collectRepoNodes(ws.id, [...alwaysFollow, ...matches], a.repo || ''),
          ...alwaysFollow.map((r) => `mem:${r.id}`),
          ...matches.map((m) => `mem:${m.id}`),
        ],
        summary: `Context "${a.query || ''}" -> ${alwaysFollow.length} rules, ${matches.length} hits`,
        meta: {
          files: a.files || [],
          alwaysFollowCount: alwaysFollow.length,
          matchedCount: matches.length,
          skillCount: skills.length,
          hits: dedupeHits([
            ...alwaysFollow.slice(0, 5).map((r) => ({ id: `mem:${r.id}`, title: r.title, type: 'rule' })),
            ...matches.slice(0, 10).map((m) => ({
              id: `mem:${m.id}`,
              title: m.title,
              type: m.kind === 'skill' ? 'skill' : m.always_follow ? 'rule' : 'learning',
            })),
          ]).slice(0, 10),
        },
      });
      return toolResult({
        workspace: { slug: ws.slug, name: ws.name, url: `${config.publicUrl}/#w=${ws.slug}` },
        always_follow_rules: alwaysFollow.map((r) => ({
          id: r.id,
          title: r.title,
          body: r.body,
          scope: r.scope,
          repo: r.repo,
          tags: r.tags,
        })),
        learnings: learnings.map((l) => ({
          id: l.id,
          title: l.title,
          body: l.body,
          scope: l.scope,
          repo: l.repo,
          files: l.files,
          tags: l.tags,
          always_follow: l.always_follow,
          author: l.author_name,
          reuse_count: l.reuse_count + 1,
        })),
        skills: skills.map((s) => ({
          id: s.id,
          title: s.title,
          description: s.description,
          reuse_count: s.reuse_count + 1,
        })),
      });
    }

    if (name === 'search_learnings') {
      const candidates = listLearnings(db, ws.id, {
        repo: a.repo || undefined,
        tag: a.tag || undefined,
        scope: a.scope || undefined,
        kind: a.kind || undefined,
        status: 'active',
        viewerUserId: user.id,
      });
      const results = a.query
        ? await rankLearningsSemantic(candidates, a.query, {
            db,
            config,
            workspaceId: ws.id,
            repo: a.repo || '',
            limit: candidates.length,
            fetchImpl,
          })
        : candidates;
      emitLive(ws, user, {
        tool: 'search_learnings',
        query: a.query || a.tag || '',
        repo: a.repo || results.find((r) => r.repo)?.repo || '',
        nodeIds: [
          `ws:${ws.id}`,
          ...collectRepoNodes(ws.id, results.slice(0, 15), a.repo || ''),
          ...results.slice(0, 15).map((r) => `mem:${r.id}`),
        ],
        summary: `Search "${a.query || a.tag || 'all'}" -> ${results.length} hits`,
        meta: {
          matchedCount: results.length,
          hits: results.slice(0, 8).map((r) => ({
            id: `mem:${r.id}`,
            title: r.title,
            type: r.kind === 'skill' ? 'skill' : r.always_follow ? 'rule' : 'learning',
          })),
        },
      });
      return toolResult({
        workspace: ws.slug,
        count: results.length,
        results,
      });
    }

    if (name === 'check_diff') {
      const all = listLearnings(db, ws.id, { status: 'active', viewerUserId: user.id });
      const result = checkDiffAgainstMemories({
        diff: a.diff || '',
        files: a.files || [],
        repo: a.repo || '',
        learnings: all,
      });
      const findingItems = (result.findings || [])
        .map((f) => all.find((l) => l.id === f.learning_id))
        .filter(Boolean);
      emitLive(ws, user, {
        tool: 'check_diff',
        query: (result.changed_files || a.files || []).slice(0, 4).join(', ') || 'git diff',
        repo: a.repo || findingItems.find((m) => m.repo)?.repo || '',
        nodeIds: [
          `ws:${ws.id}`,
          ...collectRepoNodes(ws.id, findingItems, a.repo || ''),
          ...(result.findings || []).map((f) => `mem:${f.learning_id}`),
        ],
        summary: result.passed
          ? `Diff check passed (${result.findings.length} notes)`
          : `Diff check flagged ${result.conflicts.length} conflict(s)`,
        meta: {
          files: result.changed_files || a.files || [],
          passed: result.passed,
          conflicts: result.conflicts.length,
          leads: result.leads.length,
          follows: result.follows.length,
          hits: (result.findings || []).slice(0, 8).map((f) => ({
            id: `mem:${f.learning_id}`,
            title: f.title,
            type: f.always_follow ? 'rule' : f.kind || 'learning',
            severity: f.severity,
          })),
        },
      });
      return toolResult({
        workspace: ws.slug,
        ...result,
      });
    }

    if (name === 'team_overview') {
      const overview = getTeamOverview(db, ws.id, user.id);
      emitLive(ws, user, {
        tool: 'team_overview',
        query: ws.name,
        nodeIds: [`ws:${ws.id}`],
        summary: `Inspected team overview (${overview.active_count || 0} active memories)`,
        meta: {},
      });
      return toolResult({
        workspace: ws.slug,
        ...overview,
      });
    }

    if (name === 'save_learning') {
      try {
        const saved = createLearning(db, ws.id, user, a);
        emitLive(ws, user, {
          tool: 'save_learning',
          query: saved.title,
          repo: saved.repo || '',
          nodeIds: [
            `ws:${ws.id}`,
            ...(repoIdentity(saved.repo) ? [repoNodeIdFor(ws.id, saved.repo)] : []),
            ...(saved.replaces_id ? [`mem:${saved.replaces_id}`] : []),
            `mem:${saved.id}`,
          ],
          summary: `Saved ${saved.always_follow ? 'rule' : saved.kind}: "${saved.title}"`,
          meta: {
            graphChanged: true,
            kind: saved.kind,
            always_follow: saved.always_follow,
            hits: [
              {
                id: `mem:${saved.id}`,
                title: saved.title,
                type: saved.kind === 'skill' ? 'skill' : saved.always_follow ? 'rule' : 'learning',
              },
            ],
          },
        });
        return toolResult({
          saved,
          url: `${config.publicUrl}/#w=${ws.slug}&tab=memories&id=${saved.id}`,
        });
      } catch (err) {
        return toolError(err.message || 'Could not save learning');
      }
    }

    if (name === 'use_skill') {
      const skills = listLearnings(db, ws.id, { kind: 'skill', status: 'active', viewerUserId: user.id });
      const needle = String(a.name || '').trim().toLowerCase();
      const match =
        skills.find((s) => s.id === a.name || s.title.toLowerCase() === needle) ||
        skills.find((s) => s.title.toLowerCase().includes(needle));
      if (!match) {
        return toolError(
          `Skill "${a.name}" not found in workspace "${ws.slug}". Available: ${skills.map((s) => s.title).join(', ') || 'none'}.`,
        );
      }
      incrementReuse(db, [match.id]);
      emitLive(ws, user, {
        tool: 'use_skill',
        query: match.title,
        repo: match.repo || '',
        nodeIds: [`ws:${ws.id}`, `mem:${match.id}`],
        summary: `Activated skill "${match.title}"`,
        meta: {
          hits: [{ id: `mem:${match.id}`, title: match.title, type: 'skill' }],
        },
      });
      return toolResult({
        skill: match,
        url: `${config.publicUrl}/#w=${ws.slug}&tab=memories&id=${match.id}`,
      });
    }

    if (name === 'edit_skill') {
      const updated = updateLearning(db, ws.id, a.id, user, { ...a, kind: 'skill' });
      if (!updated) return toolError(`Skill "${a.id}" not found in workspace "${ws.slug}".`);
      emitLive(ws, user, {
        tool: 'edit_skill',
        query: updated.title,
        repo: updated.repo || '',
        nodeIds: [`ws:${ws.id}`, `mem:${updated.id}`],
        summary: `Updated skill "${updated.title}"`,
        meta: {
          graphChanged: true,
          hits: [{ id: `mem:${updated.id}`, title: updated.title, type: 'skill' }],
        },
      });
      return toolResult({ skill: updated });
    }

    if (name === 'finish_skill') {
      const skills = listLearnings(db, ws.id, { kind: 'skill', status: 'active', viewerUserId: user.id });
      const needle = String(a.name || '').trim().toLowerCase();
      const match =
        skills.find((s) => s.id === a.name || s.title.toLowerCase() === needle) ||
        skills.find((s) => s.title.toLowerCase().includes(needle));
      if (match) {
        incrementReuse(db, [match.id]);
      }
      logActivity(db, {
        workspaceId: ws.id,
        userId: user.id,
        kind: 'skill_finished',
        targetId: match?.id || '',
        summary: `Completed skill "${match?.title || a.name}"${a.notes ? `: ${a.notes}` : ''}`,
      });
      emitLive(ws, user, {
        tool: 'finish_skill',
        query: match?.title || a.name || '',
        nodeIds: [`ws:${ws.id}`, ...(match ? [`mem:${match.id}`] : [])],
        summary: `Completed skill "${match?.title || a.name}"`,
        meta: {
          hits: match ? [{ id: `mem:${match.id}`, title: match.title, type: 'skill' }] : [],
        },
      });
      return toolResult({ ok: true, skill: match?.title || a.name });
    }

    if (name === 'get_brand') {
      const brand = getBrand(db, ws.id);
      emitLive(ws, user, {
        tool: 'get_brand',
        query: brand.website || ws.name,
        nodeIds: [`ws:${ws.id}`, `brand:${ws.id}`],
        summary: `Fetched brand kit for ${ws.name}`,
        meta: {
          hits: [{ id: `brand:${ws.id}`, title: `${ws.name} Brand`, type: 'brand' }],
        },
      });
      return toolResult({
        workspace: { slug: ws.slug, name: ws.name },
        brand: {
          ...brand,
          logo_full_url: brand.logo_url
            ? brand.logo_url.startsWith('http')
              ? brand.logo_url
              : `${config.publicUrl}${brand.logo_url}`
            : '',
        },
        studio_url: `${config.publicUrl}/#w=${ws.slug}&tab=brand`,
      });
    }

    if (name === 'make_collateral') {
      const brand = getBrand(db, ws.id);
      const media = listMediaAssets(db, ws.id);
      ensurePreparedDeck(db, ws, user);
      const decks = listDecks(db, ws.id);
      const brandRules = listLearnings(db, ws.id, { status: 'active' }).filter(
        (l) => l.always_follow || l.tags.some((t) => t.toLowerCase().includes('brand')),
      );
      const pastFixes = decks.flatMap((d) =>
        (d.feedback || []).map((f) => ({
          deck: d.title,
          note: f.text,
          resolved: f.resolved,
        })),
      );
      emitLive(ws, user, {
        tool: 'make_collateral',
        query: a.task || a.kind || 'collateral',
        nodeIds: [`ws:${ws.id}`, `brand:${ws.id}`, ...brandRules.map((r) => `mem:${r.id}`)],
        summary: `Prepared ${a.kind || 'collateral'} context (${brandRules.length} brand rules)`,
        meta: {
          hits: [
            { id: `brand:${ws.id}`, title: `${ws.name} Brand`, type: 'brand' },
            ...brandRules.slice(0, 6).map((r) => ({ id: `mem:${r.id}`, title: r.title, type: 'rule' })),
          ],
        },
      });
      return toolResult({
        workspace: { slug: ws.slug, name: ws.name },
        requested_kind: a.kind,
        task: a.task || '',
        brand,
        media_assets: media.map((m) => ({ id: m.id, label: m.label, url: m.url })),
        brand_rules: brandRules.map((r) => ({ title: r.title, body: r.body, always_follow: r.always_follow })),
        sample_decks: decks.slice(0, 5).map((d) => ({
          id: d.id,
          slug: d.slug,
          title: d.title,
          audience: d.audience,
          slide_count: d.slides.length,
          slides: d.slides,
          export_url: `${config.publicUrl}/api/v1/workspaces/${ws.slug}/decks/${d.slug}/export.html`,
        })),
        past_deck_feedback: pastFixes,
        hint: 'Use save_deck to publish or update a branded slide deck directly in the Slide Studio.',
      });
    }

    if (name === 'save_deck') {
      let deck;
      if (a.id && getDeck(db, ws.id, a.id)) {
        deck = updateDeck(db, ws.id, a.id, user, a);
      } else {
        deck = createDeck(db, ws.id, user, a);
      }
      emitLive(ws, user, {
        tool: 'save_deck',
        query: deck.title,
        nodeIds: [`ws:${ws.id}`, `brand:${ws.id}`, `deck:${deck.id}`],
        summary: `Saved deck "${deck.title}" (${deck.slides.length} slides)`,
        meta: {
          graphChanged: true,
          hits: [{ id: `deck:${deck.id}`, title: deck.title, type: 'deck' }],
        },
      });
      return toolResult({
        deck,
        studio_url: `${config.publicUrl}/#w=${ws.slug}&tab=slides&deck=${deck.slug}`,
        export_html_url: `${config.publicUrl}/api/v1/workspaces/${ws.slug}/decks/${deck.slug}/export.html`,
      });
    }

    return toolError(`Unknown tool: ${name}`);
  }

  return async function handleMcpRequest(req, res, url) {
    if (req.method === 'GET') {
      return sendJson(res, 200, {
        name: SERVER_INFO.name,
        version: SERVER_INFO.version,
        protocol: PROTOCOL_VERSION,
        transport: 'streamable-http',
        hint: 'Send JSON-RPC 2.0 POST requests with Authorization: Bearer <token>',
      });
    }

    if (req.method !== 'POST') {
      return sendJson(res, 405, { error: 'Method not allowed' });
    }

    const auth = authenticateRequest(db, req, config);
    if (!auth) {
      return sendJson(
        res,
        401,
        {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32001, message: 'Unauthorized: provide Authorization: Bearer <trl_token>' },
        },
        { 'WWW-Authenticate': 'Bearer realm="trail-hub"' },
      );
    }

    let body;
    try {
      body = await readJsonBody(req, config.maxBodyBytes);
    } catch (err) {
      return sendJson(res, err.status || 400, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: err.message },
      });
    }

    const urlWorkspace = url.searchParams.get('workspace') || null;
    const incomingSessionId = req.headers['mcp-session-id'] || null;
    const sessionId = incomingSessionId || randomUUID();
    const extraHeaders = { 'Mcp-Session-Id': sessionId };

    const handleSingle = async (msg) => {
      if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0') {
        return {
          jsonrpc: '2.0',
          id: msg?.id ?? null,
          error: { code: -32600, message: 'Invalid JSON-RPC 2.0 request' },
        };
      }
      const { id, method, params } = msg;

      // Notification (no id)
      if (id === undefined || id === null) {
        return null;
      }

      try {
        if (method === 'initialize') {
          const ws = resolveWorkspace(auth.user, auth, urlWorkspace, null, sessionId);
          if (ws) sessionState.set(sessionId, ws.id);
          return {
            jsonrpc: '2.0',
            id,
            result: {
              protocolVersion: PROTOCOL_VERSION,
              capabilities: {
                tools: { listChanged: false },
                prompts: { listChanged: false },
              },
              serverInfo: SERVER_INFO,
              instructions: buildInstructions(ws, auth.user.id),
            },
          };
        }

        if (method === 'ping') {
          return { jsonrpc: '2.0', id, result: {} };
        }

        if (method === 'tools/list') {
          return { jsonrpc: '2.0', id, result: { tools: TOOLS } };
        }

        if (method === 'tools/call') {
          const toolName = params?.name;
          const toolArgs = params?.arguments || {};
          const result = await executeTool(toolName, toolArgs, {
            user: auth.user,
            auth,
            urlWorkspace,
            sessionId,
          });
          return { jsonrpc: '2.0', id, result };
        }

        if (method === 'prompts/list') {
          const ws = resolveWorkspace(auth.user, auth, urlWorkspace, null, sessionId);
          const skills = ws ? listLearnings(db, ws.id, { kind: 'skill', status: 'active' }) : [];
          return {
            jsonrpc: '2.0',
            id,
            result: {
              prompts: skills.map((s) => ({
                name: s.id,
                description: `${s.title}${s.description ? ` — ${s.description}` : ''}`,
              })),
            },
          };
        }

        if (method === 'prompts/get') {
          const ws = resolveWorkspace(auth.user, auth, urlWorkspace, null, sessionId);
          const skills = ws ? listLearnings(db, ws.id, { kind: 'skill', status: 'active' }) : [];
          const found = skills.find(
            (s) => s.id === params?.name || s.title.toLowerCase() === String(params?.name || '').toLowerCase(),
          );
          if (!found) {
            return {
              jsonrpc: '2.0',
              id,
              error: { code: -32602, message: `Prompt/skill not found: ${params?.name}` },
            };
          }
          return {
            jsonrpc: '2.0',
            id,
            result: {
              description: found.description || found.title,
              messages: [
                {
                  role: 'user',
                  content: { type: 'text', text: `# ${found.title}\n\n${found.body}` },
                },
              ],
            },
          };
        }

        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: `Method not found: ${method}` },
        };
      } catch (err) {
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32603, message: err.message || 'Internal error' },
        };
      }
    };

    if (Array.isArray(body)) {
      const replies = (await Promise.all(body.map(handleSingle))).filter(Boolean);
      if (!replies.length) {
        res.writeHead(202, extraHeaders);
        return res.end();
      }
      return sendJson(res, 200, replies, extraHeaders);
    }

    const reply = await handleSingle(body);
    if (!reply) {
      res.writeHead(202, extraHeaders);
      return res.end();
    }
    return sendJson(res, 200, reply, extraHeaders);
  };
}

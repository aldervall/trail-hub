import { randomBytes, randomUUID } from 'node:crypto';
import { sha256 } from './auth.js';
import { nowIso, parseJson } from './db.js';
import { onLlmEvent } from './llm-trace.js';

const MAX_EVENTS_PER_WORKSPACE = 250;
// The AI's tool steps come by the dozen: they have their own, smaller room, so useful events stay.
const MAX_TOOL_STEPS_PER_WORKSPACE = 50;
const HELLO_EVENTS = 30;
const HELLO_TOOL_STEPS = 8;
const REPLAY_EVENTS = 50;
const HEARTBEAT_MS = 15_000;
const MAX_UNREAD_BYTES = 1024 * 1024; // a viewer this far behind is not reading any more
const LLM_ACTIVE_TTL_MS = 10 * 60 * 1000; // a call whose end never arrived stops showing after this
const PAIRING_TTL_MS = 5 * 60 * 1000;
const PAIRING_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export function serializeMemoryEvent(row) {
  if (!row) return null;
  return {
    id: row.id,
    workspace_id: row.workspace_id,
    workspace_slug: row.workspace_slug || '',
    workspace_name: row.workspace_name || '',
    user_id: row.user_id || null,
    actor_name: row.actor_name || 'Agent',
    tool: row.tool,
    query: row.query || '',
    repo: row.repo || '',
    node_ids: parseJson(row.node_ids_json, []),
    summary: row.summary || '',
    meta: parseJson(row.meta_json, {}),
    created_at: row.created_at,
  };
}

function generatePairCode() {
  const bytes = randomBytes(6);
  let raw = '';
  for (let i = 0; i < 6; i++) {
    raw += PAIRING_ALPHABET[bytes[i] % PAIRING_ALPHABET.length];
  }
  return `${raw.slice(0, 3)}-${raw.slice(3)}`;
}

export function normalizePairCode(input) {
  const clean = String(input || '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
  if (clean.length !== 6) return '';
  return `${clean.slice(0, 3)}-${clean.slice(3)}`;
}

/** Metadata-only copy of a model-call event: no prompt or response text. */
const withoutText = ({ prompt_excerpt, response_excerpt, response_tail, response_len, ...rest }) => rest;

export function createLiveHub(db) {
  const subscribers = new Set();
  // Model calls running right now (llm id -> llm_start event). Never persisted.
  const activeLlm = new Map();

  function writeSse(res, eventName, payload, id = null) {
    try {
      if (res.writableLength > MAX_UNREAD_BYTES) return false;
      if (id) res.write(`id: ${id}\n`);
      res.write(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`);
      return true;
    } catch {
      return false;
    }
  }

  /** The id a page sends back when it reconnects. The time is in it because the event itself may be gone by then. */
  const streamId = (event) => `${event.id}@${event.created_at}`;

  function countViewersForWorkspace(workspaceId) {
    let count = 0;
    for (const sub of subscribers) {
      if (sub.workspaceIds.has(workspaceId)) count++;
    }
    return count;
  }

  function broadcastViewers(workspaceIds) {
    const touched = new Set(workspaceIds || []);
    for (const sub of [...subscribers]) {
      let relevant = false;
      for (const id of touched) {
        if (sub.workspaceIds.has(id)) {
          relevant = true;
          break;
        }
      }
      if (!relevant) continue;
      let viewers = 0;
      for (const other of subscribers) {
        for (const wid of sub.workspaceIds) {
          if (other.workspaceIds.has(wid)) {
            viewers++;
            break;
          }
        }
      }
      if (!writeSse(sub.res, 'viewers', { active_viewers: viewers })) sub.drop();
    }
  }

  function recordEvent({
    workspaceId,
    workspaceSlug = '',
    workspaceName = '',
    user = null,
    tool,
    query = '',
    repo = '',
    nodeIds = [],
    summary = '',
    meta = {},
  }) {
    if (!workspaceId || !tool) return null;
    const id = randomUUID();
    const createdAt = nowIso();
    const actorName = user?.display_name || user?.username || 'Agent';
    const uniqueNodeIds = [...new Set((nodeIds || []).filter(Boolean))];
    const cleanQuery = String(query || '').slice(0, 400);
    const cleanSummary = String(summary || '').slice(0, 500);

    db.prepare(
      `INSERT INTO memory_events (
        id, workspace_id, user_id, actor_name, tool, query, repo, node_ids_json, summary, meta_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      workspaceId,
      user?.id || null,
      actorName,
      String(tool),
      cleanQuery,
      String(repo || ''),
      JSON.stringify(uniqueNodeIds),
      cleanSummary,
      JSON.stringify(meta || {}),
      createdAt,
    );

    // Keep table bounded per workspace
    const isStep = String(tool) === 'ai_tool';
    const kind = isStep ? "tool = 'ai_tool'" : "tool != 'ai_tool'";
    db.prepare(
      `DELETE FROM memory_events
       WHERE workspace_id = ? AND ${kind}
         AND id NOT IN (
           SELECT id FROM memory_events
           WHERE workspace_id = ? AND ${kind}
           ORDER BY created_at DESC, rowid DESC
           LIMIT ?
         )`,
    ).run(workspaceId, workspaceId, isStep ? MAX_TOOL_STEPS_PER_WORKSPACE : MAX_EVENTS_PER_WORKSPACE);

    const event = {
      id,
      workspace_id: workspaceId,
      workspace_slug: workspaceSlug,
      workspace_name: workspaceName,
      user_id: user?.id || null,
      actor_name: actorName,
      tool: String(tool),
      query: cleanQuery,
      repo: String(repo || ''),
      node_ids: uniqueNodeIds,
      summary: cleanSummary,
      meta: meta || {},
      created_at: createdAt,
    };

    for (const sub of [...subscribers]) {
      if (!sub.workspaceIds.has(workspaceId)) continue;
      if (!writeSse(sub.res, 'memory_event', event, streamId(event))) sub.drop();
    }

    return event;
  }

  /** Newest first. `maxToolSteps` leaves room for other events when the AI has just taken many steps. */
  function listRecentEvents(workspaceIds, limit = 40, { maxToolSteps = Infinity } = {}) {
    const ids = [...new Set((workspaceIds || []).filter(Boolean))];
    if (!ids.length) return [];
    const safeLimit = Math.max(1, Math.min(200, Number(limit) || 40));
    const placeholders = ids.map(() => '?').join(',');
    const newest = (where, max) =>
      db
        .prepare(
          `SELECT e.*, e.rowid AS seq, w.slug AS workspace_slug, w.name AS workspace_name
           FROM memory_events e
           JOIN workspaces w ON w.id = e.workspace_id
           WHERE e.workspace_id IN (${placeholders}) ${where}
           ORDER BY e.created_at DESC, e.rowid DESC
           LIMIT ?`,
        )
        .all(...ids, max);
    const rows =
      maxToolSteps >= safeLimit
        ? newest('', safeLimit)
        : [...newest("AND e.tool != 'ai_tool'", safeLimit), ...newest("AND e.tool = 'ai_tool'", maxToolSteps)]
            .sort((a, b) => b.created_at.localeCompare(a.created_at) || b.seq - a.seq)
            .slice(0, safeLimit);
    return rows.map(serializeMemoryEvent);
  }

  /** The newest events after the last one a page saw, oldest first. That one may be pruned: then its time counts. */
  function listEventsSince(workspaceIds, lastEventId) {
    if (!lastEventId) return [];
    const [id, time = ''] = String(lastEventId).split('@');
    const row = db.prepare('SELECT created_at, rowid AS seq FROM memory_events WHERE id = ?').get(id);
    if (!row && !Number.isFinite(Date.parse(time))) return [];
    const since = row?.created_at || time;
    const ids = [...new Set((workspaceIds || []).filter(Boolean))];
    if (!ids.length) return [];
    const placeholders = ids.map(() => '?').join(',');
    const rows = db
      .prepare(
        `SELECT e.*, w.slug AS workspace_slug, w.name AS workspace_name
         FROM memory_events e
         JOIN workspaces w ON w.id = e.workspace_id
         WHERE e.workspace_id IN (${placeholders})
           AND (e.created_at > ? OR (e.created_at = ? AND e.rowid > ?))
         ORDER BY e.created_at DESC, e.rowid DESC
         LIMIT ?`,
      )
      .all(...ids, since, since, row?.seq ?? 0, REPLAY_EVENTS);
    return rows.reverse().map(serializeMemoryEvent);
  }

  function activeLlmFor(workspaceIds, verbose) {
    const cutoff = Date.now() - LLM_ACTIVE_TTL_MS;
    const out = [];
    for (const [id, ev] of activeLlm) {
      if (Date.parse(ev.started_at) < cutoff) activeLlm.delete(id);
      else if (workspaceIds.has(ev.workspace_id)) out.push(verbose ? ev : withoutText(ev));
    }
    return out;
  }

  /** Model-call events stream live to the project's viewers only; excerpts need verbose mode. */
  const stopLlm = onLlmEvent((ev) => {
    if (!ev.workspace_id) return;
    if (ev.type === 'llm_start') activeLlm.set(ev.id, ev);
    else if (ev.type === 'llm_delta') {
      const running = activeLlm.get(ev.id);
      if (running) {
        const { thinking_tail, thinking_len, thinking_hidden, response_tail, response_len, phase } = ev;
        activeLlm.set(ev.id, { ...running, thinking_tail, thinking_len, thinking_hidden, response_tail, response_len, phase });
      }
    } else activeLlm.delete(ev.id);
    for (const sub of [...subscribers]) {
      if (!sub.workspaceIds.has(ev.workspace_id)) continue;
      if (!writeSse(sub.res, ev.type, sub.verbose ? ev : withoutText(ev))) sub.drop();
    }
  });

  /** `stillAllowed` is asked on every beat; false ends the stream, and the page signs in or reconnects. */
  function subscribe(req, res, { userId, workspaceIds, lastEventId = '', verbose = false, stillAllowed = null }) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders?.();
    res.write('retry: 2500\n\n');

    const wsList = [...new Set(workspaceIds || [])];
    let heartbeat = null;
    const cleanup = () => {
      clearInterval(heartbeat);
      if (subscribers.delete(sub)) broadcastViewers(wsList);
    };
    const sub = {
      res,
      userId,
      workspaceIds: new Set(wsList),
      verbose: Boolean(verbose),
      /** Ends the stream if its viewer lost access. True when it goes on. */
      check() {
        try {
          if (!stillAllowed || stillAllowed()) return true;
        } catch {
          return true; // a check that breaks (a busy database) must not cut a valid viewer
        }
        cleanup();
        res.end();
        return false;
      },
      /** Gone or not reading: free what waits for it. A live page reconnects and catches up. */
      drop() {
        cleanup();
        res.destroy();
      },
    };
    subscribers.add(sub);
    req.on('close', cleanup);
    res.on('close', cleanup);

    const activeViewers = wsList.reduce(
      (max, wid) => Math.max(max, countViewersForWorkspace(wid)),
      1,
    );

    writeSse(res, 'hello', {
      connected_at: nowIso(),
      heartbeat_ms: HEARTBEAT_MS,
      workspaces: wsList,
      active_viewers: activeViewers,
      history: listRecentEvents(wsList, HELLO_EVENTS, { maxToolSteps: HELLO_TOOL_STEPS }),
      llm_active: activeLlmFor(sub.workspaceIds, sub.verbose),
    });

    // If reconnecting with Last-Event-ID, replay missed events in chronological order
    for (const ev of listEventsSince(wsList, lastEventId)) writeSse(res, 'memory_event', { ...ev, replay: true }, streamId(ev));

    broadcastViewers(wsList);

    heartbeat = setInterval(() => {
      if (sub.check() && !writeSse(res, 'heartbeat', { at: nowIso() })) sub.drop();
    }, HEARTBEAT_MS);
    heartbeat.unref?.();
    return cleanup;
  }

  /** Access was taken away somewhere: end the streams it concerns now, not at their next beat. */
  function recheck() {
    for (const sub of [...subscribers]) sub.check();
  }

  // ---- Zero-typing TV Pairing ----

  function prunePairings() {
    db.prepare('DELETE FROM tv_pairings WHERE expires_at < ?').run(nowIso());
  }

  function createTvPairing() {
    prunePairings();
    const pollSecret = randomBytes(24).toString('base64url');
    const secretHash = sha256(pollSecret);
    const createdAt = nowIso();
    const expiresAt = new Date(Date.now() + PAIRING_TTL_MS).toISOString();

    let code = generatePairCode();
    for (let i = 0; i < 6; i++) {
      const exists = db.prepare('SELECT 1 FROM tv_pairings WHERE code = ?').get(code);
      if (!exists) break;
      code = generatePairCode();
    }

    db.prepare(
      `INSERT INTO tv_pairings (code, secret_hash, user_id, status, expires_at, created_at)
       VALUES (?, ?, NULL, 'pending', ?, ?)`,
    ).run(code, secretHash, expiresAt, createdAt);

    return {
      code,
      poll_secret: pollSecret,
      expires_in: Math.floor(PAIRING_TTL_MS / 1000),
      expires_at: expiresAt,
    };
  }

  function approveTvPairing(rawCode, user) {
    prunePairings();
    const code = normalizePairCode(rawCode);
    if (!code) return { ok: false, error: 'Enter a valid 6-character TV code (e.g. ABC-123).' };
    const row = db.prepare('SELECT * FROM tv_pairings WHERE code = ?').get(code);
    if (!row || Date.parse(row.expires_at) <= Date.now()) {
      return { ok: false, error: 'TV pairing code not found or expired. Refresh the TV screen for a new code.' };
    }
    if (row.status === 'claimed') {
      return { ok: false, error: 'This TV pairing code has already been used.' };
    }
    db.prepare("UPDATE tv_pairings SET user_id = ?, status = 'approved' WHERE code = ?").run(
      user.id,
      code,
    );
    return { ok: true, code };
  }

  function claimTvPairing(rawCode, pollSecret) {
    prunePairings();
    const code = normalizePairCode(rawCode);
    if (!code || !pollSecret) return { status: 'invalid' };
    const row = db.prepare('SELECT * FROM tv_pairings WHERE code = ?').get(code);
    if (!row || Date.parse(row.expires_at) <= Date.now()) {
      return { status: 'expired' };
    }
    if (row.secret_hash !== sha256(String(pollSecret))) {
      return { status: 'forbidden' };
    }
    if (row.status === 'pending') {
      return { status: 'pending' };
    }
    if (row.status === 'approved' && row.user_id) {
      const user = db
        .prepare('SELECT id, username, display_name, role FROM users WHERE id = ?')
        .get(row.user_id);
      if (!user) return { status: 'expired' };
      db.prepare("UPDATE tv_pairings SET status = 'claimed' WHERE code = ?").run(code);
      return { status: 'approved', user };
    }
    return { status: 'claimed' };
  }

  function close() {
    stopLlm();
    activeLlm.clear();
    for (const sub of subscribers) {
      try {
        sub.res.end();
      } catch {
        /* ignore */
      }
    }
    subscribers.clear();
  }

  return {
    recordEvent,
    listRecentEvents,
    listEventsSince,
    subscribe,
    recheck,
    createTvPairing,
    approveTvPairing,
    claimTvPairing,
    close,
    get subscriberCount() {
      return subscribers.size;
    },
  };
}

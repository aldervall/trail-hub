/**
 * What the TV says about the hub, in plain words: pure functions from the hub's
 * status, the running model calls and the connection to short texts. No DOM, so
 * it is unit-tested.
 */

const SEC = 1000;
const MIN = 60 * SEC;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
/** A drop shorter than this is a normal reconnect, not worth an alarm across the room. */
export const LOST_AFTER_MS = 5000;
const CALL_GRACE_MS = 10_000; // between two steps of a task no model call runs
const STALE_STATUS_MS = 60_000; // polled every 15 s, so this is several misses in a row
const LATE_MS = 2 * MIN;

const stamp = (iso) => Date.parse(iso || '') || 0;

/** "48 s", "3 min", "2 h 5 min", "3 days". */
export function duration(ms) {
  const n = Math.max(0, Number(ms) || 0);
  if (n < MIN) return `${Math.floor(n / SEC)} s`;
  if (n < HOUR) return `${Math.floor(n / MIN)} min`;
  if (n < DAY) {
    const mins = Math.floor((n % HOUR) / MIN);
    return `${Math.floor(n / HOUR)} h${mins ? ` ${mins} min` : ''}`;
  }
  const days = Math.floor(n / DAY);
  return `${days} day${days === 1 ? '' : 's'}`;
}

export const agoText = (ms) => (ms < 10 * SEC ? 'just now' : `${duration(ms)} ago`);

/** When the next check comes. Rounded up, so it never says "in 0 min". */
export function nextCheckText(at, now) {
  if (!at) return 'no check is planned';
  const left = at - now;
  if (left < -LATE_MS) return `next check is ${duration(-left)} late`;
  if (left <= 0) return 'next check any moment';
  if (left < MIN) return `next check in ${Math.ceil(left / SEC)} s`;
  return `next check in ${duration(Math.ceil(left / MIN) * MIN)}`;
}

/** Three missed heartbeats mean the connection is dead. An old hub sends none, so nothing can be missed. */
export const beatsMissed = (heartbeatMs, sinceLastMs) => heartbeatMs > 0 && sinceLastMs > heartbeatMs * 3;

/** Newest first, each event once. Replayed events arrive late, so arrival order says nothing. */
export function mergeEvents(fresh, held, max = 80) {
  const byId = new Map();
  for (const ev of [...(held || []), ...(fresh || [])]) if (ev?.id) byId.set(ev.id, ev);
  return [...byId.values()].sort((a, b) => stamp(b.created_at) - stamp(a.created_at)).slice(0, max);
}

/** Drop a trailing "in Trail" or "— Trail": the project has its own column. Names are free text, never a pattern. */
export function stripProject(text, ...names) {
  const s = String(text || '');
  const low = s.toLowerCase();
  for (const name of names.filter(Boolean)) {
    for (const word of ['—', 'in', 'for', 'on']) {
      const tail = ` ${word} ${String(name).toLowerCase()}`;
      if (low.endsWith(tail)) return s.slice(0, -tail.length).trimEnd();
    }
  }
  return s;
}

/** "Solving GitHub issue #3 · step 2/6" -> "Solving GitHub issue #3" */
export const headline = (task) => String(task || '').split(' · ')[0].trim();

/** One key per piece of work: its steps share it, another file or issue does not. */
const taskKey = (task) => String(task || '').replace(/ · step \d+(\/\d+)?/, '');

/**
 * Log rows, newest first, with the steps of one task folded: tool steps into one
 * row with a count, model calls into the newest one. The two take turns, so a
 * fold reaches past rows of the other kind as long as the task is the same.
 */
export function foldLog(items) {
  const out = [];
  let tools = null; // open folds, both of the same task
  let calls = null;
  let task = '';
  const start = (key) => {
    if (key === task) return;
    task = key;
    tools = calls = null;
  };
  for (const item of items) {
    const { ev, call } = item;
    if (ev?.tool === 'ai_tool') {
      start(`${ev.workspace_id || ev.workspace_slug || ''}|${headline(ev.meta?.intent)}`);
      if (tools) tools.count += 1;
      else out.push((tools = { ...item, count: 1 }));
    } else if (call?.ok) {
      start(`${call.workspace_id || call.workspace_slug || ''}|${headline(call.task)}`);
      if (calls && taskKey(calls.call.task) === taskKey(call.task)) calls.count += 1;
      else out.push((calls = { ...item, count: 1 }));
    } else {
      start('');
      tools = calls = null;
      out.push({ ...item, count: 1 });
    }
  }
  return out;
}

const PHASES = {
  embedding: 'Indexing memory',
  embeddings: 'Indexing memory',
  linking: 'Linking memories',
  curating: 'Improving memory',
  memory: 'Improving memory',
  reviewing: 'Reviewing PRs',
  reviews: 'Reviewing PRs',
  merging: 'Merging PRs',
  ranking: 'Planning',
  sweeping: 'Working on GitHub',
  github: 'Working on GitHub',
  request: 'Answering a request',
};
const LANES = { embeddings: 'memory index', memory: 'memory', github: 'GitHub' };

function workText(current) {
  if (!current) return 'Running a check';
  const intent = headline(current.intent) || PHASES[current.phase] || 'Running a check';
  const number = current.intent && current.number && !intent.includes('#') ? ` #${current.number}` : '';
  return `${intent}${number} in ${current.workspace || current.workspaceSlug || 'another project'}`;
}

const RECENT = {
  link: 'Linked memories: ',
  sharpen: 'Improved a memory: ',
  merge: 'Merged memories: ',
  stale: 'Archived an old memory: ',
  review: 'Reviewed ',
  issue: 'Opened issue on ',
  fix: 'Opened fix PR on ',
  handoff: 'Handed over issue on ',
};
/** Events that are a result, not a step on the way. */
const RESULTS = /^ai_(link|sharpen|merge|stale|github_(review|issue|fix|handoff|merge|combine|finding|recheck|readme|change|research))$/;
const tidy = (text) => String(text || '').replace(/^(Local )?AI /, '').replace(/\b[\w.-]+\/[\w.-]+#(\d+)/g, '#$1');

/** The newest finished piece of work, from the status or the live events, whichever is newer. */
export function lastResult(worker, events) {
  const r = worker?.recent?.[0];
  const ev = (events || []).find((e) => RESULTS.test(e.tool || ''));
  const fromStatus = r && { at: stamp(r.at), text: tidy(`${RECENT[r.kind] || ''}${r.title || ''}`), project: r.workspace || r.workspaceSlug || '' };
  const fromEvent = ev && { at: stamp(ev.created_at), text: tidy(ev.summary), project: ev.workspace_name || ev.workspace_slug || '' };
  const best = !fromStatus ? fromEvent : !fromEvent ? fromStatus : fromEvent.at > fromStatus.at + SEC ? fromEvent : fromStatus;
  if (!best?.text) return null;
  const text = stripProject(best.text, best.project);
  return { at: best.at, text: best.project ? `${text} in ${best.project}` : text };
}

function lastText(worker, events, now) {
  const result = lastResult(worker, events);
  const checked = stamp(worker?.lastSuccessAt);
  // A check that found nothing to do is still proof of life.
  if (result && checked - result.at < 5 * MIN) return `Last finished ${agoText(now - result.at)}: ${result.text}`;
  if (!checked) return result ? `Last finished ${agoText(now - result.at)}: ${result.text}` : '';
  return `Last check ${agoText(now - checked)}${result ? `. Last result ${agoText(now - result.at)}: ${result.text}` : ''}`;
}

/** The hub's state. An older hub does not name it, so it is worked out from the fields it has. */
export function hubState(worker) {
  if (!worker) return '';
  if (worker.state) return worker.state;
  if (worker.running || worker.current) return 'working';
  return worker.chatPaused ? 'paused' : 'waiting';
}

function nextCheckAt(worker) {
  const times = [worker.nextRunAt, worker.nextRunAt ? null : worker.nextCurationAt, worker.nextRunAt ? null : worker.schedules?.github?.nextRunAt];
  return Math.min(...times.map(stamp).filter(Boolean), Infinity);
}

/**
 * The banner: { kind, word, text, time, detail, warn }.
 * `call` is a chat call running now ({ task, workspace, since }); it beats the
 * polled status, which can be 15 s old. `endedAt` is when the last one ended.
 */
export function bannerState({ downMs = 0, heardMs = null, worker = null, statusAt = 0, call = null, lastCall = null, endedAt = 0, events = [], now = Date.now() }) {
  if (downMs >= LOST_AFTER_MS) {
    return {
      kind: 'lost',
      word: 'No connection to the hub',
      text: '',
      time: '',
      detail: `Trying to reconnect.${heardMs === null ? '' : ` Last heard from it ${agoText(heardMs)}.`} What you see below may be old.`,
      warn: true,
    };
  }
  const running = call || (lastCall && endedAt > statusAt && now - endedAt < CALL_GRACE_MS ? lastCall : null);
  const details = [];
  const problem = worker?.problem;
  const failed = problem ? `${problem.reason || 'Something went wrong in the last check'}.` : '';
  const last = lastText(worker, events, now);
  const done = (kind, word, text, time = '', warn = false) => ({ kind, word, text, time, detail: [...details, last].filter(Boolean).join(' · '), warn });
  const stale = statusAt && now - statusAt > STALE_STATUS_MS ? `Status is ${duration(now - statusAt)} old` : '';
  const state = running ? 'working' : hubState(worker);

  if (state === 'working') {
    const slow = Boolean(worker?.slow);
    if (slow) details.push('This is taking longer than usual');
    if (problem) details.push(`Last ${LANES[problem.lane] || ''} check failed: ${failed}`.replace('  ', ' '));
    if (stale && !running) details.push(stale);
    const since = running ? running.since : stamp(worker.current?.since);
    const text = running ? `${headline(running.task) || 'Asking the AI'}${running.workspace ? ` in ${running.workspace}` : ''}` : workText(worker.current);
    return done('working', 'Working', text, since ? duration(now - since) : '', slow);
  }
  if (stale) details.push(stale);
  if (!state) return done('unknown', 'Connected', 'asking the hub what it is doing');
  if (state === 'paused') return done('paused', 'Paused', worker.chatPaused === false ? 'all scheduled checks are off' : 'AI is switched off');

  const at = nextCheckAt(worker);
  const next = nextCheckText(Number.isFinite(at) ? at : 0, now);
  if (state === 'problem') {
    const lane = worker.lanes?.[problem?.lane];
    details.push(`${failed || 'Something went wrong in the last check.'} ${`N${nextCheckText(stamp(lane?.nextRunAt) || (Number.isFinite(at) ? at : 0), now).slice(1)}`}`);
    const n = Number(problem?.count) || 0;
    const name = LANES[problem?.lane] ? `${LANES[problem.lane]} ` : '';
    return done('problem', 'Problem', n > 1 ? `the last ${n} ${name}checks failed` : `the last ${name}check failed`, '', true);
  }
  if (problem) details.push(`Last ${LANES[problem.lane] || ''} check failed: ${failed}`.replace('  ', ' '));
  return done('waiting', 'Waiting', next, '', Boolean(problem));
}

const utcDay = (ms) => new Date(ms).toISOString().slice(0, 10);

/**
 * The Today strip. A hub that reports no counts gives null, which shows as a dash.
 * The hub's day is a UTC day, and it resets its counts only when it next counts something:
 * an old date in an answer from today (`statusAt`) means zero, in an older answer it means unknown.
 */
export function todayItems(worker, now = Date.now(), statusAt = now) {
  const t = worker?.today;
  const day = utcDay(now);
  const over = Boolean(t?.date) && t.date !== day;
  const blank = utcDay(statusAt) === day ? 0 : null;
  const item = (field, one, many) => {
    const n = over ? blank : t && Number.isFinite(Number(t[field])) ? Number(t[field]) : null;
    return { value: n, label: n === 1 ? one : many };
  };
  return [
    item('files', 'file checked', 'files checked'),
    item('autoApplied', 'memory improved', 'memories improved'),
    item('reviewed', 'PR reviewed', 'PRs reviewed'),
    item('issues', 'issue opened', 'issues opened'),
    item('fixes', 'fix', 'fixes'),
    item('merges', 'merge', 'merges'),
  ];
}

const PROJECT_WORDS = { working: 'Working', waiting: 'Waiting', attention: 'Needs attention', paused: 'Paused', unknown: 'No contact' };

/** One project's state in words: { state, label, reason }. A running call beats the polled status. */
export function projectState(slug, { worker = null, busy = new Set(), lost = false } = {}) {
  const make = (state, reason = '') => ({ state, label: PROJECT_WORDS[state], reason });
  if (lost) return make('unknown');
  if (busy.has(slug)) return make('working');
  const row = (worker?.projects || []).find((p) => p.slug === slug);
  if (row?.state === 'attention') return make('attention', row.reason || '');
  if (row?.state === 'working' || (!row && worker?.current?.workspaceSlug === slug)) return make('working');
  if (hubState(worker) === 'paused') return make('paused');
  return make('waiting', row?.reason || ''); // such as open issues that wait for the daily limit
}

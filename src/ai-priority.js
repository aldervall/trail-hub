/**
 * Which task the local AI does next on a project. Each pass a project gets only its
 * best-ranked task. Open issues it may solve always come first, pass after pass, until
 * none is left or the daily limit is reached; then memories, uncertain findings,
 * code sweeps and research.
 * Pure: the signals are gathered by the worker (src/curation.js).
 */
import { TASK } from './ai-intent.js';

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
export const ROTATION = 0.4; // the task done last on a project counts for less next time
export const BUSY_REPO_ISSUES = 5;
export const FIX_FIRST = 100; // above any other task's best score
const BUSY_FIX_LIMIT = 3;
const LONG_BACKLOG = 20;
export const SOLVE_FIRST = 10; // with more open issues than this, no new problems are looked for in the repo

/**
 * Issue fixes a repo may get in a day: more when its backlog is long, three times as many when it
 * is very long. Today's fixes count as backlog too, so the limit does not fall as the list gets shorter.
 */
export function fixLimit(open, base = 1, today = 0) {
  if (open + today >= LONG_BACKLOG) return Math.max(base * 3, BUSY_FIX_LIMIT);
  return open + today >= BUSY_REPO_ISSUES ? Math.max(base, BUSY_FIX_LIMIT) : base;
}

/** Name of one task on one repo in `signals.held`. */
export const heldKey = (task, repo = '') => `${task}:${repo}`;

const plural = (n, one) => `${n} ${n === 1 ? one : `${one}s`}`;
const ago = (ms) => (ms < HOUR_MS ? 'just now' : ms < DAY_MS ? `${Math.round(ms / HOUR_MS)} h ago` : `${Math.round(ms / DAY_MS)} d ago`);
const since = (iso, now) => (iso ? now - Date.parse(iso) : Infinity);

/**
 * signals: {
 *   now, lastTask,
 *   held: { 'fix:owner/repo': timestamp }  (this task failed here: leave it alone until then),
 *   memory: { enabled, total, changed, lastRunAt, intervalMs },
 *   repos: [{ repo, fix: { enabled, open, today, base }, recheck: { enabled, waiting }, readme: { enabled, due, requested }, sweep: { enabled, lastSweepAt, intervalMs }, research: { enabled, lastAt, intervalMs } }],
 * }
 * Returns every candidate, best first: { task, repo, intent, score, why }. Score 0: nothing to do.
 * `stuck` marks open issues that must wait for the daily limit.
 */
export function rankProject(signals = {}) {
  const now = signals.now ?? Date.now();
  const out = [];

  const mem = signals.memory;
  if (mem?.enabled) {
    const changed = Number(mem.changed) || 0;
    const age = since(mem.lastRunAt, now);
    const due = age >= (mem.intervalMs || 0);
    const empty = mem.total === 0;
    const worth = !empty && (changed > 0 || age > DAY_MS);
    const score = due && worth ? 20 + 4 * Math.min(changed, 15) : 0;
    const why = empty
      ? 'no notes yet'
      : !due
        ? `checked ${ago(age)}`
        : changed
          ? `${plural(changed, 'note')} new or changed`
          : !worth
            ? 'nothing new'
            : Number.isFinite(age)
              ? `last check ${ago(age)}`
              : 'never checked';
    out.push({ task: 'memory', repo: '', intent: TASK.memory, score, why });
  }

  for (const r of signals.repos || []) {
    const open = r.fix?.enabled ? Number(r.fix.open) || 0 : 0;
    const solveFirst = open > SOLVE_FIRST ? `solving ${open} open issues first` : '';
    if (r.fix?.enabled) {
      const today = Number(r.fix.today) || 0;
      const left = today < fixLimit(open, r.fix.base ?? 1, today);
      const score = open && left ? FIX_FIRST + 8 * Math.min(open, 10) : 0;
      const why = !open ? 'no open issues' : left ? plural(open, 'open issue') : `${plural(open, 'open issue')} · daily limit reached`;
      out.push({ task: 'fix', repo: r.repo, intent: TASK.fix, score, why, ...(open && !left ? { stuck: true } : {}) });
    }
    if (r.recheck?.enabled) {
      const waiting = Number(r.recheck.waiting) || 0;
      // Above a sweep or research at their most overdue: settle what was found before looking for more.
      out.push({ task: 'recheck', repo: r.repo, intent: TASK.recheck, score: waiting ? 65 : 0, why: waiting ? `${plural(waiting, 'uncertain finding')}` : 'no uncertain findings' });
    }
    if (r.readme?.enabled) {
      // Asked for with the button: before everything, like any request from a person. Else it waits for a quiet moment.
      const score = r.readme.requested ? 1000 : r.readme.due ? 24 : 0;
      out.push({ task: 'readme', repo: r.repo, intent: TASK.readme, score, why: r.readme.requested ? 'asked for' : r.readme.due ? 'time to look at it' : 'looked at recently' });
    }
    if (r.sweep?.enabled) {
      const age = since(r.sweep.lastSweepAt, now);
      const due = !solveFirst && age >= (r.sweep.intervalMs || 0);
      const score = due ? 30 + Math.min(Number.isFinite(age) ? Math.floor(age / HOUR_MS) : 30, 30) : 0;
      const why = solveFirst || (Number.isFinite(age) ? `last swept ${ago(age)}` : 'never swept');
      out.push({ task: 'sweep', repo: r.repo, intent: TASK.sweep, score, why });
    }
    if (r.research?.enabled) {
      const age = since(r.research.lastAt, now);
      const due = !solveFirst && age >= (r.research.intervalMs || 0);
      const score = due ? 25 + Math.min(Number.isFinite(age) ? Math.floor(age / HOUR_MS) : 30, 30) : 0;
      const why = solveFirst || (Number.isFinite(age) ? `last researched ${ago(age)}` : 'never researched');
      out.push({ task: 'research', repo: r.repo, intent: TASK.research, score, why });
    }
  }

  // A task that failed here steps aside for a while, so the project's next one gets its turn.
  for (const c of out) {
    const until = signals.held?.[heldKey(c.task, c.repo)];
    if (!c.score || !(until > now)) continue;
    c.score = 0;
    c.why = `did not work · trying again in ${Math.max(1, Math.ceil((until - now) / 60_000))} min`;
    c.heldUntil = until;
  }

  // Other tasks take turns; solving issues never steps aside for them.
  for (const c of out) if (c.score && c.task === signals.lastTask && c.task !== 'fix') c.score = Math.round(c.score * ROTATION);
  return out.sort((a, b) => b.score - a.score);
}

/** True while a project's best task is solving an issue: the worker then starts the next pass at once. */
export const issuesWaiting = (projects) => projects.some(({ ranked }) => ranked?.[0]?.task === 'fix' && ranked[0].score > 0);

/** Projects in the order they get their turn: highest best task first. */
export function rankProjects(projects) {
  return projects
    .map((p) => ({ ...p, ranked: rankProject(p.signals) }))
    .sort((a, b) => (b.ranked[0]?.score || 0) - (a.ranked[0]?.score || 0));
}

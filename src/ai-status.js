/**
 * What people see of the AI worker: one short reason per failure, the worker's
 * overall state, and the view of it that one person may have.
 */

export const REASON = Object.freeze({
  server: 'The AI server did not answer',
  github: 'GitHub did not answer',
  refused: 'GitHub refused the request',
  answer: 'The AI gave an answer that could not be used',
  other: 'Something went wrong in the last check',
});

const NO_ANSWER = /timeout|timed out|aborted|fetch failed|did not answer|socket|network|ECONN|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|HTTP (429|5\d\d)|service unavailable|bad gateway|overloaded|offline/i;
const BAD_ANSWER = /did not return|ran out of steps|empty (chat completion|response)|unexpected (token|end)|in JSON at|embedder returned|\(finish: /i;
const NO_ENDPOINT = /No AI endpoint|No local chat endpoint/;

/**
 * What an error message means: { reason, down }. `down` is true when the server itself
 * did not work, so every project would fail the same way. Errors reach the worker as
 * text (src/github-review.js collects them), so text is all there is to go by.
 */
export function explainError(message, lane = '') {
  const text = String(message || '');
  const github = /\bGitHub\b.*?→ (\d{3})/.exec(text);
  if (github) return Number(github[1]) >= 500 ? { reason: REASON.github, down: true } : { reason: REASON.refused, down: false };
  if (/\bGitHub\b.*rate limited/.test(text)) return { reason: REASON.refused, down: true };
  if (/\bGitHub\b/.test(text) && NO_ANSWER.test(text) && !/All local chat/.test(text)) return { reason: REASON.github, down: true };
  if (NO_ENDPOINT.test(text)) return { reason: REASON.server, down: true };
  // One server of the pool that did answer means the pool works.
  if (BAD_ANSWER.test(text)) return { reason: REASON.answer, down: false };
  if (NO_ANSWER.test(text)) return { reason: lane === 'github' && !/All local chat/.test(text) ? REASON.github : REASON.server, down: true };
  if (/All local chat endpoints failed/.test(text)) return { reason: REASON.server, down: false };
  return { reason: REASON.other, down: false };
}

/** The one word for the whole worker. Work going on wins, then "off", then trouble. */
export function workerState({ working, paused, lanes }) {
  if (working) return 'working';
  if (paused) return 'paused';
  return Object.values(lanes).some((l) => l.enabled && l.failures >= 2) ? 'problem' : 'waiting';
}

/** The lane that has failed most often in a row, from its first failure on. */
export function workerProblem(lanes) {
  const [worst] = Object.entries(lanes)
    .filter(([, l]) => l.enabled && l.failures > 0)
    .sort(([, a], [, b]) => b.failures - a.failures);
  if (!worst) return null;
  const [lane, l] = worst;
  return { lane, count: l.failures, reason: l.reason, since: l.since };
}

const RECENT_SHOWN = 12;
const publicRow = ({ workspaceId, ...row }) => row;

/**
 * The worker's status for someone who may see `workspaces`: other teams' project
 * names, titles and raw errors stay out. Projects are matched by id, since a slug can be reused.
 */
export function workerView(status, workspaces) {
  if (!status) return null;
  const ids = new Set(workspaces.map((w) => w.id));
  const slugs = new Set(workspaces.map((w) => w.slug));
  const { last, works = [], ...rest } = status;
  const mine = works.filter((w) => ids.has(w.workspaceId)).at(-1);
  const other = works.at(-1);
  return {
    ...rest,
    lastError: status.lastError ? 'One or more projects failed in the last pass' : null,
    current: mine ? publicRow(mine) : other ? { phase: other.phase, since: other.since } : null,
    lanes: Object.fromEntries(Object.entries(status.lanes).map(([id, { since, ...lane }]) => [id, lane])),
    recent: status.recent.filter((r) => ids.has(r.workspaceId)).slice(0, RECENT_SHOWN).map(publicRow),
    queue: status.queue.filter((q) => ids.has(q.workspaceId)).map(publicRow),
    projects: status.projects.filter((p) => slugs.has(p.slug)),
  };
}

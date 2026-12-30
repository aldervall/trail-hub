/**
 * What the local AI is trying to do, in plain words, for the TV log and the live
 * feed: "Improving memory", "Creating GitHub issue", "Merging PR"… Every AI event
 * gets one (meta.intent), and every model call's task label starts with one, so
 * screens never show internal verbs like "curating" or "audit".
 */

export const INTENT = Object.freeze({
  ai_working: 'Improving memory',
  ai_sharpen: 'Improving memory',
  ai_curation: 'Improving memory',
  ai_improvement_done: 'Improving memory',
  ai_link: 'Linking memories',
  ai_merge: 'Merging memories',
  ai_stale: 'Archiving old memory',
  ai_embedding: 'Indexing memory',
  ai_improvement_error: 'Memory check failed',
  ai_github_scan: 'Improving GitHub code',
  ai_github_finding: 'Improving GitHub code',
  ai_github_recheck: 'Checking findings',
  ai_github_readme: 'Improving README',
  ai_github_issue: 'Creating GitHub issue',
  ai_github_review: 'Reviewing PR',
  ai_github_fix: 'Creating PR',
  ai_github_handoff: 'Handing issue to a person',
  ai_github_merge: 'Merging PR',
  ai_github_combine: 'Combining PRs',
  ai_github_close: 'Closing settled issue',
  ai_github_release: 'Publishing release',
  ai_tool: 'Reading code',
  ai_plan: 'Planning',
  ai_request: 'Answering a request',
  ai_github_change: 'Changing PR',
  ai_github_research: 'Researching improvements',
});

/** Model-call tasks: the intent first, then what it is about. */
export const TASK = Object.freeze({
  memory: 'Improving memory',
  embed: 'Indexing memory',
  sweep: 'Improving GitHub code',
  recheck: 'Checking findings',
  readme: 'Improving README',
  review: 'Reviewing PR',
  fix: 'Solving GitHub issue',
  learn: 'Learning from PR',
  change: 'Changing PR',
  research: 'Researching improvements',
  request: 'Answering a request',
  merge: 'Checking its own PRs',
  rank: 'Planning',
});

/** "Improving GitHub code · src/x.js" */
export const taskLabel = (intent, detail = '') => (detail ? `${intent} · ${detail}` : intent);

/** The intent of an event; tool steps belong to the task that ran them. */
export function intentFor(tool, meta = {}) {
  if (meta.intent) return meta.intent;
  return INTENT[tool] || '';
}

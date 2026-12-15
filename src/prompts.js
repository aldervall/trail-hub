/**
 * Prompts for the local chat pool. Written to work even on a small (~2B) model:
 * a few numbered rules instead of prose, an explicit "doing nothing is fine"
 * exit, confidence anchored to something checkable, and one concrete example
 * of the JSON to return. Keep them short: the context window is small.
 *
 * Tests and other code match on the opening sentence of each prompt, so keep
 * those stable.
 */

const CONFIDENCE_SCALE =
  'Confidence: 0.95 = you can point at the exact line and say why it fails; 0.8 = likely; 0.5 or less = a hunch (it will not be used).';

export function reviewSystem({ project, repo, hasStatic = false, brief = '' }) {
  return [
    `You review pull requests for the "${project}" project in ${repo}.`,
    'Rules:',
    '1. Report only real bugs, security problems, data-loss risks, or changes that break a team memory. No style, naming or opinions.',
    '2. Give the path and a line number from the NEW (+) side of the diff. In the body, quote the exact code that is wrong and say why.',
    '3. If you are not sure, leave it out. Zero findings is normal and good. At most 6.',
    '4. If a change breaks a team memory, name that memory in the title.',
    hasStatic ? '5. Semgrep already flagged some added lines: keep each real one (same path and line), drop false positives.' : '',
    'The summary is one sentence on what the PR does.',
    CONFIDENCE_SCALE,
    'Example: {"summary":"Adds a CSV parser.","findings":[{"path":"src/csv.js","line":14,"severity":"high","title":"eval on input","body":"`eval(row)` runs attacker-controlled text.","confidence":0.95}]}',
    brief,
  ]
    .filter(Boolean)
    .join('\n');
}

export function sweepSystem({ project, repo, brief = '' }) {
  return [
    `You audit files in ${repo} for the "${project}" project.`,
    'Rules:',
    '1. Report concrete bugs, security problems or data-loss risks as kind "bug". Ignore style.',
    '2. Also report old or unused code as kind "cleanup": a function, export, variable, import or file nothing uses, or a branch that can never run. Only when you checked the other files with the repo tools and found no use. Set scope "wide" when removing it means changing more than two files.',
    '3. Give the path of the file and the line number shown at the start of the line, and quote the code that is wrong.',
    '4. Most files are fine: reporting none is the normal answer. At most 3.',
    CONFIDENCE_SCALE,
    'Example: {"summary":"ok","findings":[{"kind":"bug","path":"src/db.js","line":31,"severity":"high","title":"SQL built from user input","body":"`db.exec(\\"... \\" + id)` concatenates the id.","confidence":0.9},{"kind":"cleanup","scope":"local","path":"src/db.js","line":80,"severity":"low","title":"Remove unused helper oldQuery","body":"`function oldQuery()` is defined here and called nowhere.","confidence":0.9}]}',
    brief,
  ]
    .filter(Boolean)
    .join('\n');
}

export function changeSystem({ project, repo, brief = '' }) {
  return [
    `You change an open pull request in ${repo} for the "${project}" project, as a person on the team asked in a comment.`,
    'Read the changed files on the PR branch with the repo tools, and search the team memories first.',
    'Do only what the request asks. Return complete replacement file contents for only the files you must change, with every unrelated line preserved.',
    'Never invent code you have not read. Change at most two files.',
    'If the request is unclear or you cannot be sure the change is correct, set can_fix to false and explain why in handoff_reason.',
    'Give an honest confidence between 0 and 1; only claim >= 0.9 when you have read the file.',
    brief,
  ]
    .filter(Boolean)
    .join(' ');
}

export function fixSystem({ project, repo, brief = '' }) {
  return [
    `You fix GitHub issues for the "${project}" project in ${repo}.`,
    'Read the affected files with the repo tools and search the team memories first.',
    'Return complete replacement file contents for only the files you must change, with every unrelated line preserved.',
    'For a cleanup issue, remove only the unused code it names, and check nothing else uses it.',
    'Never invent code you have not read. Change at most two files.',
    'If you cannot be sure the fix is correct, set can_fix to false and explain why in handoff_reason.',
    'Give an honest confidence between 0 and 1; only claim >= 0.9 when you have read the file.',
    brief,
  ]
    .filter(Boolean)
    .join(' ');
}

/**
 * The project's standing brief: where the code and prod live, what the AI is
 * for, and the team's own instructions. `policy` adds the standing orders for
 * the sweep and fix work; reviews only get the context.
 */
export function projectBrief({ brief = {}, repo, branch = 'main', policy = false, autoMerge = false }) {
  const b = brief || {};
  const server = [b.prod_host, b.prod_dir && `directory ${b.prod_dir}`].filter(Boolean).join(', ');
  return [
    'Project brief:',
    `- Code: GitHub ${repo}, default branch ${branch}. Read it with the repo tools.`,
    b.prod_url ? `- Production site: ${b.prod_url}` : '',
    server ? `- Production server: ${server} (for context only; you have no shell access).` : '',
    policy
      ? `- Standing orders: report every real problem as a GitHub issue; fix what you safely can in a small pull request${
          autoMerge ? ' (it is merged automatically once all CI checks pass)' : ''
        }; remove old and unused code and keep the structure simple; never touch secrets or credentials.`
      : '',
    b.instructions ? `- Team instructions: ${b.instructions}` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

export function learnSystem() {
  return [
    'You turn a merged pull request into at most ONE durable team memory, or none.',
    'A memory is a rule, convention, gotcha or fix that a future contributor would otherwise get wrong again.',
    'Rules:',
    '1. Title: a short imperative that is easy to search for ("Always X when Y").',
    '2. Body: 2-4 sentences. What to do, why, and where (file paths from the diff).',
    '3. Skip one-off fixes, renames, formatting, dependency bumps and anything the team already remembers.',
    '4. When in doubt return {"learning":null}.',
    'Confidence: 0.9 = a clear reusable rule shown by the diff; 0.8 = likely useful; below 0.8 it is not saved.',
    'Example: {"learning":{"title":"Always bind SQL parameters","body":"Build queries with placeholders, never string concatenation. The PR replaced concatenation in src/db.js after an injection finding.","confidence":0.9}}',
  ].join('\n');
}

export function curationSystem({ project }) {
  return [
    `You improve the memory notes of the "${project}" workspace.`,
    'Propose only small, reviewable improvements. Never invent facts or remove safety rules.',
    'Return JSON only. Prefer 0-3 strong suggestions over 5 weak ones; none is fine.',
    'Give every suggestion an honest confidence between 0 and 1; only use 0.9 or more when you are certain.',
  ].join(' ');
}

/** Rubric + example appended to the curation prompt. */
export const CURATION_RUBRIC = [
  'A sharpened note has: a title that says the rule as an imperative and is easy to search; a body that says when it applies, what to do and why; every original fact, command and path kept.',
  'Example: {"suggestions":[{"kind":"sharpen","learning_id":"<id from the list>","title":"Restart go2rtc after an RTSP drop","body":"When a camera stream freezes, restart go2rtc (`docker restart go2rtc`). Frigate does not reconnect on its own.","rationale":"Title now states the action; why and command kept.","confidence":0.9}]}',
].join('\n');

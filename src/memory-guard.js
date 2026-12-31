/**
 * Trail-Code-compatible memory guardrails:
 * 1. Linear-time secret detection (`secretReason`) — refuses credentials/keys before save.
 * 2. Quality & duplicate gate (`gateLearning`) — rejects status-diary notes and near-duplicates.
 * 3. Identifier-aware tokenization & plural/verb folding (`splitIdentifier`, `normTerm`, `trailTerms`).
 * 4. Diff checker (`checkDiffAgainstMemories`) — checks git diffs against live learnings & rules.
 */

export const LONG_NOTE_WORDS = 250;

const PLACEHOLDER_RE =
  /^(\$\{?[A-Z0-9_]+\}?|<[^>]+>|\*{3,}|x{4,}|your[_-]?[a-z0-9_-]+|change[_-]?me|example|placeholder|redacted|dummy|test[_-]?key)$/i;

// A value read from the environment or CI secrets, not the secret itself. The capture stops at a quote,
// so `os.environ["X"]` arrives here as `os.environ[`.
const ENV_REF_RE =
  /^(?:(?:\$\{)?(?:process\.env|import\.meta\.env)\.[A-Z_][A-Z0-9_]*|\$\{\{secrets\.[A-Za-z0-9_]+\}\}|process\.env\[|os\.environ\[|os\.environ\.get\(|os\.getenv\()[)}\].]*$/;

// A quoted literal after the reference (`|| 'abc'`, `, "abc"`) may be a real secret.
const LITERAL_FALLBACK_RE = /(?:\|\||\?\?|=)\s*["'`]|(?:\bor|,)\s*["']/;

const SECRET_RULES = [
  { name: 'PEM private key', re: /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/ },
  { name: 'Anthropic API key', re: /\bsk-ant-[A-Za-z0-9_-]{16,}\b/ },
  // Without a known prefix, a digit or capital is required, so `sk-learn-...` style names are not keys.
  { name: 'OpenAI API key', re: /\bsk-(?:proj-|live-|test-|(?=[a-z_-]{0,40}[A-Z0-9]))[A-Za-z0-9_-]{24,}\b/ },
  { name: 'Google API key', re: /\bAIza[0-9A-Za-z_-]{28,}\b/ },
  { name: 'GitHub token', re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{30,}\b/ },
  { name: 'AWS access key', re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { name: 'Trail / Bearer device token', re: /\btrl_[A-Za-z0-9_-]{18,}\b/ },
  { name: 'Slack token', re: /\bxox[baprs]-[A-Za-z0-9-]{16,}\b/ },
  { name: 'Stripe secret key', re: /\b[sr]k_(?:live|test)_[A-Za-z0-9]{18,}\b/ },
  { name: 'JWT token', re: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/ },
  {
    name: 'URL with embedded credentials',
    // Stops at the first host character, so a second URL joined by a comma is still checked.
    re: /\b(?:https?|postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?|amqps?):\/\/[^\s:/@]*:([^\s/@]{4,})@[^\s/]/i,
    checkCapture: 1,
    shaIsSecret: true, // 40 hex characters in the password position are a credential, not a commit
  },
  {
    name: 'Bearer or Basic auth header',
    re: /\bAuthorization\s*:\s*(?:Bearer|Basic)\s+([A-Za-z0-9._~+/=-]{16,})/i,
    checkCapture: 1,
  },
  {
    name: 'Hardcoded secret assignment',
    // The key may be quoted, as in JSON, so a closing quote can come before the `:` or `=`.
    re: /\b(?:[A-Z0-9_]*(?:API_KEY|SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE_KEY|CLIENT_SECRET))["']?\s*[:=]\s*["']?([^\s"'`;,]{10,})["']?/i,
    checkCapture: 1,
  },
];

/**
 * Returns the kind of secret detected (never the secret itself), or null if clean.
 * Mirrors Trail-Code's `secretReason`: ignores placeholders, git SHAs, and plain words.
 */
export function secretReason(text) {
  const s = String(text || '');
  if (!s) return null;

  for (const rule of SECRET_RULES) {
    // Check every match: a placeholder must not hide a real secret after it.
    for (const m of s.matchAll(new RegExp(rule.re, `${rule.re.flags}g`))) {
      if (rule.checkCapture !== undefined) {
        const captured = String(m[rule.checkCapture] || '').trim();
        if (!captured || PLACEHOLDER_RE.test(captured)) continue;
        if (!rule.shaIsSecret && /^[0-9a-f]{40}$/i.test(captured)) continue; // git sha
        const restOfLine = s.slice(m.index + m[0].length).split('\n', 1)[0];
        if (ENV_REF_RE.test(captured) && !LITERAL_FALLBACK_RE.test(restOfLine)) continue;
      }
      return `Refused: text appears to contain a ${rule.name}. Remove secrets before saving to shared memory.`;
    }
  }
  return null;
}

/** Splits `NormalizeBox` -> ['Normalize', 'Box'], `max_retries` -> ['max', 'retries'], `HTTPServer` -> ['HTTP', 'Server']. */
export function splitIdentifier(word) {
  const clean = String(word || '').trim();
  if (!clean) return [];
  const rawParts = clean
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .split(/[^a-zA-Z0-9]+/)
    .filter(Boolean);
  return rawParts;
}

/** Lightweight plural & simple verb ending folding (matches Trail-Code `normTerm`). */
export function normTerm(term) {
  const t = String(term || '').toLowerCase().trim();
  if (t.length <= 3) return t;
  if (t.endsWith('ies') && t.length > 4) return `${t.slice(0, -3)}y`;
  if (t.endsWith('ing') && t.length > 5) return t.slice(0, -3);
  if (t.endsWith('ed') && t.length > 4) return t.slice(0, -2);
  if (t.endsWith('es') && t.length > 4 && /(ch|sh|x|z|s)es$/.test(t)) return t.slice(0, -2);
  if (t.endsWith('s') && !t.endsWith('ss') && t.length > 3) return t.slice(0, -1);
  return t;
}

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'that', 'this', 'with', 'from', 'have', 'when', 'what', 'where',
  'into', 'your', 'only', 'just', 'must', 'should', 'never', 'always', 'about', 'they',
  'them', 'then', 'than', 'also', 'each', 'more', 'most', 'some', 'very', 'will', 'been',
  'were', 'being', 'does', 'done', 'make', 'made', 'over', 'such', 'there', 'their',
]);

/** Deduplicated lowercase terms with camelCase/snake_case splitting and normalization. */
export function trailTerms(text, max = 0) {
  const raw = String(text || '');
  const out = [];
  const seen = new Set();

  const push = (w) => {
    const norm = normTerm(w);
    // Check the word as written too: folding turns 'this' into 'thi', which is not in the list.
    if (!norm || norm.length < 2 || STOP_WORDS.has(norm) || STOP_WORDS.has(w.toLowerCase()) || seen.has(norm)) return;
    seen.add(norm);
    out.push(norm);
  };

  for (const token of raw.split(/[^a-zA-Z0-9_./-]+/)) {
    if (!token || token.length < 2) continue;
    const parts = splitIdentifier(token);
    if (parts.length > 1) {
      push(token.toLowerCase());
      for (const p of parts) push(p);
    } else if (parts.length) {
      push(parts[0]);
    }
    if (max > 0 && out.length >= max) break;
  }

  return max > 0 ? out.slice(0, max) : out;
}

function jaccard(setA, setB) {
  if (!setA.size || !setB.size) return 0;
  let inter = 0;
  for (const x of setA) {
    if (setB.has(x)) inter++;
  }
  return inter / (setA.size + setB.size - inter);
}

/** Detects status-diary notes ("PR #123 is open", "WIP", "not merged yet") that rot quickly. */
function looksLikeStatusLog(title, body) {
  const combined = `${title}\n${body}`.trim();
  const wordCount = combined.split(/\s+/).filter(Boolean).length;
  const statusRe =
    /\b(pr\s*#?\d+\s+(is\s+)?(open|merged|pushed|ready|pending|wip)|not\s+merged\s+yet|pushed\s+to\s+branch|work\s+in\s+progress|todo\s+later|finishing\s+the\s+pr)\b/i;
  const hasReason = /\b(because|since|so\s+that|otherwise|fails\s+with|causes|prevents|avoid|decided|why:|ruled\s+out)\b/i.test(
    body,
  );
  return statusRe.test(combined) && !hasReason && wordCount < 45;
}

/** Finds an existing active learning that this new note duplicates. */
export function repeatOf(input, existing = []) {
  if (input.replaces_id) return null;
  const titleLower = String(input.title || '').trim().toLowerCase();
  const inTitleTerms = new Set(trailTerms(input.title));
  const inBodyTerms = new Set(trailTerms(input.body));
  const inFiles = new Set((input.files || []).map((f) => f.toLowerCase()));

  for (const item of existing) {
    if (item.status !== 'active') continue;
    if (item.title.trim().toLowerCase() === titleLower) return item;

    const exTitleTerms = new Set(trailTerms(item.title));
    const titleSim = jaccard(inTitleTerms, exTitleTerms);
    if (titleSim >= 0.72) return item;

    if (inFiles.size > 0 && item.files?.length) {
      const sharesFile = item.files.some((f) => inFiles.has(f.toLowerCase()));
      if (sharesFile) {
        const exBodyTerms = new Set(trailTerms(item.body));
        if (titleSim >= 0.45 || jaccard(inBodyTerms, exBodyTerms) >= 0.55) {
          return item;
        }
      }
    }
  }
  return null;
}

/**
 * Runs Trail-Code's quality & safety gate before saving a memory.
 * Returns `{ problems, warnings, duplicateOf }`.
 */
export function gateLearning(input, existing = [], { skipQualityGate = false } = {}) {
  const problems = [];
  const warnings = [];

  // Secret check ALWAYS runs — never bypassed
  const secretErr = secretReason(`${input.title || ''}\n${input.description || ''}\n${input.body || ''}`);
  if (secretErr) problems.push(secretErr);

  const words = String(input.body || '')
    .trim()
    .split(/\s+/)
    .filter(Boolean).length;
  if (words > LONG_NOTE_WORDS) {
    warnings.push(
      `This learning is ${words} words (past ${LONG_NOTE_WORDS} words, agents tend to skim). Consider trimming to the core decision and reason.`,
    );
  }

  let dup = null;
  if (!skipQualityGate) {
    if (looksLikeStatusLog(input.title, input.body)) {
      problems.push(
        'Looks like a temporary status update rather than a durable learning. State what was decided and why (or pass force: true if intentional).',
      );
    }

    dup = repeatOf(input, existing);
    if (dup) {
      problems.push(
        `Repeats existing learning "${dup.title}" (id: ${dup.id}). Pass replaces_id: "${dup.id}" to supersede it, or edit the existing one.`,
      );
    }
  }

  return { problems, warnings, duplicateOf: dup };
}

/** Parses a unified git diff into files + added lines. */
export function parseUnifiedDiff(diffText) {
  const files = [];
  let current = null;
  let newLine = 0;
  let oldPath = '';

  for (const line of String(diffText || '').replace(/\r\n/g, '\n').split('\n')) {
    if (line.startsWith('--- ')) {
      oldPath = line.slice(4).trim().replace(/^a\//, '');
      continue;
    }
    if (line.startsWith('+++ ')) {
      const newPath = line.slice(4).trim().replace(/^b\//, '');
      // A deleted file has no new path, so it keeps its old one
      const rawPath = newPath === '/dev/null' ? oldPath : newPath;
      if (rawPath && rawPath !== '/dev/null') {
        current = { path: rawPath, added: [], removed: [] };
        files.push(current);
      }
      continue;
    }
    const hunk = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (hunk && current) {
      newLine = Number.parseInt(hunk[1], 10);
      continue;
    }
    if (!current) continue;
    if (line.startsWith('+') && !line.startsWith('+++')) {
      current.added.push({ line: newLine++, text: line.slice(1) });
    } else if (line.startsWith('-') && !line.startsWith('---')) {
      current.removed.push({ text: line.slice(1) });
    } else if (line.startsWith(' ')) {
      newLine++;
    }
  }
  return files;
}

function folderOf(p) {
  const idx = p.lastIndexOf('/');
  return idx === -1 ? '' : p.slice(0, idx).toLowerCase();
}

/**
 * Checks a unified diff (and/or changed file list) against live learnings, guardrails, and skills.
 * Mirrors Trail-Code's `checkLocally` / `trail check`:
 * - Surfaces conflicts (negated/prohibited patterns or always_follow rules touching changed files),
 * - Leads (learnings touching the same files/folders or sharing diff identifiers),
 * - Skills that apply to the changed area.
 */
export function checkDiffAgainstMemories({ diff = '', files = [], learnings = [], repo = '' }) {
  const parsedFiles = parseUnifiedDiff(diff);
  const fileSet = new Set([
    ...(Array.isArray(files) ? files : []).map((f) => String(f || '').trim()).filter(Boolean),
    ...parsedFiles.map((f) => f.path),
  ]);
  const changedFiles = [...fileSet];
  const changedFolders = new Set(changedFiles.map(folderOf).filter(Boolean));
  const addedAll = parsedFiles.flatMap((f) => f.added.map((a) => a.text));
  const diffTerms = new Set(trailTerms(addedAll.join('\n'), 120));

  const findings = [];
  const prohibitionRe = /\b(never|do\s+not|don't|must\s+not|avoid|forbidden|ruled\s+out)\b/i;

  for (const item of learnings) {
    if (item.status !== 'active') continue;
    if (repo && item.repo && item.repo.toLowerCase() !== repo.toLowerCase()) continue;

    const itemFiles = (item.files || []).map((f) => f.toLowerCase());
    const exactMatchedFiles = changedFiles.filter((cf) =>
      itemFiles.some((f) => f === cf.toLowerCase() || cf.toLowerCase().endsWith(`/${f}`)),
    );
    const folderMatchedFiles = exactMatchedFiles.length
      ? []
      : changedFiles.filter((cf) => {
          const cfDir = folderOf(cf);
          return cfDir && itemFiles.some((f) => folderOf(f) === cfDir);
        });

    const itemTerms = trailTerms(`${item.title} ${item.body}`);
    const overlappingTerms = itemTerms.filter((t) => diffTerms.has(t));

    const relevance =
      exactMatchedFiles.length * 10 +
      folderMatchedFiles.length * 4 +
      overlappingTerms.length * 2 +
      (item.always_follow ? 5 : 0);

    if (exactMatchedFiles.length === 0 && folderMatchedFiles.length === 0 && overlappingTerms.length < 2) {
      continue;
    }

    const isStrict =
      item.always_follow &&
      (exactMatchedFiles.length > 0 || (prohibitionRe.test(`${item.title} ${item.body}`) && overlappingTerms.length >= 2));

    const severity = isStrict
      ? 'conflict'
      : exactMatchedFiles.length > 0 || overlappingTerms.length >= 3
        ? 'lead'
        : 'follow';

    findings.push({
      severity,
      learning_id: item.id,
      kind: item.kind,
      always_follow: item.always_follow,
      title: item.title,
      author: item.author_name,
      matched_files: exactMatchedFiles.length ? exactMatchedFiles : folderMatchedFiles,
      matched_terms: overlappingTerms.slice(0, 6),
      excerpt: item.body.slice(0, 260),
      relevance,
    });
  }

  const sevOrder = { conflict: 0, lead: 1, follow: 2 };
  findings.sort((a, b) => sevOrder[a.severity] - sevOrder[b.severity] || b.relevance - a.relevance);
  const top = findings.slice(0, 20);

  return {
    passed: !top.some((f) => f.severity === 'conflict'),
    changed_files: changedFiles,
    checked_learnings: learnings.filter((l) => l.status === 'active').length,
    conflicts: top.filter((f) => f.severity === 'conflict'),
    leads: top.filter((f) => f.severity === 'lead'),
    follows: top.filter((f) => f.severity === 'follow'),
    findings: top,
  };
}

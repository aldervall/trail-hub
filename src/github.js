/**
 * Minimal GitHub App client (no dependencies): app JWT, cached installation
 * tokens, a small REST layer and webhook verification. The local AI reads code,
 * writes COMMENT reviews/issues, and can commit a guarded fix to a *new branch*
 * and open a PR. It never pushes to a repository's default branch.
 */

import { createHmac, createSign, timingSafeEqual } from 'node:crypto';

const b64url = (buf) => Buffer.from(buf).toString('base64url');

export function appJwt(github, now = Date.now()) {
  const iat = Math.floor(now / 1000) - 60;
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = b64url(JSON.stringify({ iat, exp: iat + 9 * 60, iss: String(github.appId) }));
  const signer = createSign('RSA-SHA256');
  signer.update(`${header}.${payload}`);
  return `${header}.${payload}.${b64url(signer.sign(github.privateKey))}`;
}

export function verifyWebhook(secret, rawBody, signature) {
  if (!secret || !signature || !String(signature).startsWith('sha256=')) return false;
  const expected = Buffer.from(`sha256=${createHmac('sha256', secret).update(rawBody).digest('hex')}`);
  const given = Buffer.from(String(signature));
  return expected.length === given.length && timingSafeEqual(expected, given);
}

const STATE_TTL_MS = 10 * 60_000;

/** Signed, expiring state for the install redirect (workspace + user). */
export function signState(secret, { workspaceId, userId }, now = Date.now()) {
  const body = b64url(JSON.stringify({ w: workspaceId, u: userId, e: now + STATE_TTL_MS }));
  const mac = createHmac('sha256', `github-state:${secret}`).update(body).digest('base64url');
  return `${body}.${mac}`;
}

export function readState(secret, state, now = Date.now()) {
  const [body, mac] = String(state || '').split('.');
  if (!body || !mac) return null;
  const expected = Buffer.from(createHmac('sha256', `github-state:${secret}`).update(body).digest('base64url'));
  const given = Buffer.from(mac);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
  try {
    const data = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (!data?.w || !data?.u || Number(data.e) < now) return null;
    return { workspaceId: data.w, userId: data.u, issuedAt: Number(data.e) - STATE_TTL_MS };
  } catch {
    return null;
  }
}

const TIMEOUT_MS = 30_000; // per attempt, the body included
const MAX_WAIT_MS = 5000; // a longer rate limit is remembered, not slept through
const MAX_LIMIT_MS = 60 * 60_000; // GitHub's limits last an hour at most

/**
 * Errors carry what a caller needs to know: `status` (GitHub answered), `limitedUntil` (rate
 * limited, ms), `timeout` or `network` (no answer), and `ambiguous`: a write GitHub may have done.
 */
export function createGitHubClient(github, { fetchImpl = fetch, timeoutMs = TIMEOUT_MS } = {}) {
  const limits = new Map(); // installationId ('' for the app itself) -> rate limited until
  const tokens = new Map(); // installationId -> { token, expiresAt }
  const api = github.apiUrl || 'https://api.github.com';

  /** One attempt: { r, text }. Throws when no complete answer came. */
  async function send(url, init, what) {
    try {
      const r = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
      return { r, text: await r.text() };
    } catch (cause) {
      const timeout = cause?.name === 'TimeoutError' || cause?.name === 'AbortError';
      const why = timeout ? `timed out after ${timeoutMs} ms` : `did not answer (${cause?.cause?.code || cause?.message || cause})`;
      throw Object.assign(new Error(`GitHub ${what}: ${why}`, { cause }), timeout ? { timeout } : { network: true });
    }
  }

  // `safe`: doing it twice changes nothing, so a lost answer is asked for once more.
  async function request(method, path, { token, body, accept, installation = '', safe = method === 'GET' } = {}) {
    const url = path.startsWith('http') ? path : `${api}${path}`;
    const what = `${method} ${path}`;
    let lost = 0;
    let limited = 0;
    while (true) {
      const until = limits.get(installation);
      if (until > Date.now()) {
        throw Object.assign(new Error(`GitHub ${what}: rate limited until ${new Date(until).toISOString()}`), { status: 429, limitedUntil: until });
      }
      let answer;
      try {
        answer = await send(
          url,
          {
            method,
            headers: {
              Accept: accept || 'application/vnd.github+json',
              'X-GitHub-Api-Version': '2022-11-28',
              'User-Agent': 'trail-hub-local-ai',
              Authorization: `Bearer ${token}`,
              ...(body ? { 'Content-Type': 'application/json' } : {}),
            },
            body: body ? JSON.stringify(body) : undefined,
          },
          what,
        );
      } catch (err) {
        if (!safe) throw Object.assign(err, { ambiguous: true });
        lost += 1;
        if (lost > 1) throw err;
        continue;
      }
      const { r, text } = answer;
      const header = (name) => r.headers?.get?.(name) || '';
      let limitedUntil = 0;
      if (r.status === 429 || (r.status === 403 && (header('x-ratelimit-remaining') === '0' || header('retry-after')))) {
        const reset = header('retry-after') ? Date.now() + Number(header('retry-after')) * 1000 : Number(header('x-ratelimit-reset') || 0) * 1000;
        const wait = Math.min(MAX_LIMIT_MS, Math.max(1000, reset - Date.now()));
        // A reset header that is not a number gives NaN, which a timer treats as "at once".
        limitedUntil = Date.now() + (Number.isFinite(wait) ? wait : 60_000);
        if (wait > MAX_WAIT_MS) limits.set(installation, limitedUntil);
        else if (limited < 2 && Number.isFinite(wait)) {
          limited += 1;
          await new Promise((resolve) => setTimeout(resolve, wait).unref?.());
          continue;
        }
      }
      let data = null;
      try {
        data = text ? JSON.parse(text) : null;
      } catch {
        data = text;
      }
      if (!r.ok) {
        const err = new Error(`GitHub ${what} → ${r.status}: ${data?.message || String(text).slice(0, 200)}`);
        err.status = r.status;
        err.reason = data?.message || '';
        if (limitedUntil) err.limitedUntil = limitedUntil;
        // A gateway error says nothing about whether the write behind it went through.
        if (r.status >= 500 && !safe) err.ambiguous = true;
        throw err;
      }
      return data;
    }
  }

  async function installationToken(installationId) {
    const cached = tokens.get(String(installationId));
    if (cached && cached.expiresAt - Date.now() > 5 * 60_000) return cached.token;
    const data = await request('POST', `/app/installations/${installationId}/access_tokens`, {
      token: appJwt(github),
      safe: true,
    });
    tokens.set(String(installationId), { token: data.token, expiresAt: Date.parse(data.expires_at) || Date.now() + 3_000_000 });
    return data.token;
  }

  const as = async (installationId, method, path, opts = {}) =>
    request(method, path, { ...opts, installation: String(installationId), token: await installationToken(installationId) });
  const repoPath = (fullName) => `/repos/${String(fullName).split('/').map(encodeURIComponent).join('/')}`;
  // GitHub ref URLs keep slashes as path separators (heads/feature/fix).
  const refPath = (ref) => String(ref).split('/').map(encodeURIComponent).join('/');

  return {
    installationToken,
    getInstallation: (installationId) => request('GET', `/app/installations/${installationId}`, { token: appJwt(github) }),
    async listInstallationRepos(installationId) {
      const repos = [];
      for (let page = 1; page <= 10; page += 1) {
        const data = await as(installationId, 'GET', `/installation/repositories?per_page=100&page=${page}`);
        repos.push(...(data?.repositories || []));
        if (!data?.repositories?.length || repos.length >= (data.total_count || 0)) break;
      }
      return repos;
    },
    getRepo: (installationId, fullName) => as(installationId, 'GET', repoPath(fullName)),
    async getTree(installationId, fullName, ref) {
      const data = await as(installationId, 'GET', `${repoPath(fullName)}/git/trees/${encodeURIComponent(ref)}?recursive=1`);
      return (data?.tree || []).filter((t) => t.type === 'blob');
    },
    /** Null when there is no such file. A missing branch or commit is an error: it says nothing about the file. */
    async getFile(installationId, fullName, path, ref) {
      const data = await as(
        installationId,
        'GET',
        `${repoPath(fullName)}/contents/${path.split('/').map(encodeURIComponent).join('/')}${ref ? `?ref=${encodeURIComponent(ref)}` : ''}`,
      ).catch((err) => (err.status === 404 && err.reason === 'Not Found' ? null : Promise.reject(err)));
      if (!data || Array.isArray(data) || data.type !== 'file') return null;
      let content = data.content;
      // The contents API leaves `content` empty (encoding "none") for files over 1 MB;
      // the blob API serves those, so fall back to it rather than returning empty text.
      if (!content && data.size > 0 && data.sha) {
        const blob = await as(installationId, 'GET', `${repoPath(fullName)}/git/blobs/${encodeURIComponent(data.sha)}`);
        if (blob?.encoding !== 'base64' || !blob.content) return null;
        content = blob.content;
      }
      return { path: data.path, size: data.size, sha: data.sha, text: Buffer.from(content || '', 'base64').toString('utf8') };
    },
    /** Did anything change under this path since then? */
    changedSince: async (installationId, fullName, { path, ref, since }) =>
      Boolean((await as(installationId, 'GET', `${repoPath(fullName)}/commits?per_page=1&sha=${encodeURIComponent(ref)}&path=${encodeURIComponent(path)}&since=${encodeURIComponent(since)}`))?.length),
    listOpenPulls: (installationId, fullName) =>
      as(installationId, 'GET', `${repoPath(fullName)}/pulls?state=open&per_page=100&sort=updated&direction=desc`),
    getPull: (installationId, fullName, number) => as(installationId, 'GET', `${repoPath(fullName)}/pulls/${number}`),
    getPullFiles: (installationId, fullName, number) =>
      as(installationId, 'GET', `${repoPath(fullName)}/pulls/${number}/files?per_page=100`),
    listIssues: (installationId, fullName, { labels = '', state = 'open' } = {}) =>
      as(installationId, 'GET', `${repoPath(fullName)}/issues?state=${state}&per_page=100${labels ? `&labels=${encodeURIComponent(labels)}` : ''}`),
    /** Always a plain COMMENT review: the local AI never approves or blocks a PR (it only merges its own). */
    createPullReview: (installationId, fullName, number, { commitId, body, comments = [] }) =>
      as(installationId, 'POST', `${repoPath(fullName)}/pulls/${number}/reviews`, {
        body: { commit_id: commitId, event: 'COMMENT', body, comments },
      }),
    /** The review on this commit whose text begins with `starts`, or null: after a lost answer to createPullReview. */
    findReview: async (installationId, fullName, number, { commitId, starts }) =>
      ((await as(installationId, 'GET', `${repoPath(fullName)}/pulls/${number}/reviews?per_page=100`)) || []).find(
        (r) => r.commit_id === commitId && String(r.body || '').startsWith(starts),
      ) || null,
    createIssue: (installationId, fullName, { title, body, labels = [] }) =>
      as(installationId, 'POST', `${repoPath(fullName)}/issues`, { body: { title, body, labels } }),
    getIssue: (installationId, fullName, number) => as(installationId, 'GET', `${repoPath(fullName)}/issues/${number}`),
    addAssignee: (installationId, fullName, number, login) =>
      as(installationId, 'POST', `${repoPath(fullName)}/issues/${number}/assignees`, { body: { assignees: [login] } }),
    createIssueComment: (installationId, fullName, number, body) =>
      as(installationId, 'POST', `${repoPath(fullName)}/issues/${number}/comments`, { body: { body } }),
    /** 👀 on the issue itself, or on one of its comments. */
    addReaction: (installationId, fullName, { number, commentId = '', content = 'eyes' }) =>
      as(
        installationId,
        'POST',
        commentId ? `${repoPath(fullName)}/issues/comments/${commentId}/reactions` : `${repoPath(fullName)}/issues/${number}/reactions`,
        { body: { content } },
      ),

    // Fix flow: read the base ref, branch from it, write files to that branch
    // only, then open a PR. No method here can force-push or target the base.
    getRef: (installationId, fullName, branch) =>
      as(installationId, 'GET', `${repoPath(fullName)}/git/ref/heads/${refPath(branch)}`),
    createRef: (installationId, fullName, { branch, sha }) =>
      as(installationId, 'POST', `${repoPath(fullName)}/git/refs`, { body: { ref: `refs/heads/${branch}`, sha } }),
    putFile: (installationId, fullName, { path, content, message, branch, sha = '' }) =>
      as(installationId, 'PUT', `${repoPath(fullName)}/contents/${path.split('/').map(encodeURIComponent).join('/')}`, {
        body: {
          message,
          content: (Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8')).toString('base64'),
          branch,
          ...(sha ? { sha } : {}),
        },
      }),
    createPull: (installationId, fullName, { title, head, base, body }) =>
      as(installationId, 'POST', `${repoPath(fullName)}/pulls`, { body: { title, head, base, body } }),
    /** The open PR from this branch, or null: after a lost answer to createPull. */
    findPull: async (installationId, fullName, branch) =>
      ((await as(installationId, 'GET', `${repoPath(fullName)}/pulls?state=open&head=${encodeURIComponent(`${String(fullName).split('/')[0]}:${branch}`)}`)) || []).find(
        (p) => p.head?.ref === branch,
      ) || null,

    // Merge flow: the reviewer merges only its own PRs, only when every check on
    // the head commit passed, and pins the head SHA so a moved head is refused.
    getCheckRuns: (installationId, fullName, sha) =>
      as(installationId, 'GET', `${repoPath(fullName)}/commits/${encodeURIComponent(sha)}/check-runs?per_page=100`),
    getCombinedStatus: (installationId, fullName, sha) =>
      as(installationId, 'GET', `${repoPath(fullName)}/commits/${encodeURIComponent(sha)}/status`),
    mergePull: (installationId, fullName, number, { sha, title = '', method = 'squash' }) =>
      as(installationId, 'PUT', `${repoPath(fullName)}/pulls/${number}/merge`, {
        body: { sha, merge_method: method, ...(title ? { commit_title: title } : {}) },
      }),
    /** How far head is from base: `behind_by`, and the `merge_base_commit` they share. */
    compare: (installationId, fullName, base, head) =>
      as(installationId, 'GET', `${repoPath(fullName)}/compare/${refPath(base)}...${refPath(head)}`),
    /** Merges a commit into a branch the AI made. False when they conflict. */
    mergeInto: (installationId, fullName, { branch, head, message }) =>
      as(installationId, 'POST', `${repoPath(fullName)}/merges`, { body: { base: branch, head, commit_message: message } }).then(
        () => true,
        (err) => (err.status === 409 ? false : Promise.reject(err)),
      ),
    updatePull: (installationId, fullName, number, fields) => as(installationId, 'PATCH', `${repoPath(fullName)}/pulls/${number}`, { body: fields }),
    getPullCommits: (installationId, fullName, number) => as(installationId, 'GET', `${repoPath(fullName)}/pulls/${number}/commits?per_page=100`),
    /** Only for issues the AI opened itself. reason: 'completed' or 'not_planned'. */
    closeIssue: (installationId, fullName, number, reason) =>
      as(installationId, 'PATCH', `${repoPath(fullName)}/issues/${number}`, { body: { state: 'closed', state_reason: reason } }),
    listTags: async (installationId, fullName) => (await as(installationId, 'GET', `${repoPath(fullName)}/tags?per_page=100`)) || [],
    /** Tags the commit and publishes the release. */
    createRelease: (installationId, fullName, { tag, sha, name, body }) =>
      as(installationId, 'POST', `${repoPath(fullName)}/releases`, { body: { tag_name: tag, target_commitish: sha, name, body } }),
    /** The release with this tag, or null: after a lost answer to createRelease. */
    findRelease: (installationId, fullName, tag) =>
      as(installationId, 'GET', `${repoPath(fullName)}/releases/tags/${encodeURIComponent(tag)}`).catch((err) => (err.status === 404 ? null : Promise.reject(err))),
    /** Merges the base branch into a PR's branch; refused if the head moved. */
    updateBranch: (installationId, fullName, number, sha) =>
      as(installationId, 'PUT', `${repoPath(fullName)}/pulls/${number}/update-branch`, { body: { expected_head_sha: sha } }),
    /** Deletes a branch the AI created; callers only pass `trail-local-ai/` branches. */
    deleteBranch: (installationId, fullName, branch) =>
      as(installationId, 'DELETE', `${repoPath(fullName)}/git/refs/heads/${refPath(branch)}`),
  };
}

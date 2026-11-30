/**
 * Pure helpers for the TV folder map: which top folder a path belongs to, GitHub
 * links for folders/files/PRs, and the treemap layout. No DOM, so it is unit-tested.
 */

const stripLine = (p) => String(p || '').replace(/:\d+$/, '');
const encodePath = (p) => String(p || '').split('/').filter(Boolean).map(encodeURIComponent).join('/');

/** First path segment, or '(root)' for a file at the top of the repo. */
export function topFolder(path) {
  const p = stripLine(path).replace(/^\/+/, '');
  const i = p.indexOf('/');
  return i < 0 ? '(root)' : p.slice(0, i);
}

export const baseName = (path) => stripLine(path).split('/').filter(Boolean).pop() || '';

/** Links into the repo on GitHub (or a GitHub Enterprise host) for a branch. */
export function githubUrls(web, repo, branch) {
  const root = `${String(web || 'https://github.com').replace(/\/+$/, '')}/${repo}`;
  const ref = encodePath(branch || 'main');
  return {
    repo: root,
    tree: (path) => (path && path !== '(root)' ? `${root}/tree/${ref}/${encodePath(path)}` : `${root}/tree/${ref}`),
    blob: (path) => {
      const line = String(path || '').match(/:(\d+)$/);
      return `${root}/blob/${ref}/${encodePath(stripLine(path))}${line ? `#L${line[1]}` : ''}`;
    },
    pull: (number) => `${root}/pull/${number}`,
  };
}

/**
 * Slice-and-dice treemap of the repo's top folders: the biggest folder takes the
 * left column, the next one the top right, the rest share the bottom row. More than
 * `max` folders: the smallest are merged into one "…" block (not a link).
 * Returns [{ path, files, audited, pct, merged?, x, y, w, h }].
 */
export function layoutTreemap(folders, { w = 236, h = 150, gap = 4, leftW = 108, max = 5 } = {}) {
  let list = (folders || []).filter((f) => f && f.files > 0).map((f) => ({ ...f }));
  if (list.length > max) {
    const keep = list.slice(0, max - 1);
    const rest = list.slice(max - 1);
    keep.push({ path: '…', files: rest.reduce((n, f) => n + f.files, 0), audited: rest.reduce((n, f) => n + f.audited, 0), merged: true });
    list = keep;
  }
  const pct = (f) => (f.files ? Math.round((f.audited / f.files) * 100) : 0);
  const place = (f, x, y, bw, bh) => ({ ...f, pct: pct(f), x, y, w: bw, h: bh });
  if (!list.length) return [];
  if (list.length === 1) return [place(list[0], 0, 0, w, h)];
  const rightX = leftW + gap;
  const rightW = w - rightX;
  if (list.length === 2) return [place(list[0], 0, 0, leftW, h), place(list[1], rightX, 0, rightW, h)];
  const topH = Math.round(h * 0.44);
  const out = [place(list[0], 0, 0, leftW, h), place(list[1], rightX, 0, rightW, topH)];
  const small = list.slice(2);
  const sw = (rightW - gap * (small.length - 1)) / small.length;
  small.forEach((f, i) => out.push(place(f, rightX + i * (sw + gap), topH + gap, sw, h - topH - gap)));
  return out;
}

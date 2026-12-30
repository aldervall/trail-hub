/**
 * Raises the patch number in a repo's version files, for repos where the team
 * asked the AI to do that with every change. Text in, text out: only the version
 * itself changes, so formatting and comments stay as they were.
 */

const PLAIN = /^(v?)(\d+)\.(\d+)\.(\d+)$/;
const JSON_VERSION = /("version"\s*:\s*")([^"]*)(")/g;
const MANIFESTS = ['package.json', 'pyproject.toml', 'Cargo.toml', 'VERSION'];
const LOCKS = { 'package.json': 'package-lock.json', 'pyproject.toml': 'uv.lock', 'Cargo.toml': 'Cargo.lock' };

const baseName = (path) => path.slice(path.lastIndexOf('/') + 1);
const dirName = (path) => (path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '');
const join = (dir, name) => (dir ? `${dir}/${name}` : name);
/** A file's folder and every folder above it, nearest first; '' is the repo root. */
const upwards = (dir) => {
  const dirs = [dir];
  while (dirs.at(-1)) dirs.push(dirName(dirs.at(-1)));
  return dirs;
};

/** 1.2.3 → 1.2.4; '' for anything but a plain x.y.z (pre-releases are a person's call). */
export function nextPatch(version) {
  const m = PLAIN.exec(version || '');
  return m ? `${m[1]}${m[2]}.${m[3]}.${Number(m[4]) + 1}` : '';
}

/** Is plain version a higher than plain version b? */
export function isNewer(a, b) {
  const [x, y] = [PLAIN.exec(a || ''), PLAIN.exec(b || '')];
  if (!x || !y) return false;
  for (const i of [2, 3, 4]) if (Number(x[i]) !== Number(y[i])) return Number(x[i]) > Number(y[i]);
  return false;
}

function parse(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** The [project] / [tool.poetry] / [package] table that names the package, as a slice of the text. */
function tomlTable(text) {
  for (const m of text.matchAll(/^\[(?:project|tool\.poetry|package)\][^\n]*\n/gm)) {
    const start = m.index + m[0].length;
    const next = text.slice(start).search(/^\[/m);
    const body = next < 0 ? text.slice(start) : text.slice(start, start + next);
    const version = /^(version\s*=\s*["'])([^"'\n]*)["']/m.exec(body);
    if (!version) continue;
    return { at: start + version.index + version[1].length, version: version[2], name: /^name\s*=\s*["']([^"'\n]+)["']/m.exec(body)?.[1] || '' };
  }
  return null;
}

export function readVersion(path, text) {
  const name = baseName(path);
  if (name === 'VERSION') return text.trim();
  if (name.endsWith('.json')) return String(parse(text)?.version ?? '');
  return tomlTable(text)?.version || '';
}

/** The text with its own version set to `to`, or '' when it could not be placed for certain. */
export function writeVersion(path, text, to) {
  const from = readVersion(path, text);
  if (!from) return '';
  const name = baseName(path);
  if (name === 'VERSION') return text.replace(from, () => to);
  if (name.endsWith('.json')) {
    // A nested "version" may come first: take the one that changes the top-level value.
    for (const m of text.matchAll(JSON_VERSION)) {
      if (m[2] !== from) continue;
      const out = text.slice(0, m.index) + m[1] + to + m[3] + text.slice(m.index + m[0].length);
      if (parse(out)?.version === to) return out;
    }
    return '';
  }
  const { at } = tomlTable(text);
  return text.slice(0, at) + to + text.slice(at + from.length);
}

/** The lock file with this package's own entry moved to `to`; unchanged when it has none. */
function writeLock(lockPath, text, { dir, name, from, to }) {
  if (lockPath.endsWith('.json')) {
    const lockDir = dirName(lockPath);
    const key = lockDir ? dir.slice(lockDir.length + 1) : dir; // '' = the lock's own package
    const own = (lock) => [key ? null : lock?.version, lock?.packages?.[key]?.version].filter((v) => v === to).length;
    let out = text;
    let pos = key ? text.indexOf(`"${key}": {`) : 0;
    if (pos < 0) return text;
    // The package's entries come first from here: its own version, then packages[""].
    for (let i = 0; i < 2; i += 1) {
      const m = /("version"\s*:\s*")([^"]*)"/.exec(out.slice(pos));
      if (!m) break;
      const at = pos + m.index + m[1].length;
      const tried = out.slice(0, at) + to + out.slice(at + m[2].length);
      if (m[2] === from && own(parse(tried)) > own(parse(out))) out = tried;
      pos = at;
    }
    return out;
  }
  const names = new Set([name, name.toLowerCase().replace(/[-_.]+/g, '-')]); // uv.lock normalizes names
  return text.replace(/(\[\[package\]\]\r?\nname = "([^"]+)"\r?\nversion = ")([^"]+)"/g, (all, head, pkg, version) =>
    names.has(pkg) && version === from ? `${head}${to}"` : all,
  );
}

/**
 * The version files to raise for a change: the repo's own (in the root) when it has a
 * version, since that is what a version check compares; else those nearest each changed
 * file. Plus their lock files. A version already above the base's is left alone.
 * `align` sets the version to the base's instead, so merging the base in cannot
 * conflict on that line.
 * `read(path)` and `readBase(path)` resolve to { text, sha } or null.
 * `found` is false when no plain x.y.z version covers the change.
 */
export async function planVersionBumps({ changed, paths, read, readBase, align = false }) {
  const have = new Set(paths);
  const files = new Map(); // path -> { path, content, sha, from, to }
  const current = async (path) => files.get(path) || read(path).then((f) => f && { path, content: f.text, sha: f.sha });
  const manifests = new Set();
  for (const file of changed) {
    for (const dir of ['', ...upwards(dirName(file))]) {
      const here = [];
      for (const name of MANIFESTS) {
        const path = join(dir, name);
        if (have.has(path) && nextPatch(readVersion(path, (await current(path))?.content || ''))) here.push(path);
      }
      here.forEach((path) => manifests.add(path));
      if (here.length) break;
    }
  }
  for (const path of manifests) {
    const file = await current(path);
    const from = readVersion(path, file.content);
    const base = await readBase(path);
    const baseVersion = base && readVersion(path, base.text);
    if (!base || isNewer(from, baseVersion)) continue; // a new package, or already raised
    const to = align ? baseVersion : nextPatch(isNewer(baseVersion, from) ? baseVersion : from);
    if (!to || to === from) continue; // the base may have no version to align to
    const content = writeVersion(path, file.content, to);
    if (!content) continue;
    files.set(path, { ...file, content, from, to });
    const lockName = LOCKS[baseName(path)];
    const lockPath = lockName && upwards(dirName(path)).map((dir) => join(dir, lockName)).find((p) => have.has(p));
    const lock = lockPath && (await current(lockPath));
    if (!lock) continue;
    const name = path.endsWith('.toml') ? tomlTable(file.content).name : '';
    const locked = writeLock(lockPath, lock.content, { dir: dirName(path), name, from, to });
    if (locked !== lock.content) files.set(lockPath, { ...lock, content: locked, from, to });
  }
  return { files: [...files.values()], found: manifests.size > 0 };
}

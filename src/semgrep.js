/**
 * Semgrep as a deterministic first pass for PR reviews. The small local model
 * is bad at *finding* issues in a diff but fine at judging one that is handed
 * to it, so we scan the changed files here and give it the findings to verify.
 * Applies to every project; it is skipped quietly when the binary is missing.
 *
 * (The official semgrep MCP server takes whole file contents as tool arguments,
 * which a ~2B model cannot do reliably, so this runs inside the hub instead.)
 */

import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, normalize, isAbsolute } from 'node:path';

const MAX_STDOUT = 4_000_000;
// Current Semgrep levels plus the older ERROR / WARNING / INFO names.
const SEVERITY = { CRITICAL: 'high', HIGH: 'high', ERROR: 'high', MEDIUM: 'medium', WARNING: 'medium', LOW: 'low', INFO: 'low' };

/** Safe relative path inside the scan dir, or '' if it tries to escape. */
function safeRelative(path) {
  const clean = normalize(String(path || '')).replace(/^(\.\/)+/, '');
  return !clean || isAbsolute(clean) || clean.startsWith('..') ? '' : clean;
}

/** Semgrep `--json` output -> [{ path, line, severity, rule, message }]. */
export function parseSemgrep(stdout) {
  let data;
  try {
    data = JSON.parse(stdout);
  } catch {
    return [];
  }
  return (Array.isArray(data?.results) ? data.results : [])
    .map((r) => ({
      path: String(r.path || '').replace(/^\.\//, ''),
      line: Number(r.start?.line) || 0,
      severity: SEVERITY[String(r.extra?.severity || '').toUpperCase()] || 'low',
      rule: String(r.check_id || '').split('.').slice(-2).join('.'),
      message: String(r.extra?.message || '').replace(/\s+/g, ' ').trim().slice(0, 300),
    }))
    .filter((f) => f.path && f.line > 0);
}

export function createSemgrep(config, { spawnImpl = spawn } = {}) {
  const cfg = config?.semgrep || {};
  let missing = false; // the binary is not installed: stop trying

  /** @param files [{ path, text }] @returns {{ available, findings }} */
  async function scan(files) {
    if (cfg.enabled === false || missing) return { available: false, findings: [] };
    const dir = mkdtempSync(join(tmpdir(), 'trail-semgrep-'));
    try {
      let written = 0;
      for (const f of files.slice(0, cfg.maxFiles || 12)) {
        const rel = safeRelative(f.path);
        if (!rel) continue;
        mkdirSync(dirname(join(dir, rel)), { recursive: true });
        writeFileSync(join(dir, rel), String(f.text || ''));
        written += 1;
      }
      if (!written) return { available: true, findings: [] };

      const args = ['scan', '--json', '--quiet', '--metrics', 'off', '--disable-version-check', '--timeout', '10'];
      for (const c of cfg.configs?.length ? cfg.configs : ['p/default']) args.push('--config', c);
      args.push('.');

      const stdout = await new Promise((resolve, reject) => {
        const child = spawnImpl(cfg.bin || 'semgrep', args, {
          cwd: dir,
          // Never hand the hub's own environment to the scanner.
          env: { PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin', HOME: dir, SEMGREP_SEND_METRICS: 'off' },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let out = '';
        const timer = setTimeout(() => {
          child.kill('SIGKILL');
          reject(new Error('semgrep timed out'));
        }, cfg.timeoutMs || 90_000);
        child.stdout.setEncoding('utf8');
        child.stdout.on('data', (c) => {
          if (out.length < MAX_STDOUT) out += c;
        });
        child.on('error', (err) => {
          clearTimeout(timer);
          reject(err);
        });
        // Exit 1 just means "findings"; any other non-zero exit is a failed scan.
        child.on('close', (code) => {
          clearTimeout(timer);
          if (code === 0 || code === 1) resolve(out);
          else reject(new Error(`semgrep failed (exit ${code})`));
        });
      });
      // No usable JSON is a broken scanner, not a clean scan (JSON.parse throws into the catch).
      if (!Array.isArray(JSON.parse(stdout)?.results)) throw new Error('semgrep returned no results list');
      return { available: true, findings: parseSemgrep(stdout) };
    } catch (err) {
      if (err?.code === 'ENOENT') missing = true;
      return { available: false, findings: [], error: String(err?.message || err) };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  return { scan };
}

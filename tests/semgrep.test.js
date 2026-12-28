import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createSemgrep, parseSemgrep } from '../src/semgrep.js';

const RESULT = JSON.stringify({
  results: [
    { check_id: 'javascript.lang.security.audit.eval-detected', path: 'src/parse.js', start: { line: 2 }, extra: { severity: 'ERROR', message: 'Detected   eval\nuse.' } },
    { check_id: 'x', path: '', start: { line: 1 }, extra: {} },
  ],
});

function fakeSpawn(out, { error = null, code = 1 } = {}) {
  return () => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stdout.setEncoding = () => {};
    child.kill = () => {};
    setImmediate(() => {
      if (error) return child.emit('error', error);
      child.stdout.emit('data', out);
      child.emit('close', code);
    });
    return child;
  };
}

describe('semgrep pre-scan', () => {
  it('parses results into compact findings and drops malformed ones', () => {
    const found = parseSemgrep(RESULT);
    assert.equal(found.length, 1);
    assert.deepEqual(found[0], { path: 'src/parse.js', line: 2, severity: 'high', rule: 'audit.eval-detected', message: 'Detected eval use.' });
    assert.deepEqual(parseSemgrep('not json'), []);
  });

  it('maps current and older severity names', () => {
    const severityOf = (severity) => parseSemgrep(JSON.stringify({
      results: [{ check_id: 'x', path: 'a.js', start: { line: 1 }, extra: { severity } }],
    }))[0].severity;
    for (const s of ['CRITICAL', 'HIGH', 'ERROR', 'critical']) assert.equal(severityOf(s), 'high', s);
    for (const s of ['MEDIUM', 'WARNING']) assert.equal(severityOf(s), 'medium', s);
    for (const s of ['LOW', 'INFO', 'OTHER', undefined]) assert.equal(severityOf(s), 'low', String(s));
  });

  it('scans files and returns findings', async () => {
    const sg = createSemgrep({ semgrep: { enabled: true } }, { spawnImpl: fakeSpawn(RESULT) });
    const r = await sg.scan([{ path: 'src/parse.js', text: 'eval(x)' }, { path: '../escape.js', text: 'x' }]);
    assert.equal(r.available, true);
    assert.equal(r.findings.length, 1);
  });

  it('is quietly unavailable when semgrep is not installed', async () => {
    let spawns = 0;
    const sg = createSemgrep({ semgrep: { enabled: true } }, {
      spawnImpl: (...a) => {
        spawns += 1;
        return fakeSpawn('', { error: Object.assign(new Error('nope'), { code: 'ENOENT' }) })(...a);
      },
    });
    assert.equal((await sg.scan([{ path: 'a.js', text: 'x' }])).available, false);
    assert.equal((await sg.scan([{ path: 'a.js', text: 'x' }])).available, false);
    assert.equal(spawns, 1, 'does not retry a missing binary');
  });

  it('reports a failed run as unavailable, not as a clean scan', async () => {
    const clean = JSON.stringify({ results: [] });
    const scan = (out, code) =>
      createSemgrep({ semgrep: { enabled: true } }, { spawnImpl: fakeSpawn(out, { code }) }).scan([{ path: 'a.js', text: 'x' }]);
    for (const [out, code] of [['', 0], ['not json', 1], ['{}', 0], [clean, 2]]) {
      const r = await scan(out, code);
      assert.equal(r.available, false);
      assert.deepEqual(r.findings, []);
      assert.ok(r.error);
    }
    assert.deepEqual(await scan(clean, 0), { available: true, findings: [] });
  });

  it('can be disabled', async () => {
    const sg = createSemgrep({ semgrep: { enabled: false } }, { spawnImpl: () => assert.fail('spawned') });
    assert.equal((await sg.scan([{ path: 'a.js', text: 'x' }])).available, false);
  });
});

describe('Semgrep in the posted review', async () => {
  const { semgrepSection, semgrepPrompt } = await import('../src/github-review.js');
  const hit = { path: 'src/parse.js', line: 2, severity: 'high', rule: 'audit.eval-detected', message: 'Detected eval().' };

  it('lists findings with severity, location and rule', () => {
    const text = semgrepSection({ ran: true, hits: [hit] });
    assert.match(text, /Semgrep found 1 issue on added lines/);
    assert.match(text, /\*\*HIGH\*\* `src\/parse\.js:2` — Detected eval\(\)\. \(`audit\.eval-detected`\)/);
    assert.match(semgrepSection({ ran: true, hits: [hit, hit] }), /2 issues/);
  });

  it('says so when Semgrep ran clean, and stays silent when it did not run', () => {
    assert.match(semgrepSection({ ran: true, hits: [] }), /Semgrep: no findings/);
    assert.equal(semgrepSection({ ran: false, hits: [] }), '');
  });

  it('still gives the model compact prompt lines', () => {
    assert.equal(semgrepPrompt([hit]), '- src/parse.js:2 [high] audit.eval-detected: Detected eval().');
  });
});

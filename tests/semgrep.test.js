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

function fakeSpawn(out, { error = null } = {}) {
  return () => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stdout.setEncoding = () => {};
    child.kill = () => {};
    setImmediate(() => {
      if (error) return child.emit('error', error);
      child.stdout.emit('data', out);
      child.emit('close', 1);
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

  it('can be disabled', async () => {
    const sg = createSemgrep({ semgrep: { enabled: false } }, { spawnImpl: () => assert.fail('spawned') });
    assert.equal((await sg.scan([{ path: 'a.js', text: 'x' }])).available, false);
  });
});

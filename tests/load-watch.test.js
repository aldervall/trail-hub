import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const source = fileURLToPath(new URL('../android-tv/src/se/aldervall/trail/tv/LoadWatch.java', import.meta.url));
const hasJava = ['javac', 'java'].every((cmd) => spawnSync(cmd, ['-version']).status === 0);

// LoadWatch is package-private, so the check lives in the same package.
const check = `package se.aldervall.trail.tv;

public class LoadWatchCheck {
    public static void main(String[] args) {
        LoadWatch watch = new LoadWatch();
        watch.begin();
        watch.pageStarted();
        watch.progressed(50);
        watch.hung();
        watch.begin();
        System.out.println(watch.progressed(100));
        watch.pageStarted();
        System.out.println(watch.progressed(20));
        System.out.println(watch.progressed(40));
        System.out.println(watch.progressed(40));
    }
}
`;

test('TV LoadWatch ignores late progress from the load before', { skip: !hasJava && 'needs a JDK' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'load-watch-'));
  try {
    const checkFile = join(dir, 'LoadWatchCheck.java');
    writeFileSync(checkFile, check);
    execFileSync('javac', ['-d', dir, source, checkFile]);
    const out = execFileSync('java', ['-cp', dir, 'se.aldervall.trail.tv.LoadWatchCheck'], { encoding: 'utf8' });
    const [late, first, second, repeated] = out.trim().split(/\s+/);
    assert.equal(late, 'false', 'progress before pageStarted() does not count');
    assert.equal(first, 'true', 'the new load gets further at 20 percent');
    assert.equal(second, 'true', 'the new load gets further at 40 percent');
    assert.equal(repeated, 'false', 'the same percentage is not progress');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

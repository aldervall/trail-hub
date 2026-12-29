import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, get } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serveStaticFile } from '../src/http-utils.js';

describe('serveStaticFile', () => {
  // Larger than the socket buffers, so an aborted download stops partway through the file.
  const content = Buffer.alloc(32 * 1024 * 1024, 'trail-hub');
  let dir;
  let server;
  let url;
  let source;

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), 'trail-static-'));
    writeFileSync(join(dir, 'big.apk'), content);
    server = createServer((req, res) => {
      res.on('pipe', (stream) => { source = stream; });
      serveStaticFile(res, dir, 'big.apk');
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    url = `http://127.0.0.1:${server.address().port}/big.apk`;
  });

  after(() => {
    server.close();
    server.closeAllConnections();
    rmSync(dir, { recursive: true, force: true });
  });

  it('closes the file when the client leaves partway through', { timeout: 10_000 }, async () => {
    const req = get(url);
    req.on('error', () => {});
    const [res] = await once(req, 'response');
    res.on('error', () => {});
    await once(res, 'data');
    res.destroy();

    if (!source.closed) await once(source, 'close');
    assert.equal(source.destroyed, true);
    assert.ok(source.bytesRead < content.length, 'the download was cut short');
  });

  it('still sends the whole file on a complete download', { timeout: 10_000 }, async () => {
    const res = await fetch(url);
    assert.equal(res.status, 200);
    const body = Buffer.from(await res.arrayBuffer());
    assert.ok(body.equals(content), 'the full file contents arrive');
  });
});

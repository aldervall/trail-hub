import { createReadStream, existsSync, statSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { extname, join, normalize, resolve } from 'node:path';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.apk': 'application/vnd.android.package-archive',
};

export function sendJson(res, status, data, extraHeaders = {}) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    ...extraHeaders,
  });
  res.end(body);
}

export function sendText(res, status, text, contentType = 'text/plain; charset=utf-8', extraHeaders = {}) {
  res.writeHead(status, {
    'Content-Type': contentType,
    'Content-Length': Buffer.byteLength(text),
    ...extraHeaders,
  });
  res.end(text);
}

export async function readJsonBody(req, maxBytes = 10 * 1024 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) {
      const err = new Error('Payload too large');
      err.status = 413;
      throw err;
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    const err = new Error('Invalid JSON body');
    err.status = 400;
    throw err;
  }
}

export function makeCookieHeader(name, value, { maxAge, secure = false, httpOnly = true, sameSite = 'Lax' } = {}) {
  const parts = [`${name}=${encodeURIComponent(value)}`, 'Path=/'];
  if (maxAge !== undefined) parts.push(`Max-Age=${Math.floor(maxAge)}`);
  if (httpOnly) parts.push('HttpOnly');
  if (sameSite) parts.push(`SameSite=${sameSite}`);
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

export function serveStaticFile(res, baseDir, relPath) {
  const safeRel = normalize(relPath).replace(/^(\.\.(\/|\\|$))+/, '');
  const fullPath = resolve(baseDir, safeRel);
  if (!fullPath.startsWith(resolve(baseDir))) {
    sendText(res, 403, 'Forbidden');
    return true;
  }
  if (!existsSync(fullPath) || !statSync(fullPath).isFile()) {
    return false;
  }
  const ext = extname(fullPath).toLowerCase();
  res.writeHead(200, {
    'Content-Type': MIME[ext] || 'application/octet-stream',
    'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=300',
  });
  const stream = createReadStream(fullPath);
  // The 200 headers are already written, so a failed read can only drop this response.
  stream.on('error', () => res.destroy());
  // pipe() only unpipes when the client leaves early; destroy the stream so its file is closed.
  res.on('close', () => stream.destroy());
  stream.pipe(res);
  return true;
}

const ALLOWED_IMAGE_MIMES = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'image/svg+xml': '.svg',
  'image/gif': '.gif',
};

export function saveBase64Image(uploadsDir, dataUrl, maxBytes = 4 * 1024 * 1024) {
  const match = String(dataUrl || '').match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/);
  if (!match) {
    throw new Error('Expected a base64 image data URL (png, jpg, webp, svg, gif)');
  }
  const [, mime, b64] = match;
  const ext = ALLOWED_IMAGE_MIMES[mime];
  if (!ext) throw new Error(`Unsupported image type: ${mime}`);
  // Reject oversized input before decoding so we never allocate for it.
  if (b64.length > Math.ceil(maxBytes / 3) * 4 + 4) {
    throw new Error('Image must be non-empty and under 4MB');
  }
  const buf = Buffer.from(b64, 'base64');
  if (!buf.length || buf.length > maxBytes) {
    throw new Error('Image must be non-empty and under 4MB');
  }
  const filename = `${randomUUID()}${ext}`;
  writeFileSync(join(uploadsDir, filename), buf);
  return `/uploads/${filename}`;
}

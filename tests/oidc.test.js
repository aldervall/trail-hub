import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/server.js';
import { createSession, createUserWithStarterWorkspace } from '../src/auth.js';

function b64url(input) {
  return Buffer.from(input).toString('base64url');
}

function signRs256(privateKey, header, payload) {
  const h = b64url(JSON.stringify(header));
  const p = b64url(JSON.stringify(payload));
  const sig = sign('RSA-SHA256', Buffer.from(`${h}.${p}`), privateKey);
  return `${h}.${p}.${b64url(sig)}`;
}

describe('OIDC / Zitadel PKCE end-to-end', () => {
  let idpServer;
  let idpUrl;
  let app;
  let appUrl;
  let tempDir;
  let privKey;
  let pubJwk;
  const issuedCodes = new Map();

  before(async () => {
    const pair = generateKeyPairSync('rsa', { modulusLength: 2048 });
    privKey = pair.privateKey;
    pubJwk = { ...pair.publicKey.export({ format: 'jwk' }), kid: 'zitadel-key-1', use: 'sig', alg: 'RS256' };

    // Spin up a local mock Zitadel OIDC provider
    idpServer = createServer(async (req, res) => {
      const url = new URL(req.url, idpUrl);
      if (url.pathname === '/.well-known/openid-configuration') {
        const body = JSON.stringify({
          issuer: idpUrl,
          authorization_endpoint: `${idpUrl}/oauth/v2/authorize`,
          token_endpoint: `${idpUrl}/oauth/v2/token`,
          userinfo_endpoint: `${idpUrl}/oidc/v1/userinfo`,
          jwks_uri: `${idpUrl}/oauth/v2/keys`,
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(body);
      }

      if (url.pathname === '/oauth/v2/keys') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ keys: [pubJwk] }));
      }

      if (url.pathname === '/oauth/v2/token' && req.method === 'POST') {
        const chunks = [];
        for await (const c of req) chunks.push(c);
        const form = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
        const code = form.get('code');
        const verifier = form.get('code_verifier');
        const record = issuedCodes.get(code);
        if (!record) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ error: 'invalid_grant' }));
        }
        const expectedChallenge = b64url(createHash('sha256').update(verifier || '').digest());
        if (expectedChallenge !== record.codeChallenge) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ error: 'invalid_pkce_verifier' }));
        }

        const now = Math.floor(Date.now() / 1000);
        const idToken = signRs256(
          privKey,
          { alg: 'RS256', typ: 'JWT', kid: 'zitadel-key-1' },
          {
            iss: idpUrl,
            sub: record.sub,
            aud: 'trail-hub-client',
            nonce: record.nonce,
            iat: now,
            exp: now + 300,
            preferred_username: record.username,
            name: record.name,
            email: record.email,
          },
        );
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(
          JSON.stringify({
            access_token: `at_${code}`,
            token_type: 'Bearer',
            id_token: idToken,
          }),
        );
      }

      if (url.pathname === '/oidc/v1/userinfo') {
        const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
        const code = token.replace(/^at_/, '');
        const record = issuedCodes.get(code);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(
          JSON.stringify({
            sub: record.sub,
            preferred_username: record.username,
            name: record.name,
            email: record.email,
            'urn:zitadel:iam:org:project:roles': record.roles || {},
          }),
        );
      }

      res.writeHead(404);
      res.end('not found');
    });

    await new Promise((resolve) => idpServer.listen(0, '127.0.0.1', resolve));
    idpUrl = `http://127.0.0.1:${idpServer.address().port}`;

    tempDir = mkdtempSync(join(tmpdir(), 'trail-oidc-test-'));
    app = createApp({
      dataDir: tempDir,
      uploadsDir: join(tempDir, 'uploads'),
      dbPath: join(tempDir, 'trail.db'),
      port: 0,
      host: '127.0.0.1',
      publicUrl: 'https://trail.aldervall.se',
      cookieSecure: false,
      oidc: {
        enabled: true,
        issuer: idpUrl,
        clientId: 'trail-hub-client',
        clientSecret: '',
        scopes: 'openid profile email urn:zitadel:iam:org:project:roles',
        providerName: 'Zitadel',
        autoProvision: true,
        adminRole: 'admin',
        disableLocalLogin: true,
        redirectUri: 'https://trail.aldervall.se/api/v1/auth/oidc/callback',
      },
    });
    await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
    appUrl = `http://127.0.0.1:${app.server.address().port}`;
  });

  after(async () => {
    await app.close();
    await new Promise((resolve) => idpServer.close(resolve));
    rmSync(tempDir, { recursive: true, force: true });
  });

  async function completeLogin({ code, sub, username, name, email, roles }) {
    const start = await fetch(`${appUrl}/api/v1/auth/oidc/login`, { redirect: 'manual' });
    assert.equal(start.status, 302);
    const authRedirect = new URL(start.headers.get('location'));
    assert.equal(authRedirect.pathname, '/oauth/v2/authorize');
    assert.equal(authRedirect.searchParams.get('code_challenge_method'), 'S256');
    const state = authRedirect.searchParams.get('state');
    const nonce = authRedirect.searchParams.get('nonce');
    const codeChallenge = authRedirect.searchParams.get('code_challenge');
    const stateCookie = start.headers.get('set-cookie').split(';')[0];

    issuedCodes.set(code, { sub, username, name, email, roles, nonce, codeChallenge });

    const cb = await fetch(
      `${appUrl}/api/v1/auth/oidc/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`,
      { redirect: 'manual', headers: { Cookie: stateCookie } },
    );
    return cb;
  }

  it('reports OIDC enabled in /health and /api/v1/auth/status, and blocks local login when disabled', async () => {
    const status = await (await fetch(`${appUrl}/api/v1/auth/status`)).json();
    assert.equal(status.oidc.enabled, true);
    assert.equal(status.oidc.providerName, 'Zitadel');
    assert.equal(status.oidc.disableLocalLogin, true);

    const local = await fetch(`${appUrl}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'x', password: 'y' }),
    });
    assert.equal(local.status, 403);
  });

  it('provisions the first Zitadel user as admin with starter workspace and verifies PKCE + JWKS', async () => {
    const cb = await completeLogin({
      code: 'code-niklas-1',
      sub: 'zitadel-sub-1',
      username: 'niklas',
      name: 'Niklas Aldervall',
      email: 'niklas@aldervall.se',
      roles: { admin: { '12345': 'auth.aldervall.se' } },
    });
    assert.equal(cb.status, 302);
    assert.equal(cb.headers.get('location'), '/');

    const cookies = cb.headers.getSetCookie();
    const sessionCookie = cookies.find((c) => c.startsWith('trail_session=')).split(';')[0];
    assert.ok(sessionCookie);

    const me = await (
      await fetch(`${appUrl}/api/v1/auth/status`, { headers: { Cookie: sessionCookie } })
    ).json();
    assert.equal(me.authenticated, true);
    assert.equal(me.user.username, 'niklas');
    assert.equal(me.user.role, 'admin');

    const ws = await (
      await fetch(`${appUrl}/api/v1/workspaces`, { headers: { Cookie: sessionCookie } })
    ).json();
    assert.equal(ws.workspaces.length, 1);
  });

  it('provisions subsequent Zitadel users as members unless they hold the admin role, and rejects bad state', async () => {
    // Reject forged/mismatched state
    const badCb = await fetch(`${appUrl}/api/v1/auth/oidc/callback?code=fake&state=wrong`, {
      redirect: 'manual',
    });
    assert.equal(badCb.status, 302);
    assert.ok(badCb.headers.get('location').includes('auth_error='));

    // Second user without admin role -> member on default team
    const cb = await completeLogin({
      code: 'code-teammate-2',
      sub: 'zitadel-sub-2',
      username: 'alex',
      name: 'Alex Dev',
      email: 'alex@aldervall.se',
      roles: { developer: { '12345': 'auth.aldervall.se' } },
    });
    assert.equal(cb.status, 302);
    assert.equal(cb.headers.get('location'), '/');
    const sessionCookie = cb.headers
      .getSetCookie()
      .find((c) => c.startsWith('trail_session='))
      .split(';')[0];

    const me = await (
      await fetch(`${appUrl}/api/v1/auth/status`, { headers: { Cookie: sessionCookie } })
    ).json();
    assert.equal(me.user.username, 'alex');
    assert.equal(me.user.role, 'member');

    // Member should see the default team's workspace
    const ws = await (
      await fetch(`${appUrl}/api/v1/workspaces`, { headers: { Cookie: sessionCookie } })
    ).json();
    assert.equal(ws.workspaces.length, 1);
  });

  // A local account with a password, not connected to the provider.
  const localUser = (username, role = 'member') => {
    const { user } = createUserWithStarterWorkspace(app.db, { username, password: 'secret-pass', role });
    return { id: user.id, cookie: `trail_session=${createSession(app.db, user.id, 60_000).token}` };
  };
  const identities = (userId) => app.db.prepare('SELECT subject FROM oidc_identities WHERE user_id = ?').all(userId).map((r) => r.subject);
  const status = async (cookie) => (await fetch(`${appUrl}/api/v1/auth/status`, { headers: { Cookie: cookie } })).json();
  const errorOf = (cb) => new URL(cb.headers.get('location'), appUrl).searchParams.get('auth_error');
  const hasSession = (cb) => cb.headers.getSetCookie().some((c) => c.startsWith('trail_session='));

  /** Runs the connect flow; `callbackCookie` is who is signed in when the provider sends the browser back. */
  async function connect(cookie, { code, sub, username = 'someone', callbackCookie = cookie }) {
    const start = await fetch(`${appUrl}/api/v1/auth/oidc/link`, { method: 'POST', headers: { Cookie: cookie } });
    assert.equal(start.status, 200);
    const to = new URL((await start.json()).url);
    assert.equal(to.searchParams.get('prompt'), 'select_account');
    issuedCodes.set(code, { sub, username, name: username, email: '', nonce: to.searchParams.get('nonce'), codeChallenge: to.searchParams.get('code_challenge') });
    const stateCookie = start.headers.get('set-cookie').split(';')[0];
    return fetch(`${appUrl}/api/v1/auth/oidc/callback?code=${code}&state=${encodeURIComponent(to.searchParams.get('state'))}`, {
      redirect: 'manual',
      headers: { Cookie: [stateCookie, callbackCookie].filter(Boolean).join('; ') },
    });
  }

  it('never signs a new identity in to an existing account with the same name', async () => {
    const admin = localUser('boss', 'admin');
    const tries = [
      { code: 'steal-1', sub: 'evil-1', username: 'boss', email: 'x@evil.example' },
      { code: 'steal-2', sub: 'evil-2', username: undefined, email: 'boss@evil.example' }, // the part before the @
      { code: 'steal-3', sub: 'evil-3', username: ' BOSS ', email: '', roles: { admin: {} } },
    ];
    for (const t of tries) {
      const cb = await completeLogin({ name: 'Boss', ...t });
      assert.match(errorOf(cb), /username "-?boss-?" already belongs to a Trail Hub account/, t.code);
      assert.equal(hasSession(cb), false);
    }
    assert.deepEqual(identities(admin.id), []);
  });

  it('still signs a connected user in, whatever the provider calls them now', async () => {
    const cb = await completeLogin({ code: 'again', sub: 'zitadel-sub-2', username: 'boss', name: 'Alex', email: '' });
    assert.equal(cb.headers.get('location'), '/');
    const cookie = cb.headers.getSetCookie().find((c) => c.startsWith('trail_session=')).split(';')[0];
    assert.equal((await status(cookie)).user.username, 'alex');
  });

  it('connects an identity to the account you are signed in to, and then signs in with it', async () => {
    const anna = localUser('anna');
    assert.equal((await status(anna.cookie)).oidc.canConnect, true);
    const cb = await connect(anna.cookie, { code: 'link-1', sub: 'anna-sub', username: 'other-name' });
    assert.equal(cb.headers.get('location'), '/?oidc_connected=1');
    assert.deepEqual(identities(anna.id), ['anna-sub']);
    assert.equal((await status(anna.cookie)).oidc.canConnect, false);
    const login = await completeLogin({ code: 'link-2', sub: 'anna-sub', username: 'other-name', name: 'Anna', email: '' });
    assert.equal(login.headers.get('location'), '/');
    const cookie = login.headers.getSetCookie().find((c) => c.startsWith('trail_session=')).split(';')[0];
    assert.equal((await status(cookie)).user.id, anna.id);
  });

  it('does not connect without the session that started it, or an identity someone else has', async () => {
    const bea = localUser('bea');
    const carl = localUser('carl');
    assert.match(errorOf(await connect(bea.cookie, { code: 'l-1', sub: 'bea-sub', callbackCookie: '' })), /Sign in to the account/);
    assert.match(errorOf(await connect(bea.cookie, { code: 'l-2', sub: 'bea-sub', callbackCookie: carl.cookie })), /Sign in to the account/);
    assert.match(errorOf(await connect(bea.cookie, { code: 'l-3', sub: 'zitadel-sub-1' })), /already connected to another/);
    assert.deepEqual([...identities(bea.id), ...identities(carl.id)], []);
    assert.equal((await fetch(`${appUrl}/api/v1/auth/oidc/link`, { method: 'POST' })).status, 401);
    assert.equal((await status('')).oidc.canConnect, false);
  });
});

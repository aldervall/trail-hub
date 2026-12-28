import {
  createHash,
  createHmac,
  createPublicKey,
  randomBytes,
  randomUUID,
  timingSafeEqual,
  verify as cryptoVerify,
} from 'node:crypto';
import {
  SESSION_COOKIE,
  authenticateRequest,
  createSession,
  createUserWithStarterWorkspace,
  hasAnyUsers,
  hashPassword,
  parseCookies,
} from './auth.js';
import { nowIso } from './db.js';
import { makeCookieHeader, sendJson } from './http-utils.js';

const OIDC_STATE_COOKIE = 'trail_oidc_state';

function b64urlDecode(str) {
  const pad = '='.repeat((4 - (str.length % 4)) % 4);
  return Buffer.from(str.replace(/-/g, '+').replace(/_/g, '/') + pad, 'base64');
}

function b64urlEncode(buf) {
  return Buffer.from(buf)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

function signStatePayload(secret, payload) {
  const encoded = b64urlEncode(JSON.stringify(payload));
  const sig = b64urlEncode(createHmac('sha256', secret).update(encoded).digest());
  return `${encoded}.${sig}`;
}

function verifyStatePayload(secret, cookieVal) {
  if (!cookieVal || !cookieVal.includes('.')) return null;
  const [encoded, sig] = cookieVal.split('.');
  if (!encoded || !sig) return null;
  const expected = b64urlEncode(createHmac('sha256', secret).update(encoded).digest());
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  try {
    const parsed = JSON.parse(b64urlDecode(encoded).toString('utf8'));
    if (!parsed || typeof parsed !== 'object') return null;
    if (Date.now() > Number(parsed.exp || 0)) return null;
    return parsed;
  } catch {
    return null;
  }
}

const JWT_ALG_TO_HASH = {
  RS256: 'RSA-SHA256',
  RS384: 'RSA-SHA384',
  RS512: 'RSA-SHA512',
  ES256: 'SHA256',
  ES384: 'SHA384',
  ES512: 'SHA512',
  EdDSA: null,
};

function verifyJwtSignature(token, jwks) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) throw new Error('Malformed ID token');
  const [headerB64, payloadB64, sigB64] = parts;
  const header = JSON.parse(b64urlDecode(headerB64).toString('utf8'));
  const payload = JSON.parse(b64urlDecode(payloadB64).toString('utf8'));

  if (!Object.hasOwn(JWT_ALG_TO_HASH, header.alg)) {
    throw new Error(`Unsupported ID token algorithm: ${header.alg}`);
  }

  const keys = Array.isArray(jwks?.keys) ? jwks.keys : [];
  const candidates = header.kid
    ? keys.filter((k) => k.kid === header.kid)
    : keys.filter((k) => !k.use || k.use === 'sig');
  if (!candidates.length) {
    throw new Error('No matching JWK found for ID token');
  }

  const signingInput = Buffer.from(`${headerB64}.${payloadB64}`, 'utf8');
  const signature = b64urlDecode(sigB64);
  const algName = JWT_ALG_TO_HASH[header.alg];

  let ok = false;
  for (const jwk of candidates) {
    try {
      const pubKey = createPublicKey({ key: jwk, format: 'jwk' });
      const verifyOpts = header.alg.startsWith('ES')
        ? { key: pubKey, dsaEncoding: 'ieee-p1363' }
        : pubKey;
      if (cryptoVerify(algName, signingInput, verifyOpts, signature)) {
        ok = true;
        break;
      }
    } catch {
      /* try next candidate */
    }
  }
  if (!ok) {
    throw new Error('Invalid ID token signature');
  }
  return { header, payload };
}

function extractRoles(claims) {
  const roles = new Set();
  const add = (v) => {
    const s = String(v || '').trim().toLowerCase();
    if (s) roles.add(s);
  };

  // Zitadel project roles: { "admin": { "orgId": "domain" }, ... }
  const zitadelRoles = claims['urn:zitadel:iam:org:project:roles'];
  if (zitadelRoles && typeof zitadelRoles === 'object') {
    for (const roleKey of Object.keys(zitadelRoles)) add(roleKey);
  }

  // Generic OIDC roles / groups arrays
  for (const field of ['roles', 'groups', 'role']) {
    const val = claims[field];
    if (Array.isArray(val)) val.forEach(add);
    else if (typeof val === 'string') add(val);
  }
  return roles;
}

function redirect(res, location, cookies = []) {
  const headers = { Location: location };
  if (cookies.length) headers['Set-Cookie'] = cookies;
  res.writeHead(302, headers);
  res.end();
}

export function createOidcHandler(db, config, fetchImpl = fetch) {
  let discoveryCache = null;
  let jwksCache = null;

  async function getDiscovery() {
    if (discoveryCache && Date.now() < discoveryCache.expiresAt) {
      return discoveryCache.doc;
    }
    const url = `${config.oidc.issuer}/.well-known/openid-configuration`;
    const r = await fetchImpl(url, { headers: { Accept: 'application/json' } });
    if (!r.ok) {
      throw new Error(`OIDC discovery failed (${r.status}) at ${url}`);
    }
    const doc = await r.json();
    discoveryCache = { doc, expiresAt: Date.now() + 10 * 60_000 };
    return doc;
  }

  async function getJwks(jwksUri, forceRefresh = false) {
    if (!forceRefresh && jwksCache && Date.now() < jwksCache.expiresAt) {
      return jwksCache.doc;
    }
    const r = await fetchImpl(jwksUri, { headers: { Accept: 'application/json' } });
    if (!r.ok) {
      throw new Error(`Failed to fetch JWKS (${r.status})`);
    }
    const doc = await r.json();
    jwksCache = { doc, expiresAt: Date.now() + 10 * 60_000 };
    return doc;
  }

  function provisionOrFindUser(claims) {
    const issuer = config.oidc.issuer;
    const sub = String(claims.sub || '').trim();
    if (!sub) throw new Error('OIDC claims missing sub');

    const email = String(claims.email || '').trim().toLowerCase();
    const preferred = String(
      claims.preferred_username || claims.nickname || (email ? email.split('@')[0] : '') || `user-${sub.slice(0, 8)}`,
    )
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, '-');
    const displayName = String(claims.name || claims.given_name || preferred).trim();

    const roles = extractRoles(claims);
    const adminRoleName = config.oidc.adminRole.toLowerCase();
    const hasAdminRole = Boolean(adminRoleName && roles.has(adminRoleName));

    // 1. Existing linked OIDC identity
    const linked = db
      .prepare(
        `SELECT u.id, u.username, u.display_name, u.role
         FROM oidc_identities oi
         JOIN users u ON u.id = oi.user_id
         WHERE oi.issuer = ? AND oi.subject = ?`,
      )
      .get(issuer, sub);

    if (linked) {
      if (hasAdminRole && linked.role !== 'admin') {
        db.prepare("UPDATE users SET role = 'admin' WHERE id = ?").run(linked.id);
        linked.role = 'admin';
      }
      return linked;
    }

    // 2. First user ever -> bootstrap as admin + starter team/workspace
    if (!hasAnyUsers(db)) {
      if (!config.oidc.autoProvision) {
        throw new Error('Auto-provisioning is disabled and no users exist');
      }
      const created = createUserWithStarterWorkspace(db, {
        username: preferred,
        password: randomBytes(24).toString('hex'),
        displayName,
        role: 'admin',
        teamName: config.defaultTeamName || 'My Team',
        workspaceName: 'Main Project',
      });
      db.prepare(
        'INSERT INTO oidc_identities (issuer, subject, user_id, email, created_at) VALUES (?, ?, ?, ?, ?)',
      ).run(issuer, sub, created.user.id, email, nowIso());
      return created.user;
    }

    // 3. The name is taken. A name proves nothing about who owns the account, so never
    // link here: the owner connects the two while signed in (handleLink).
    if (db.prepare('SELECT 1 FROM users WHERE username = ?').get(preferred)) {
      const provider = config.oidc.providerName;
      throw new Error(
        config.oidc.disableLocalLogin
          ? `The username "${preferred}" already belongs to a Trail Hub account that is not connected to this ${provider} sign-in. Ask an admin for help.`
          : `The username "${preferred}" already belongs to a Trail Hub account. If it is yours, sign in with its password and choose "Connect ${provider}" in the account menu. If not, ask an admin for help.`,
      );
    }

    // 4. Auto-provision new team member
    if (!config.oidc.autoProvision) {
      throw new Error(`No Trail Hub account exists for "${preferred}" and auto-provisioning is disabled`);
    }

    const userId = randomUUID();
    const role = hasAdminRole ? 'admin' : 'member';
    const ts = nowIso();
    db.prepare(
      'INSERT INTO users (id, username, display_name, password_hash, role, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(userId, preferred, displayName, hashPassword(randomBytes(24).toString('hex')), role, ts);

    db.prepare(
      'INSERT INTO oidc_identities (issuer, subject, user_id, email, created_at) VALUES (?, ?, ?, ?, ?)',
    ).run(issuer, sub, userId, email, ts);

    // Add to the first/default team so they can collaborate immediately
    const defaultTeam = db.prepare('SELECT id FROM teams ORDER BY created_at ASC LIMIT 1').get();
    if (defaultTeam) {
      db.prepare(
        'INSERT OR IGNORE INTO team_members (team_id, user_id, role, created_at) VALUES (?, ?, ?, ?)',
      ).run(defaultTeam.id, userId, role === 'admin' ? 'owner' : 'member', ts);
    }

    return { id: userId, username: preferred, display_name: displayName, role };
  }

  /** Connects a sign-in to an account its owner is signed in to. */
  function linkIdentity(claims, user) {
    const sub = String(claims.sub || '').trim();
    if (!sub) throw new Error('OIDC claims missing sub');
    const owner = db.prepare('SELECT user_id FROM oidc_identities WHERE issuer = ? AND subject = ?').get(config.oidc.issuer, sub);
    if (owner && owner.user_id !== user.id) {
      throw new Error(`This ${config.oidc.providerName} sign-in is already connected to another Trail Hub account`);
    }
    if (owner) return;
    db.prepare('INSERT INTO oidc_identities (issuer, subject, user_id, email, created_at) VALUES (?, ?, ?, ?, ?)').run(
      config.oidc.issuer,
      sub,
      user.id,
      String(claims.email || '').trim().toLowerCase(),
      nowIso(),
    );
  }

  /** Where to send the browser, and the signed cookie the callback checks. `linkUserId` marks a connect instead of a sign-in. */
  async function startFlow({ linkUserId = '' } = {}) {
    const doc = await getDiscovery();
    const state = b64urlEncode(randomBytes(24));
    const nonce = b64urlEncode(randomBytes(24));
    const codeVerifier = b64urlEncode(randomBytes(32));
    const codeChallenge = b64urlEncode(
      createHash('sha256').update(codeVerifier).digest(),
    );

    const signedCookie = signStatePayload(config.sessionSecret, {
      state,
      nonce,
      codeVerifier,
      ...(linkUserId ? { linkUserId } : {}),
      exp: Date.now() + 10 * 60_000,
    });

    const authUrl = new URL(doc.authorization_endpoint);
    authUrl.searchParams.set('client_id', config.oidc.clientId);
    authUrl.searchParams.set('redirect_uri', config.oidc.redirectUri);
    authUrl.searchParams.set('response_type', 'code');
    authUrl.searchParams.set('scope', config.oidc.scopes);
    authUrl.searchParams.set('state', state);
    authUrl.searchParams.set('nonce', nonce);
    authUrl.searchParams.set('code_challenge', codeChallenge);
    authUrl.searchParams.set('code_challenge_method', 'S256');
    // Let people see which provider account they connect, instead of silently using the current one.
    if (linkUserId) authUrl.searchParams.set('prompt', 'select_account');

    const cookieHeader = makeCookieHeader(OIDC_STATE_COOKIE, signedCookie, {
      maxAge: 600,
      secure: config.cookieSecure,
      sameSite: 'Lax',
    });
    return { url: authUrl.toString(), cookie: cookieHeader };
  }

  return {
    /** True when the user can already sign in through the provider. */
    isLinked: (userId) => Boolean(db.prepare('SELECT 1 FROM oidc_identities WHERE issuer = ? AND user_id = ?').get(config.oidc.issuer, userId)),

    /** Starts connecting the provider to the signed-in user. POST only: SameSite=Lax keeps other sites from starting it. */
    async handleLink(res, auth) {
      if (!config.oidc.enabled) return sendJson(res, 404, { error: 'OIDC is not configured' });
      if (auth.authType !== 'session') return sendJson(res, 403, { error: 'Sign in to Trail Hub in the browser first' });
      const { url, cookie } = await startFlow({ linkUserId: auth.user.id });
      return sendJson(res, 200, { url }, { 'Set-Cookie': cookie });
    },

    async handleLogin(req, res) {
      if (!config.oidc.enabled) {
        return redirect(res, '/?auth_error=OIDC+is+not+configured');
      }
      try {
        const { url, cookie } = await startFlow();
        return redirect(res, url, [cookie]);
      } catch (err) {
        return redirect(res, `/?auth_error=${encodeURIComponent(err.message || 'OIDC login failed')}`);
      }
    },

    async handleCallback(req, res, url) {
      if (!config.oidc.enabled) {
        return redirect(res, '/?auth_error=OIDC+is+not+configured');
      }
      const clearStateCookie = makeCookieHeader(OIDC_STATE_COOKIE, '', {
        maxAge: 0,
        secure: config.cookieSecure,
        sameSite: 'Lax',
      });

      try {
        const providerError = url.searchParams.get('error');
        if (providerError) {
          const desc = url.searchParams.get('error_description') || providerError;
          return redirect(res, `/?auth_error=${encodeURIComponent(desc)}`, [clearStateCookie]);
        }

        const code = url.searchParams.get('code');
        const state = url.searchParams.get('state');
        const cookies = parseCookies(req.headers.cookie);
        const saved = verifyStatePayload(config.sessionSecret, cookies[OIDC_STATE_COOKIE]);

        if (!code || !state || !saved || saved.state !== state) {
          return redirect(res, '/?auth_error=Invalid+or+expired+OIDC+login+state', [clearStateCookie]);
        }

        const doc = await getDiscovery();
        const form = new URLSearchParams({
          grant_type: 'authorization_code',
          code,
          redirect_uri: config.oidc.redirectUri,
          client_id: config.oidc.clientId,
          code_verifier: saved.codeVerifier,
        });
        if (config.oidc.clientSecret) {
          form.set('client_secret', config.oidc.clientSecret);
        }

        const tokenRes = await fetchImpl(doc.token_endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
          body: form.toString(),
        });
        const tokenData = await tokenRes.json().catch(() => ({}));
        if (!tokenRes.ok || !tokenData.id_token) {
          throw new Error(tokenData.error_description || tokenData.error || `Token exchange failed (${tokenRes.status})`);
        }

        // Verify ID token signature via provider JWKS (retry once with fresh JWKS on key rotation)
        let verified;
        try {
          const jwks = await getJwks(doc.jwks_uri, false);
          verified = verifyJwtSignature(tokenData.id_token, jwks);
        } catch {
          const jwks = await getJwks(doc.jwks_uri, true);
          verified = verifyJwtSignature(tokenData.id_token, jwks);
        }

        const claims = verified.payload;
        const expectedIssuer = (doc.issuer || config.oidc.issuer).replace(/\/+$/, '');
        const actualIssuer = String(claims.iss || '').replace(/\/+$/, '');
        if (actualIssuer !== expectedIssuer) {
          throw new Error('ID token issuer mismatch');
        }
        const audList = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
        if (!audList.includes(config.oidc.clientId)) {
          throw new Error('ID token audience mismatch');
        }
        if (claims.exp && Date.now() >= Number(claims.exp) * 1000 + 30_000) {
          throw new Error('ID token expired');
        }
        if (claims.nonce && claims.nonce !== saved.nonce) {
          throw new Error('ID token nonce mismatch');
        }

        // Enrich claims via userinfo endpoint when available
        let mergedClaims = { ...claims };
        if (doc.userinfo_endpoint && tokenData.access_token) {
          try {
            const uiRes = await fetchImpl(doc.userinfo_endpoint, {
              headers: {
                Authorization: `Bearer ${tokenData.access_token}`,
                Accept: 'application/json',
              },
            });
            if (uiRes.ok) {
              const ui = await uiRes.json();
              if (!ui.sub || ui.sub === claims.sub) {
                mergedClaims = { ...claims, ...ui };
              }
            }
          } catch {
            /* proceed with verified id_token claims */
          }
        }

        if (saved.linkUserId) {
          // Only for the person who started it, and still signed in to that account.
          const auth = authenticateRequest(db, req, config);
          if (auth?.authType !== 'session' || auth.user.id !== saved.linkUserId) {
            throw new Error('Sign in to the account you want to connect, then try again');
          }
          linkIdentity(mergedClaims, auth.user);
          return redirect(res, '/?oidc_connected=1', [clearStateCookie]);
        }

        const user = provisionOrFindUser(mergedClaims);
        const session = createSession(db, user.id, config.sessionTtlMs);
        const sessionCookie = makeCookieHeader(SESSION_COOKIE, session.token, {
          maxAge: config.sessionTtlMs / 1000,
          secure: config.cookieSecure,
          sameSite: 'Lax',
        });

        return redirect(res, '/', [clearStateCookie, sessionCookie]);
      } catch (err) {
        return redirect(
          res,
          `/?auth_error=${encodeURIComponent(err.message || 'OIDC authentication failed')}`,
          [clearStateCookie],
        );
      }
    },
  };
}

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import express from 'express';
import { PGlite } from '@electric-sql/pglite';
import pg from 'pg';

process.env.DATABASE_URL = '';
const database = new PGlite();
const query = (sql, params) => params?.length
  ? database.query(sql, params)
  : database.exec(sql).then(results => results.at(-1));
const originalPool = Object.getOwnPropertyDescriptor(pg, 'Pool');
Object.defineProperty(pg, 'Pool', {
  configurable: true,
  value: class {
    on() {}
    query(sql, params) { return query(sql, params); }
    async connect() { return { query, release() {} }; }
  },
});

const { initDb } = await import('../db.js');
const { initAuthDb, PgAuthStore } = await import('../authStore.js');
const { attachAuth, hashPassword } = await import('../auth.js');
const { loadConfig } = await import('../config.js');
const { normalizePortalProfile, evaluatePortalAccess } = await import('../portalOAuth.js');
Object.defineProperty(pg, 'Pool', originalPool);

function extractCookies(headers) {
  const raw = typeof headers.getSetCookie === 'function'
    ? headers.getSetCookie()
    : [headers.get('set-cookie')].filter(Boolean);
  const map = new Map();
  for (const item of raw) {
    const [pair] = item.split(';');
    const eq = pair.indexOf('=');
    if (eq > 0) map.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
  }
  return map;
}

test('Portal OAuth stays disabled and hidden by default without colliding with local login', async t => {
  const config = loadConfig({ AUTH_ENABLED: 'true' });
  assert.equal(config.portalOAuthEnabled, false);
  assert.throws(() => loadConfig({ AUTH_ENABLED: 'true', PORTAL_OAUTH_ENABLED: 'true' }), /PORTAL_OAUTH_CLIENT_ID/);

  const app = express();
  app.use(express.json());
  attachAuth(app, config, { async session() { return null; } });
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));

  const base = `http://127.0.0.1:${server.address().port}`;
  const sessionResp = await fetch(`${base}/api/auth/session`);
  const sessionJson = await sessionResp.json();
  assert.equal(sessionJson.enabled, true);
  assert.equal(sessionJson.portalLoginEnabled, false);
  assert.equal(sessionJson.portalLoginLabel, undefined);

  const startResp = await fetch(`${base}/api/auth/portal/start`, { redirect: 'manual' });
  assert.equal(startResp.status, 503);
});

test('normalizePortalProfile and evaluatePortalAccess handle flexible Portal payloads and role restrictions', () => {
  const profile = normalizePortalProfile({
    data: {
      user: {
        id: 7781,
        nik: 'BT-77810',
        full_name: 'Nadia Putri',
        email: 'Nadia.Putri@balitower.co.id',
        divisi: 'NOC & Core Network',
        jabatan: 'Network Lead',
        roles: ['staff', 'noc_lead'],
      },
    },
  });
  assert.equal(profile.portalId, '7781');
  assert.equal(profile.employeeId, 'BT-77810');
  assert.equal(profile.email, 'nadia.putri@balitower.co.id');
  assert.equal(profile.department, 'NOC & Core Network');
  assert.deepEqual(profile.roles, ['staff', 'noc_lead']);

  // Default permissive when no role restrictions configured yet
  assert.equal(evaluatePortalAccess(profile, {}).allowed, true);
  // Blocked when role policy excludes user
  assert.equal(evaluatePortalAccess(profile, { portalAllowedRoles: ['director'] }).allowed, false);
  // Allowed + mapped to super_admin when matching configured roles
  const decision = evaluatePortalAccess(profile, {
    portalAllowedRoles: ['noc_lead'],
    portalSuperAdminRoles: ['noc_lead'],
  });
  assert.equal(decision.allowed, true);
  assert.equal(decision.grantSuperAdmin, true);
});

test('Portal OAuth2 + PKCE JIT-provisions new users, links existing employees, preserves invite codes, and enforces active-session conflict', async t => {
  t.after(() => database.close());
  assert.equal(await initDb('postgresql://synthetic/portal-oauth'), true);
  await initAuthDb();
  const store = new PgAuthStore();

  // Give seeded local employee BT-10492 a local password to verify hybrid linking preserves it
  const existingPwHash = await hashPassword('LocalPassword2026!');
  await query('UPDATE balicall_auth_accounts SET password_hash = $1 WHERE employee_id = $2', [existingPwHash, 'BT-10492']);

  let nextPortalProfile = {
    sub: 'portal-user-501',
    nik: 'BT-50100',
    name: 'Dimas Pratama',
    email: 'dimas.pratama@balitower.co.id',
    department: 'IT Operations',
    position: 'Systems Engineer',
    roles: ['employee', 'ops_admin'],
  };
  let lastCodeVerifier = '';

  const mockFetch = async (url, options) => {
    if (url === 'https://portal.balitower.co.id/oauth/token') {
      const params = new URLSearchParams(options.body.toString());
      assert.equal(params.get('grant_type'), 'authorization_code');
      assert.equal(params.get('client_id'), 'balicall-portal-client');
      assert.equal(params.get('client_secret'), 'portal-secret-xyz');
      lastCodeVerifier = params.get('code_verifier') || '';
      assert.ok(lastCodeVerifier.length >= 43);
      return Response.json({ access_token: 'portal-access-tok-123', token_type: 'Bearer' });
    }
    if (url === 'https://portal.balitower.co.id/api/user') {
      assert.equal(options.headers.Authorization, 'Bearer portal-access-tok-123');
      return Response.json(nextPortalProfile);
    }
    throw new Error(`Unexpected fetch URL: ${url}`);
  };

  const config = loadConfig({
    AUTH_ENABLED: 'true',
    PORTAL_OAUTH_ENABLED: 'true',
    PORTAL_OAUTH_CLIENT_ID: 'balicall-portal-client',
    PORTAL_OAUTH_CLIENT_SECRET: 'portal-secret-xyz',
    PORTAL_ALLOWED_ROLES: 'employee,manager',
    PORTAL_OPERATIONS_ADMIN_ROLES: 'ops_admin',
  });

  const app = express();
  app.use(express.json());
  attachAuth(app, config, store, null, { fetchImpl: mockFetch });
  app.get('/api/private', (req, res) => res.json({ user: req.auth.user }));
  app.post('/api/private', (_req, res) => res.json({ ok: true }));

  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;

  // 1. Session advertises portalLoginEnabled: true
  const preSession = await (await fetch(`${base}/api/auth/session`)).json();
  assert.equal(preSession.portalLoginEnabled, true);
  assert.equal(preSession.portalLoginLabel, 'Masuk dengan Portal BaliTower');

  // 2. Start OAuth with inviteCode=k9x2p -> redirects to Portal with PKCE S256
  const startResp = await fetch(`${base}/api/auth/portal/start?inviteCode=k9x2p`, { redirect: 'manual' });
  assert.equal(startResp.status, 302);
  const authRedirect = new URL(startResp.headers.get('location'));
  assert.equal(authRedirect.origin + authRedirect.pathname, 'https://portal.balitower.co.id/oauth/authorize');
  assert.equal(authRedirect.searchParams.get('client_id'), 'balicall-portal-client');
  assert.equal(authRedirect.searchParams.get('code_challenge_method'), 'S256');
  const state = authRedirect.searchParams.get('state');
  const challenge = authRedirect.searchParams.get('code_challenge');
  const stateCookies = extractCookies(startResp.headers);
  const oauthCookie = `balicall_portal_oauth=${stateCookies.get('balicall_portal_oauth')}`;

  // 3. Callback with wrong state cookie fails CSRF check cleanly
  const forgedCb = await fetch(`${base}/api/auth/portal/callback?code=authcode1&state=${encodeURIComponent(state)}`, {
    redirect: 'manual',
    headers: { Cookie: 'balicall_portal_oauth=forged' },
  });
  assert.equal(forgedCb.status, 302);
  assert.match(forgedCb.headers.get('location'), /portalError=/);

  // 4. Fresh start + valid callback JIT-provisions BT-50100, grants operations_admin, and redirects to invited room K9X2P
  const start2 = await fetch(`${base}/api/auth/portal/start?inviteCode=k9x2p`, { redirect: 'manual' });
  const url2 = new URL(start2.headers.get('location'));
  const state2 = url2.searchParams.get('state');
  const challenge2 = url2.searchParams.get('code_challenge');
  const cookie2 = `balicall_portal_oauth=${extractCookies(start2.headers).get('balicall_portal_oauth')}`;

  const cb2 = await fetch(`${base}/api/auth/portal/callback?code=good_code&state=${encodeURIComponent(state2)}`, {
    redirect: 'manual',
    headers: { Cookie: cookie2, 'Sec-Fetch-Site': 'cross-site' },
  });
  assert.equal(cb2.status, 302);
  assert.equal(cb2.headers.get('location'), '/#/lobby?intent=join&code=K9X2P');
  assert.equal(createHash('sha256').update(lastCodeVerifier).digest('base64url'), challenge2);

  const sessionToken = extractCookies(cb2.headers).get('balicall_session');
  assert.ok(sessionToken, 'balicall_session cookie must be issued');
  const authedCookie = `balicall_session=${sessionToken}`;

  const activeSess = await (await fetch(`${base}/api/auth/session`, { headers: { Cookie: authedCookie } })).json();
  assert.equal(activeSess.user.employeeId, 'BT-50100');
  assert.equal(activeSess.user.email, 'dimas.pratama@balitower.co.id');
  assert.equal(activeSess.user.isOperationsAdmin, true);

  // Authenticated CSRF POST works identically to local password accounts
  const csrfPost = await fetch(`${base}/api/private`, {
    method: 'POST',
    headers: { Cookie: authedCookie, 'X-CSRF-Token': activeSess.csrfToken, 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
  assert.equal(csrfPost.status, 200);

  // 5. Second browser logging into the same Portal account triggers portalConflict=1 unless force=1 is passed
  const startConflict = await fetch(`${base}/api/auth/portal/start`, { redirect: 'manual' });
  const stateConflict = new URL(startConflict.headers.get('location')).searchParams.get('state');
  const cookieConflict = `balicall_portal_oauth=${extractCookies(startConflict.headers).get('balicall_portal_oauth')}`;
  const cbConflict = await fetch(`${base}/api/auth/portal/callback?code=code2&state=${encodeURIComponent(stateConflict)}`, {
    redirect: 'manual',
    headers: { Cookie: cookieConflict },
  });
  assert.equal(cbConflict.status, 302);
  assert.match(cbConflict.headers.get('location'), /portalConflict=1/);

  // Force takeover via ?force=1 revokes previous session and issues new session
  const startForce = await fetch(`${base}/api/auth/portal/start?force=1`, { redirect: 'manual' });
  const stateForce = new URL(startForce.headers.get('location')).searchParams.get('state');
  const cookieForce = `balicall_portal_oauth=${extractCookies(startForce.headers).get('balicall_portal_oauth')}`;
  const cbForce = await fetch(`${base}/api/auth/portal/callback?code=code3&state=${encodeURIComponent(stateForce)}`, {
    redirect: 'manual',
    headers: { Cookie: cookieForce },
  });
  assert.equal(cbForce.status, 302);
  assert.equal(cbForce.headers.get('location'), '/#/home');
  // First browser session was revoked
  const oldSess = await (await fetch(`${base}/api/auth/session`, { headers: { Cookie: authedCookie } })).json();
  assert.equal(oldSess.user, null);

  // 6. Existing local employee (rafli.aditya@balitower.co.id / BT-10492) links seamlessly in hybrid mode
  nextPortalProfile = {
    sub: 'portal-rafli-1',
    name: 'Rafli Aditya',
    email: 'rafli.aditya@balitower.co.id',
    department: 'NOC & Core Network',
    position: 'Network Operations Engineer',
    roles: ['employee'],
  };
  const startLink = await fetch(`${base}/api/auth/portal/start`, { redirect: 'manual' });
  const stateLink = new URL(startLink.headers.get('location')).searchParams.get('state');
  const cookieLink = `balicall_portal_oauth=${extractCookies(startLink.headers).get('balicall_portal_oauth')}`;
  const cbLink = await fetch(`${base}/api/auth/portal/callback?code=code4&state=${encodeURIComponent(stateLink)}`, {
    redirect: 'manual',
    headers: { Cookie: cookieLink },
  });
  const linkedToken = extractCookies(cbLink.headers).get('balicall_session');
  const linkedSess = await (await fetch(`${base}/api/auth/session`, { headers: { Cookie: `balicall_session=${linkedToken}` } })).json();
  assert.equal(linkedSess.user.employeeId, 'BT-10492');
  const { rows: [hybridRow] } = await query('SELECT auth_source, password_hash, portal_id FROM balicall_auth_accounts WHERE employee_id = $1', ['BT-10492']);
  assert.equal(hybridRow.auth_source, 'hybrid');
  assert.equal(hybridRow.portal_id, 'portal-rafli-1');
  assert.equal(hybridRow.password_hash, existingPwHash);
});

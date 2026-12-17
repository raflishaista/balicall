import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { isHttpsRequest } from './config.js';

const OAUTH_STATE_COOKIE = 'balicall_portal_oauth';
const STATE_TTL_MS = 10 * 60 * 1000;
const MAX_PENDING_STATES = 500;

export class PortalAuthError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.name = 'PortalAuthError';
    this.status = status;
  }
}

function firstString(...values) {
  for (const val of values) {
    if (typeof val === 'string' && val.trim()) return val.trim();
    if (typeof val === 'number' && Number.isFinite(val)) return String(val);
  }
  return '';
}

function parseRoles(raw) {
  const collected = [];
  const push = item => {
    if (!item) return;
    if (typeof item === 'string') {
      for (const part of item.split(',')) {
        const clean = part.trim().toLowerCase();
        if (clean) collected.push(clean);
      }
    } else if (typeof item === 'object') {
      const named = firstString(item.slug, item.code, item.name, item.role);
      if (named) collected.push(named.toLowerCase());
    }
  };
  if (Array.isArray(raw)) raw.forEach(push);
  else push(raw);
  return [...new Set(collected)];
}

/**
 * Normalizes user profile payloads from Portal BaliTower OAuth / OIDC / REST userinfo endpoints.
 * Handles flat OIDC claims as well as `{ data: { ... } }` or `{ user: { ... } }` wrappers.
 */
export function normalizePortalProfile(payload) {
  const root = payload && typeof payload === 'object' ? payload : {};
  const inner = (root.data && typeof root.data === 'object' && !Array.isArray(root.data))
    ? (root.data.user && typeof root.data.user === 'object' ? root.data.user : root.data)
    : (root.user && typeof root.user === 'object' ? root.user : root);

  const rawEmail = firstString(
    inner.email,
    inner.login_email,
    inner.mail,
    inner.upn,
    typeof inner.preferred_username === 'string' && inner.preferred_username.includes('@') ? inner.preferred_username : '',
  ).toLowerCase();

  if (!rawEmail || rawEmail.length > 128 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rawEmail)) {
    throw new PortalAuthError('Profil Portal tidak memiliki alamat email perusahaan yang valid.');
  }

  const rawPortalId = firstString(
    inner.sub,
    inner.portal_id,
    inner.portalId,
    inner.user_id,
    inner.userId,
    inner.id,
    inner.uid,
  ) || `email:${rawEmail}`;
  const portalId = rawPortalId.slice(0, 128);

  const candidateEmpId = firstString(
    inner.employee_id,
    inner.employeeId,
    inner.nik,
    inner.nip,
    inner.employee_code,
    inner.badge_id,
  ).replace(/[^A-Za-z0-9._-]/g, '').slice(0, 32);

  const employeeId = candidateEmpId || `PTL-${createHash('sha256').update(portalId).digest('hex').slice(0, 12).toUpperCase()}`;

  const composedName = [firstString(inner.given_name, inner.first_name), firstString(inner.family_name, inner.last_name)]
    .filter(Boolean)
    .join(' ');
  const name = (
    firstString(inner.name, inner.full_name, inner.fullName, inner.display_name, inner.displayName, composedName)
    || rawEmail.split('@')[0]
  ).slice(0, 128);

  const department = (
    firstString(inner.department, inner.department_name, inner.divisi, inner.division, inner.unit, inner.org_unit)
    || 'General'
  ).slice(0, 64);

  const position = (
    firstString(inner.position, inner.position_name, inner.jabatan, inner.title, inner.job_title, inner.role_name)
    || 'Employee'
  ).slice(0, 64);

  const roles = [
    ...new Set([
      ...parseRoles(inner.roles),
      ...parseRoles(inner.role),
      ...parseRoles(inner.portal_roles),
      ...parseRoles(inner.groups),
    ]),
  ];

  const statusStr = firstString(inner.status, inner.account_status, inner.employment_status).toLowerCase();
  const explicitlyInactive =
    ['inactive', 'disabled', 'suspended', 'terminated', 'blocked', 'nonaktif'].includes(statusStr) ||
    inner.active === false ||
    inner.is_active === false ||
    inner.isActive === false ||
    inner.enabled === false ||
    inner.suspended === true;

  return {
    portalId,
    employeeId,
    email: rawEmail,
    name,
    department,
    position,
    roles,
    active: !explicitlyInactive,
  };
}

/**
 * Central policy check for Portal BaliTower logins.
 * Update this function (or PORTAL_ALLOWED_ROLES / PORTAL_ALLOWED_DEPARTMENTS in .env)
 * once formal role restriction policies are assigned.
 */
export function evaluatePortalAccess(profile, config = {}) {
  if (!profile?.active) {
    return { allowed: false, reason: 'Akun Portal BaliTower Anda sedang tidak aktif.' };
  }

  const allowedRoles = (config.portalAllowedRoles || []).map(r => r.toLowerCase()).filter(Boolean);
  if (allowedRoles.length > 0) {
    const userRoles = new Set((profile.roles || []).map(r => r.toLowerCase()));
    if (!allowedRoles.some(role => userRoles.has(role))) {
      return { allowed: false, reason: 'Role akun Portal Anda belum memiliki akses ke BaliCall.' };
    }
  }

  const allowedDepartments = (config.portalAllowedDepartments || []).map(d => d.toLowerCase()).filter(Boolean);
  if (allowedDepartments.length > 0) {
    const dept = (profile.department || '').trim().toLowerCase();
    if (!allowedDepartments.includes(dept)) {
      return { allowed: false, reason: 'Departemen akun Portal Anda belum diizinkan mengakses BaliCall.' };
    }
  }

  const userRoles = new Set((profile.roles || []).map(r => r.toLowerCase()));
  const superAdminRoles = (config.portalSuperAdminRoles || []).map(r => r.toLowerCase()).filter(Boolean);
  const opsAdminRoles = (config.portalOperationsAdminRoles || []).map(r => r.toLowerCase()).filter(Boolean);

  return {
    allowed: true,
    grantSuperAdmin: superAdminRoles.some(r => userRoles.has(r)),
    grantOperationsAdmin: opsAdminRoles.some(r => userRoles.has(r)),
  };
}

function readCookie(req, name) {
  const raw = (req.headers.cookie || '')
    .split(';')
    .map(part => part.trim())
    .find(part => part.startsWith(`${name}=`))
    ?.slice(name.length + 1);
  return typeof raw === 'string' && raw.length > 0 ? raw : null;
}

function safeEqualStrings(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}

function sanitizeInviteCode(value) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed) return '';
  if (/^[A-Za-z0-9]{5}$/.test(trimmed)) return trimmed.toUpperCase();
  if (/^[A-Za-z0-9_-]{6,22}$/.test(trimmed)) return trimmed;
  return '';
}

function resolveCallbackUrl(req, config) {
  if (config.portalOAuthRedirectUri) return config.portalOAuthRedirectUri;
  const proto = isHttpsRequest(req) ? 'https' : 'http';
  const host = (req.get('x-forwarded-host') || req.get('host') || `localhost:${config.port || 3001}`).split(',')[0].trim();
  return `${proto}://${host}/api/auth/portal/callback`;
}

function buildFrontendRedirect({ inviteCode = '', error = '', conflictEmail = '' } = {}) {
  const query = new URLSearchParams();
  if (error) query.set('portalError', error);
  if (conflictEmail) {
    query.set('portalConflict', '1');
    query.set('portalEmail', conflictEmail);
  }
  if (inviteCode && (error || conflictEmail)) {
    query.set('code', inviteCode);
  }
  const search = query.toString() ? `?${query.toString()}` : '';
  const hash = /^[A-Za-z0-9]{5}$/.test(inviteCode)
    ? `#/lobby?intent=join&code=${inviteCode.toUpperCase()}`
    : inviteCode
      ? `#/lobby?intent=join&inviteCode=${encodeURIComponent(inviteCode)}`
      : '#/home';
  return `/${search}${hash}`;
}

export function attachPortalOAuthRoutes({
  router,
  config,
  store,
  guestAccess,
  fetchImpl = fetch,
  cookieName,
  guestCookieName,
  cookieToken,
  hashToken,
  cookieOptions,
  clearOptions,
}) {
  const pendingStates = new Map();

  const stateCookieOpts = req => ({
    httpOnly: true,
    sameSite: 'lax',
    secure: config.authCookieSecure || isHttpsRequest(req),
    path: '/api/auth/portal',
    maxAge: STATE_TTL_MS,
  });

  const clearStateCookieOpts = req => ({
    httpOnly: true,
    sameSite: 'lax',
    secure: config.authCookieSecure || isHttpsRequest(req),
    path: '/api/auth/portal',
  });

  router.get('/portal/start', (req, res) => {
    if (!config.authEnabled || !config.portalOAuthEnabled || !config.portalOAuthClientId) {
      return res.status(503).json({ error: 'Login Portal BaliTower belum diaktifkan.' });
    }

    const now = Date.now();
    for (const [key, entry] of pendingStates) {
      if (entry.expiresAt <= now) pendingStates.delete(key);
    }
    while (pendingStates.size >= MAX_PENDING_STATES) {
      const oldestKey = pendingStates.keys().next().value;
      if (!oldestKey) break;
      pendingStates.delete(oldestKey);
    }

    const state = randomBytes(32).toString('base64url');
    const verifier = randomBytes(32).toString('base64url');
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    const inviteCode = sanitizeInviteCode(typeof req.query.inviteCode === 'string' ? req.query.inviteCode : '');
    const force = req.query.force === '1' || req.query.force === 'true';
    const redirectUri = resolveCallbackUrl(req, config);

    pendingStates.set(state, {
      verifier,
      redirectUri,
      inviteCode,
      force,
      expiresAt: now + STATE_TTL_MS,
    });

    const authorizeUrl = new URL(config.portalOAuthAuthorizeUrl);
    authorizeUrl.searchParams.set('response_type', 'code');
    authorizeUrl.searchParams.set('client_id', config.portalOAuthClientId);
    authorizeUrl.searchParams.set('redirect_uri', redirectUri);
    if (config.portalOAuthScopes) {
      authorizeUrl.searchParams.set('scope', config.portalOAuthScopes);
    }
    authorizeUrl.searchParams.set('state', state);
    authorizeUrl.searchParams.set('code_challenge', challenge);
    authorizeUrl.searchParams.set('code_challenge_method', 'S256');

    res.cookie(OAUTH_STATE_COOKIE, state, stateCookieOpts(req));
    return res.redirect(authorizeUrl.toString());
  });

  router.get('/portal/callback', async (req, res, next) => {
    try {
      if (!config.authEnabled || !config.portalOAuthEnabled || !config.portalOAuthClientId) {
        return res.status(503).json({ error: 'Login Portal BaliTower belum diaktifkan.' });
      }

      const state = typeof req.query.state === 'string' ? req.query.state : '';
      const code = typeof req.query.code === 'string' ? req.query.code : '';
      const oauthError = typeof req.query.error === 'string' ? req.query.error : '';
      const cookieState = readCookie(req, OAUTH_STATE_COOKIE);
      res.clearCookie(OAUTH_STATE_COOKIE, clearStateCookieOpts(req));

      const pending = state ? pendingStates.get(state) : null;
      if (state) pendingStates.delete(state);

      const inviteCode = pending?.inviteCode || '';

      if (oauthError) {
        const msg = oauthError === 'access_denied'
          ? 'Login Portal BaliTower dibatalkan.'
          : 'Portal BaliTower menolak permintaan autentikasi.';
        return res.redirect(buildFrontendRedirect({ inviteCode, error: msg }));
      }

      if (!pending || pending.expiresAt <= Date.now() || !code || !cookieState || !safeEqualStrings(state, cookieState)) {
        return res.redirect(buildFrontendRedirect({
          inviteCode,
          error: 'Sesi autentikasi Portal sudah kedaluwarsa atau tidak valid. Silakan coba lagi.',
        }));
      }

      const tokenBody = new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: config.portalOAuthClientId,
        code,
        redirect_uri: pending.redirectUri,
        code_verifier: pending.verifier,
      });
      if (config.portalOAuthClientSecret) {
        tokenBody.set('client_secret', config.portalOAuthClientSecret);
      }

      const tokenResp = await fetchImpl(config.portalOAuthTokenUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
        },
        body: tokenBody,
        signal: AbortSignal.timeout(10000),
      });

      if (!tokenResp.ok) {
        return res.redirect(buildFrontendRedirect({
          inviteCode,
          error: 'Gagal menukar token autentikasi dengan Portal BaliTower.',
        }));
      }

      const tokenJson = await tokenResp.json();
      const accessToken = firstString(tokenJson?.access_token, tokenJson?.data?.access_token);
      if (!accessToken) {
        return res.redirect(buildFrontendRedirect({
          inviteCode,
          error: 'Respons Portal BaliTower tidak menyertakan access token.',
        }));
      }

      let rawProfile = tokenJson?.user || tokenJson?.data?.user || null;
      if (config.portalOAuthUserInfoUrl) {
        const profileResp = await fetchImpl(config.portalOAuthUserInfoUrl, {
          method: 'GET',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            Accept: 'application/json',
          },
          signal: AbortSignal.timeout(10000),
        });
        if (!profileResp.ok) {
          return res.redirect(buildFrontendRedirect({
            inviteCode,
            error: 'Gagal mengambil profil pengguna dari Portal BaliTower.',
          }));
        }
        rawProfile = await profileResp.json();
      }

      if (!rawProfile) {
        return res.redirect(buildFrontendRedirect({
          inviteCode,
          error: 'Profil pengguna Portal BaliTower kosong.',
        }));
      }

      let profile;
      try {
        profile = normalizePortalProfile(rawProfile);
      } catch (err) {
        const message = err instanceof PortalAuthError ? err.message : 'Format profil Portal BaliTower tidak dikenali.';
        return res.redirect(buildFrontendRedirect({ inviteCode, error: message }));
      }

      const accessDecision = evaluatePortalAccess(profile, config);
      if (!accessDecision.allowed) {
        return res.redirect(buildFrontendRedirect({
          inviteCode,
          error: accessDecision.reason || 'Akses Portal BaliTower ditolak oleh kebijakan role.',
        }));
      }

      if (typeof store.upsertPortalAccount !== 'function') {
        return res.redirect(buildFrontendRedirect({
          inviteCode,
          error: 'Penyimpanan akun Portal belum didukung pada database ini.',
        }));
      }

      const account = await store.upsertPortalAccount(profile, accessDecision);
      if (!account || account.status !== 'active') {
        return res.redirect(buildFrontendRedirect({
          inviteCode,
          error: 'Akun BaliCall Anda sedang dinonaktifkan.',
        }));
      }

      const previous = cookieToken(req);
      const previousHash = previous ? hashToken(previous) : null;
      if (typeof store.hasActiveSession === 'function') {
        const alreadyLoggedIn = await store.hasActiveSession(account.employee_id, previousHash);
        if (alreadyLoggedIn && !pending.force) {
          return res.redirect(buildFrontendRedirect({
            inviteCode,
            conflictEmail: account.login_email || profile.email,
          }));
        }
      }

      if (pending.force && typeof store.revokeAllForEmployee === 'function') {
        await store.revokeAllForEmployee(account.employee_id);
      } else if (previous) {
        await store.revoke(hashToken(previous));
      }

      const sessionToken = randomBytes(32).toString('base64url');
      if (await store.createSession(hashToken(sessionToken), account.employee_id, 8) === false) {
        return res.redirect(buildFrontendRedirect({
          inviteCode,
          error: 'Gagal membuat sesi login BaliCall dari akun Portal.',
        }));
      }

      const guestToken = cookieToken(req, guestCookieName);
      if (guestToken) {
        guestAccess?.revoke(guestToken);
        res.clearCookie(guestCookieName, clearOptions(req));
      }

      res.cookie(cookieName, sessionToken, cookieOptions(req));
      return res.redirect(buildFrontendRedirect({ inviteCode }));
    } catch (err) {
      return next(err);
    }
  });
}

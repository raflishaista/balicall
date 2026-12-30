import { createRoomCodeLimit } from './roomCodeLimit.js';
import { Router } from 'express';
import { promisify } from 'node:util';
import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { hashToken, publicUser, PgAuthStore } from './authStore.js';
import { isHttpsRequest } from './config.js';
import { attachPortalOAuthRoutes } from './portalOAuth.js';

const derive = promisify(scrypt);
const KDF = { N: 131072, r: 8, p: 1, maxmem: 192 * 1024 * 1024 };
const COOKIE = 'balicall_session';
const invalidLogin = 'Email atau kata sandi tidak sesuai.';
const invalidActivation = 'Kode aktivasi tidak valid atau sudah kedaluwarsa.';
const MAX_ACTIVE_PASSWORD_JOBS = 3;
const MAX_QUEUED_PASSWORD_JOBS = 32;
const PASSWORD_QUEUE_TIMEOUT_MS = 10000;
let passwordJobs = 0;
const passwordQueue = [];
function acquirePasswordSlot() {
  if (passwordJobs < MAX_ACTIVE_PASSWORD_JOBS) {
    passwordJobs++;
    return Promise.resolve();
  }
  if (passwordQueue.length >= MAX_QUEUED_PASSWORD_JOBS) {
    return Promise.reject(Object.assign(new Error('Layanan login sedang sibuk. Coba lagi sebentar.'), { status: 503 }));
  }
  return new Promise((resolve, reject) => {
    const entry = {
      resolve: () => { clearTimeout(entry.timer); resolve(); },
      timer: setTimeout(() => {
        const idx = passwordQueue.indexOf(entry);
        if (idx !== -1) passwordQueue.splice(idx, 1);
        reject(Object.assign(new Error('Layanan login sedang sibuk. Coba lagi sebentar.'), { status: 503 }));
      }, PASSWORD_QUEUE_TIMEOUT_MS),
    };
    passwordQueue.push(entry);
  });
}
function releasePasswordSlot() {
  const next = passwordQueue.shift();
  if (next) next.resolve();
  else passwordJobs--;
}
async function passwordWork(fn) {
  await acquirePasswordSlot();
  try { return await fn(); } finally { releasePasswordSlot(); }
}
export function validatePassword(password) {
  if (typeof password !== 'string' || [...password].length < 8 || [...password].length > 128) throw Object.assign(new Error('Kata sandi harus terdiri dari 8–128 karakter.'), { status: 400 });
}
export async function hashPassword(password) {
  validatePassword(password);
  return passwordWork(async () => {
    const salt = randomBytes(16).toString('hex'), hash = await derive(password, salt, 64, KDF);
    return 'scrypt$131072$8$1$' + salt + '$' + hash.toString('hex');
  });
}
export async function verifyPassword(password, encoded) {
  const parts = typeof encoded === 'string' ? encoded.split('$') : [];
  const valid = parts.length === 6 && parts.slice(0, 4).join('$') === 'scrypt$131072$8$1' && /^[a-f0-9]{32}$/.test(parts[4]) && /^[a-f0-9]{128}$/.test(parts[5]);
  return passwordWork(async () => {
    const hash = await derive(typeof password === 'string' ? password.slice(0, 1024) : '', valid ? parts[4] : '0'.repeat(32), 64, KDF);
    return valid && timingSafeEqual(hash, Buffer.from(parts[5], 'hex'));
  });
}
const wrap = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const emailOf = body => typeof body?.email === 'string' ? body.email.trim().toLowerCase().slice(0, 254) : '';
function cookieToken(req, name = COOKIE) {
  const value = (req.headers.cookie || '').split(';').map(x => x.trim()).find(x => x.startsWith(name + '='))?.slice(name.length + 1);
  return typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value) ? value : null;
}
const csrfFor = token => hashToken('balicall-csrf:' + token);
function csrfValid(req, token) {
  const supplied = req.get('X-CSRF-Token') || '', expected = csrfFor(token);
  return /^[a-f0-9]{64}$/.test(supplied) && timingSafeEqual(Buffer.from(supplied), Buffer.from(expected));
}
const PRIVATE_HOST_RE = /^(localhost|127\.0\.0\.1|\[::1\]|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[0-1])\.\d+\.\d+)$/;

export function isOriginAllowed(origin, config, req) {
  if (!origin) return req ? req.get('Sec-Fetch-Site') !== 'cross-site' : true;
  const cleanOrigin = origin.replace(/\/+$/, '');
  if (config?.corsOrigins?.includes(cleanOrigin) || config?.corsOrigins?.includes(origin)) return true;
  if (req) {
    const host = (req.get('x-forwarded-host') || req.get('host') || '').split(',')[0].trim();
    const proto = (req.get('x-forwarded-proto') || req.protocol || '').split(',')[0].trim();
    if (host && proto && (cleanOrigin === `${proto}://${host}` || origin === `${proto}://${host}`)) return true;
  }
  try {
    const url = new URL(origin);
    const allowedPorts = new Set(['5187', '5173', String(config?.port || 3001), '80', '443', '']);
    if (allowedPorts.has(url.port) && PRIVATE_HOST_RE.test(url.hostname)) {
      return true;
    }
  } catch { }
  return false;
}

export function attachAuth(app, config, injectedStore, guestAccess, { fetchImpl = fetch, limitRoomCode = createRoomCodeLimit() } = {}) {
  const store = injectedStore || new PgAuthStore();
  const enabled = config.authEnabled;
  const portalLoginEnabled = Boolean(enabled && config.portalOAuthEnabled && config.portalOAuthClientId);
  const portalLoginLabel = config.portalOAuthLabel || 'Masuk dengan Portal BaliTower';
  const cookieOptions = req => ({ httpOnly: true, sameSite: 'lax', secure: config.authCookieSecure || isHttpsRequest(req), path: '/', maxAge: 8 * 3600000 });
  const clearOptions = req => ({ httpOnly: true, sameSite: 'lax', secure: config.authCookieSecure || isHttpsRequest(req), path: '/' });
  const guestCookie = 'balicall_guest';
  const originAllowed = req => isOriginAllowed(req.get('Origin'), config, req);
  const router = Router();
  router.use((_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
  router.get('/session', wrap(async (req, res) => {
    if (!enabled) return res.json({ enabled: false, user: null, portalLoginEnabled: false });
    const token = cookieToken(req), user = token ? await store.session(hashToken(token)) : null;
    if (token && !user) res.clearCookie(COOKIE, clearOptions(req));
    const guestToken = cookieToken(req, guestCookie), guest = !user ? guestAccess?.session(guestToken) : null;
    res.json({
      enabled: true,
      user: user || guest || null,
      csrfToken: user ? csrfFor(token) : guest ? csrfFor(guestToken) : null,
      portalLoginEnabled,
      ...(portalLoginEnabled ? { portalLoginLabel } : {}),
    });
  }));
  attachPortalOAuthRoutes({
    router,
    config,
    store,
    guestAccess,
    fetchImpl,
    cookieName: COOKIE,
    guestCookieName: guestCookie,
    cookieToken,
    hashToken,
    cookieOptions,
    clearOptions,
  });
  router.use((req, res, next) => {
    if (!enabled) return res.status(503).json({ error: 'Login belum dikonfigurasi.' });
    if (!originAllowed(req)) return res.status(403).json({ error: 'Asal permintaan tidak diizinkan.' });
    next();
  });
  router.post('/login', wrap(async (req, res) => {
    const email = emailOf(req.body), password = req.body?.password;
    if (!email.includes('@') || typeof password !== 'string' || !password.length || password.length > 1024) return res.status(400).json({ error: 'Isi email dan kata sandi dengan benar.' });
    const account = await store.account(email);
    const verified = await verifyPassword(password, account?.password_hash);
    if (!verified || account?.status !== 'active') return res.status(401).json({ error: invalidLogin });
    const force = Boolean(req.body?.force);
    const previous = cookieToken(req);
    const previousHash = previous ? hashToken(previous) : null;
    if (typeof store.hasActiveSession === 'function') {
      const alreadyLoggedIn = await store.hasActiveSession(account.employee_id, previousHash);
      if (alreadyLoggedIn && !force) {
        return res.status(409).json({
          error: 'Akun ini sedang aktif di sesi atau perangkat lain. Keluar terlebih dahulu dari sesi aktif untuk dapat masuk kembali.',
          code: 'ACCOUNT_ALREADY_LOGGED_IN',
          alreadyLoggedIn: true,
          employeeId: account.employee_id,
          employeeName: account.display_name || account.name
        });
      }
    }
    if (force && typeof store.revokeAllForEmployee === 'function') {
      await store.revokeAllForEmployee(account.employee_id);
    } else if (previous) {
      await store.revoke(hashToken(previous));
    }
    const token = randomBytes(32).toString('base64url');
    if (await store.createSession(hashToken(token), account.employee_id, 8) === false) {
      return res.status(401).json({ error: invalidLogin });
    }
    const guestToken = cookieToken(req, guestCookie);
    if (guestToken) { guestAccess?.revoke(guestToken); res.clearCookie(guestCookie, clearOptions(req)); }
    res.cookie(COOKIE, token, cookieOptions(req)).json({ enabled: true, user: publicUser(account), csrfToken: csrfFor(token) });
  }));
  router.post('/guest', limitRoomCode, wrap(async (req, res) => {
    if (!guestAccess) return res.status(503).json({ error: 'Akses tamu belum tersedia.' });
    const employeeToken = cookieToken(req);
    if (employeeToken && await store.session(hashToken(employeeToken))) return res.status(409).json({ error: 'Keluar dari akun karyawan sebelum masuk sebagai tamu.' });
    const joined = await guestAccess.join(req.body);
    const previous = cookieToken(req, guestCookie); if (previous) guestAccess.revoke(previous);
    res.clearCookie(COOKIE, clearOptions(req));
    res.cookie(guestCookie, joined.token, cookieOptions(req)).json({ enabled: true, user: joined.user, csrfToken: csrfFor(joined.token) });
  }));
  router.post('/activate', wrap(async (req, res) => {
    const email = emailOf(req.body), code = req.body?.activationCode, password = req.body?.password;
    validatePassword(password);
    if (typeof code !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(code) || !await store.validInvite(email, hashToken(code))) return res.status(400).json({ error: invalidActivation });
    const encoded = await hashPassword(password);
    if (!await store.activate(email, hashToken(code), encoded)) return res.status(400).json({ error: invalidActivation });
    res.clearCookie(COOKIE, clearOptions(req)).json({ success: true, message: 'Kata sandi tersimpan. Silakan masuk.' });
  }));
  router.post('/request-activation', wrap(async (req, res) => {
    const email = emailOf(req.body);
    const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
    const password = req.body?.password;
    if (!name || name.length > 128) return res.status(400).json({ error: 'Nama lengkap diperlukan (maksimal 128 karakter).' });
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: 'Masukkan alamat email yang valid.' });
    validatePassword(password);
    const encoded = await hashPassword(password);
    const request = await store.createActivationRequest({ name, email, passwordHash: encoded });
    res.status(201).json({ success: true, request, message: 'Permintaan aktivasi berhasil dikirim. Tunggu persetujuan admin sebelum masuk.' });
  }));
  router.post('/logout', wrap(async (req, res) => {
    const token = cookieToken(req);
    const guestToken = cookieToken(req, guestCookie);
    if (guestToken && !csrfValid(req, guestToken)) return res.status(403).json({ error: 'Permintaan tidak valid. Muat ulang halaman.' });
    if (token && !csrfValid(req, token)) return res.status(403).json({ error: 'Permintaan tidak valid. Muat ulang halaman.' });
    if (token) await store.revoke(hashToken(token));
    if (guestToken) guestAccess?.revoke(guestToken);
    res.clearCookie(guestCookie, clearOptions(req));
    res.clearCookie(COOKIE, clearOptions(req)).json({ success: true });
  }));
  app.use('/api/auth', router);
  app.use('/api', wrap(async (req, res, next) => {
    if (!enabled) return next();
    if (req.path === '/health' || req.path === '/itproject/oauth/start' || req.path === '/itproject/status' || (config.itprojectProjectCreationTestEnabled && req.path.startsWith('/itproject/')) || (req.path === '/livekit/webhook' && req.method === 'POST')) return next();
    res.set('Cache-Control', 'no-store');
    const employeeToken = cookieToken(req), employee = employeeToken ? await store.session(hashToken(employeeToken)) : null;
    const guestToken = cookieToken(req, guestCookie), guest = !employee ? guestAccess?.session(guestToken) : null;
    const token = employee ? employeeToken : guestToken, user = employee || guest;
    if (!user) return res.status(401).json({ error: 'Silakan masuk untuk melanjutkan.', code: 'AUTH_REQUIRED' });
    if (guest) {
      const endpoint = req.path.match(/^\/meetings\/([^/]+)\/(transcript|presence|leave|audio|live-session|waiting-status|waiting-events|files|request-to-speak)$/);
      const fileDownload = req.path.match(/^\/meetings\/([^/]+)\/files\/[^/]+\/download$/);
      const breakoutAction = req.path.match(/^\/meetings\/([^/]+)\/breakout-rooms\/(?:[^/]+\/token|leave)$/);
      const pollVote = req.path.match(/^\/meetings\/([^/]+)\/polls\/vote$/);
      const pollList = req.path.match(/^\/meetings\/([^/]+)\/polls$/);
      const targetMeetingId = endpoint?.[1] || fileDownload?.[1] || breakoutAction?.[1] || pollVote?.[1] || pollList?.[1];
      const allowed = (req.method === 'POST' && req.path === '/token') || (targetMeetingId === guest.guestMeetingId && (
        (fileDownload || pollList) ? req.method === 'GET' : (breakoutAction || pollVote) ? req.method === 'POST' : (
          req.method === 'POST' && (endpoint[2] !== 'waiting-status' && endpoint[2] !== 'waiting-events')
          || (req.method === 'GET' && ['transcript', 'waiting-status', 'waiting-events', 'files'].includes(endpoint[2]))
        )
      ));
      if (!allowed) return res.status(403).json({ error: 'Akses tamu hanya untuk rapat yang diundang.' });
    }
    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) && (!originAllowed(req) || !csrfValid(req, token))) return res.status(403).json({ error: 'Permintaan tidak valid. Muat ulang halaman.', code: 'CSRF_INVALID' });
    req.auth = { user };
    next();
  }));
}

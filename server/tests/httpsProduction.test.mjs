import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig, resolveClientLivekitUrl } from '../config.js';
import { isOriginAllowed, hashPassword } from '../auth.js';
import { createApp } from '../app.js';

test('resolveClientLivekitUrl upgrades ws:// to same-origin wss://<host>/livekit over HTTPS', () => {
  const wsConfig = loadConfig({ LIVEKIT_URL: 'ws://10.17.101.232:7880', LIVEKIT_INTERNAL_URL: 'ws://127.0.0.1:7880' });
  const httpsHeaders = { 'x-forwarded-proto': 'https, http', 'x-forwarded-host': 'meet.balitower.co.id' };
  const fakeHttpsReq = { get: name => httpsHeaders[name.toLowerCase()], protocol: 'http', secure: false };
  assert.equal(resolveClientLivekitUrl(wsConfig, fakeHttpsReq), 'wss://meet.balitower.co.id/livekit');

  const fakeHttpReq = { get: () => undefined, protocol: 'http', secure: false };
  assert.equal(resolveClientLivekitUrl(wsConfig, fakeHttpReq), 'ws://10.17.101.232:7880');

  const wssSelfConfig = loadConfig({ LIVEKIT_URL: 'wss://meet.balitower.co.id/livekit' });
  assert.equal(wssSelfConfig.livekitInternalUrl, 'ws://127.0.0.1:7880');
});

test('isOriginAllowed handles multi-hop forwarded headers and rejects foreign domains', () => {
  const config = loadConfig({ AUTH_ENABLED: 'true', CORS_ORIGINS: 'http://localhost:5187' });
  const headers = { 'x-forwarded-proto': 'https, http', 'x-forwarded-host': 'meet.balitower.co.id' };
  const req = { get: name => headers[name.toLowerCase()], protocol: 'http' };
  assert.equal(isOriginAllowed('https://meet.balitower.co.id', config, req), true);
  assert.equal(isOriginAllowed('https://evil.example', config, req), false);
});

test('HTTPS forwarded login sets Secure cookie and /livekit HTTP proxy reaches internal SFU', async t => {
  const sfu = createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end(`sfu:${req.method}:${req.url}`);
  });
  sfu.listen(0, '127.0.0.1');
  await once(sfu, 'listening');

  const dir = await mkdtemp(join(tmpdir(), 'balicall-https-test-'));
  const password = 'Akun pengujian HTTPS 2026!';
  const account = {
    employee_id: 'BT-99001',
    name: 'Tester HTTPS',
    department: 'IT',
    position: 'QA',
    login_email: 'qa@balitower.co.id',
    status: 'active',
    password_hash: await hashPassword(password),
  };
  const sessions = new Map();
  const authStore = {
    async account(email) { return email === account.login_email ? account : null; },
    async session(hash) { return sessions.get(hash) || null; },
    async createSession(hash) { sessions.set(hash, { employeeId: account.employee_id, name: account.name, email: account.login_email, department: 'IT', position: 'QA' }); },
    async revoke(hash) { sessions.delete(hash); },
  };

  const config = {
    ...loadConfig({
      AUTH_ENABLED: 'true',
      LLM_PROVIDER: 'demo',
      LIVEKIT_URL: 'ws://10.17.101.232:7880',
      LIVEKIT_INTERNAL_URL: `ws://127.0.0.1:${sfu.address().port}`,
    }),
    dataFile: join(dir, 'meetings.json'),
  };
  const { app, close } = createApp(config, { authStore, livekitProbe: async () => [] });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');

  t.after(async () => {
    close();
    await new Promise(r => server.close(r));
    await new Promise(r => sfu.close(r));
    await rm(dir, { recursive: true, force: true });
  });

  const base = `http://127.0.0.1:${server.address().port}`;
  const loginRes = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: 'https://meet.balitower.co.id',
      'X-Forwarded-Proto': 'https',
      'X-Forwarded-Host': 'meet.balitower.co.id',
    },
    body: JSON.stringify({ email: account.login_email, password }),
  });
  assert.equal(loginRes.status, 200);
  const setCookie = loginRes.headers.get('set-cookie') || '';
  assert.match(setCookie, /Secure/i);
  assert.match(setCookie, /HttpOnly/i);

  const validateRes = await fetch(`${base}/livekit/rtc/v1/validate?access_token=abc`);
  assert.equal(validateRes.status, 200);
  assert.equal(await validateRes.text(), 'sfu:GET:/rtc/v1/validate?access_token=abc');
});

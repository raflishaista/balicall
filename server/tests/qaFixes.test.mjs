import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import { attachAuth, hashPassword } from '../auth.js';
import { loadConfig } from '../config.js';
import { readAdminSystem } from '../adminMonitoring.js';
import { createMcpReview } from '../mcpReview.js';
import { MeetingStore } from '../meetingStore.js';
import { createGuestAccess } from '../guestAccess.js';

test('P2 Login 503 fix: concurrent logins queue cleanly instead of rejecting with HTTP 503', async () => {
  const passwordHash = await hashPassword('CorrectHorseBattery9');
  let sessionCounter = 0;
  const fakeStore = {
    async account(email) {
      if (email === 'emp@balitower.co.id') {
        return {
          employee_id: 'BT-10001',
          display_name: 'Karyawan Uji',
          email: 'emp@balitower.co.id',
          department: 'IT',
          role: 'employee',
          status: 'active',
          password_hash: passwordHash,
        };
      }
      return null;
    },
    async hasActiveSession() {
      return false;
    },
    async createSession() {
      sessionCounter++;
      return true;
    },
  };

  const config = loadConfig({ AUTH_ENABLED: 'true' });
  const app = express();
  app.use(express.json());
  attachAuth(app, config, fakeStore);
  app.use((err, _req, res, _next) => {
    res.status(err.status || 500).json({ error: err.message });
  });

  const server = await new Promise(resolve => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const { port } = server.address();

  try {
    // Fire 6 simultaneous login requests (exceeds MAX_ACTIVE_PASSWORD_JOBS=3)
    const responses = await Promise.all(
      Array.from({ length: 6 }, () =>
        fetch(`http://127.0.0.1:${port}/api/auth/login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            email: 'emp@balitower.co.id',
            password: 'CorrectHorseBattery9',
          }),
        }),
      ),
    );
    const statuses = responses.map(r => r.status);
    assert.deepEqual(statuses, [200, 200, 200, 200, 200, 200], `Expected all 200s, got ${statuses.join(',')}`);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test('P2 Model status consistency: Admin monitoring reports Qwen 1.7B upload as ready when RECORDING_QWEN_17B_URL is active', async () => {
  const config = loadConfig({
    QWEN_17B_ONLY: 'true',
    QWEN_LIVE_STT_URL: '/qwen-live-stt/asr',
    QWEN_LIVE_STT_SECRET: 's'.repeat(40),
    RECORDING_QWEN_17B_URL: 'http://10.0.11.59:8022/v1',
    RECORDING_STT_DIARIZERS: 'none,nemotron',
    // Simulate missing/unused legacy 0.6B URL so only 1.7B upload is active
    QWEN_STT_BASE_URL: '',
  });

  const fetchImpl = async (url) => {
    const href = String(url);
    if (href.includes('/health')) {
      return {
        ok: true,
        headers: new Headers({ date: new Date().toUTCString() }),
        async json() {
          return {
            status: 'ok',
            ready: true,
            streaming: true,
            native: true,
            model: 'qwen3-asr-0.6b-live',
            loadedModel: 'qwen3-asr-1.7b',
            diarization: false,
          };
        },
      };
    }
    throw new Error('Unexpected fetch ' + href);
  };

  const report = await readAdminSystem({
    config,
    fetchImpl,
    probe: async () => [],
    databaseReady: async () => true,
    databaseVersion: async () => 'PostgreSQL 16',
    recordingCapabilities: async () => new Map([['qwen3-asr-1.7b', ['none', 'nemotron']]]),
    postMeetingBatch: { configured: false, async workerReady() { return false; } },
  });

  const byId = Object.fromEntries(report.services.map(s => [s.id, s]));
  assert.equal(byId['recording-qwen'].label, 'Qwen 1.7B untuk unggahan');
  assert.equal(byId['recording-qwen'].status, 'ready');
  assert.equal(byId['recording-nemotron'].status, 'ready');
  assert.equal(byId['qwen-live'].label, 'Qwen 1.7B Live');
  assert.equal(byId['qwen-live'].status, 'ready');
  // Retired non-1.7B services must be not_configured rather than falsely unavailable
  assert.equal(byId['recording-stt'].status, 'not_configured');
  assert.equal(byId['recording-sea'].status, 'not_configured');
  assert.equal(byId['recording-q8'].status, 'not_configured');
});

test('P2 Empty MCP review: unauthenticated MCP client with zero tasks resolves ready with empty operations instead of blocked error', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'qa-mcp-empty-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new MeetingStore(join(dir, 'meetings.json'));
  const meeting = store.join('Rapat Tanpa Tugas', {
    employeeId: 'BT-10001',
    employeeName: 'Host',
    department: 'IT',
  });
  store.transact(() => {
    store.get(meeting.id).status = 'ended';
    store.get(meeting.id).summary = {
      title: 'Rapat Tanpa Tugas',
      generatedAt: '2026-12-18T08:00:00Z',
      overview: 'Diskusi umum tanpa action item.',
      keyPoints: ['Status berjalan normal'],
      decisions: [],
      actionItems: [],
      followUps: [],
    };
  });

  const unauthenticatedClient = {
    authenticated: false,
    configured: false,
  };

  const reviewService = createMcpReview({
    store,
    client: unauthenticatedClient,
    plan: async () => {},
    destination: 'mock',
  });

  const result = await reviewService.review(meeting.id, 'BT-10001');
  assert.equal(result.status, 'ready');
  assert.deepEqual(result.operations, []);
  assert.equal(result.error, null);
});

test('RRP-049/065: host ending meeting disconnects all remaining participants without promoting a successor host', t => {
  const dir = mkdtempSync(join(tmpdir(), 'qa-end-meeting-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new MeetingStore(join(dir, 'meetings.json'));
  const meeting = store.join('Rapat Tim', {
    employeeId: 'BT-10001',
    employeeName: 'Host 01',
    department: 'IT',
  });
  store.join('Rapat Tim', {
    employeeId: 'BT-10002',
    employeeName: 'Peserta 02',
    department: 'IT',
  });
  store.transact(() => {
    store.get(meeting.id).breakout = { active: true, mode: 'auto', rooms: [{ id: 1, name: 'Room 1', livekitRoom: 'breakout-1' }], assignments: { 'BT-10002': 1 } };
  });

  const ended = store.leave(meeting.id, 'BT-10001', true);
  assert.equal(ended.status, 'ended');
  assert.equal(ended.hostId, 'BT-10001', 'Remaining participant must NOT be promoted to host');
  assert.equal(ended.breakout, null, 'Active breakout rooms must be cleared');
  for (const person of ended.participants.values()) {
    assert.equal(person.connected, false, `${person.employeeId} should be marked disconnected`);
    assert.ok(person.leftAt, `${person.employeeId} should have leftAt timestamp`);
  }
});

test('RRP-050: guest cannot join or reuse session after host ends a regular or scheduled meeting', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'qa-guest-ended-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new MeetingStore(join(dir, 'meetings.json'));
  const schedules = [{
    id: 'sched-1',
    roomName: 'qatest',
    roomCode: 'DJ062',
    hostId: 'BT-10001',
    status: 'scheduled',
    scheduledStart: new Date(Date.now() - 60000).toISOString(),
    scheduledEnd: new Date(Date.now() + 3600000).toISOString(),
  }];
  const guestAccess = createGuestAccess(store, { getSchedules: async () => schedules });

  const room = store.ensureScheduledRoom({
    roomName: 'qatest',
    roomCode: 'DJ062',
    hostId: 'BT-10001',
    scheduleId: 'sched-1',
  });
  store.join('qatest', { employeeId: 'BT-10001', employeeName: 'Host 01', department: 'IT' }, { roomCode: 'DJ062' });

  // Guest joins while meeting is active
  const guest = await guestAccess.join({ name: 'Tamu 1', inviteCode: 'DJ062' });
  assert.ok(guestAccess.session(guest.token), 'Guest session should be valid while meeting is active');

  // Host ends meeting and schedule is marked ended
  store.leave(room.id, 'BT-10001', true);
  schedules[0].status = 'ended';

  // Existing guest session transitions to ended-lobby state (no login bounce) with cleared room code
  const endedSession = guestAccess.session(guest.token);
  assert.ok(endedSession, 'Guest session should stay alive for lobby redirect');
  assert.equal(endedSession.guestMeetingEnded, true, 'Guest session must be marked ended');
  assert.equal(endedSession.guestRoomCode, '', 'Ended room code must be cleared');

  // New guest join attempt with the same room code must be rejected with 404
  await assert.rejects(
    async () => guestAccess.join({ name: 'Tamu 2', inviteCode: 'DJ062' }),
    err => err?.status === 404
  );
});

test('RRP-049/050: host ending meeting still ends room even if LiveKit participant_left webhook arrives first', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'qa-webhook-race-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new MeetingStore(join(dir, 'meetings.json'));
  const meeting = store.join('Race Room', {
    employeeId: 'BT-10001',
    employeeName: 'Host 01',
    department: 'IT',
  });
  store.join('Race Room', {
    employeeId: 'BT-10002',
    employeeName: 'Peserta 02',
    department: 'IT',
  });
  const guestAccess = createGuestAccess(store);
  const guest = await guestAccess.join({ name: 'Tamu Race', inviteCode: meeting.roomCode });

  const nowSec = Math.floor(Date.now() / 1000);
  // LiveKit emits participant_left for the host immediately when client clears token before POST /leave
  store.applyLivekitEvent({
    id: 'evt-host-left-1',
    event: 'participant_left',
    createdAt: nowSec,
    room: { name: meeting.livekitRoom, sid: 'RM_race1' },
    participant: { identity: 'BT-10001', sid: 'PA_host1' },
  }, 5000);

  // A delayed POST /leave may arrive even after the refresh grace period.
  assert.equal(meeting.hostId, 'BT-10001');
  store.settleHostDisconnect(meeting.id, Date.now() + 10001);
  assert.notEqual(store.get(meeting.id).hostId, 'BT-10001');

  // Now POST /leave { endMeeting: true } from the departing host arrives
  const ended = store.leave(meeting.id, 'BT-10001', true);
  assert.equal(ended.status, 'ended', 'Meeting must still end when host POST /leave arrives after participant_left webhook');
  assert.ok(Number.isFinite(ended.durationSeconds) && ended.durationSeconds >= 0, 'Meeting durationSeconds should be recorded');
  for (const person of ended.participants.values()) {
    assert.equal(person.connected, false, `${person.employeeId} should be disconnected`);
    assert.ok(person.leftAt, `${person.employeeId} should have leftAt`);
  }
  const endedGuestSession = guestAccess.session(guest.token);
  assert.equal(endedGuestSession?.guestMeetingEnded, true, 'Guest session must be marked ended');
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { PGlite } from '@electric-sql/pglite';
import { MeetingStore } from '../meetingStore.js';
import { canReadSummary } from '../summaryAccess.js';

process.env.DATABASE_URL = '';
// Use the same isolated PostgreSQL adapter as archiveCounts.test.mjs.
const database = new PGlite();
const query = (sql, params) => params?.length ? database.query(sql, params) : database.exec(sql).then(results => results.at(-1));
const original = Object.getOwnPropertyDescriptor(pg, 'Pool');
Object.defineProperty(pg, 'Pool', { configurable: true, value: class {
  on() {}
  query(sql, params) { return query(sql, params); }
  async connect() { return { query, release() {} }; }
} });
const db = await import('../db.js');
Object.defineProperty(pg, 'Pool', original);
const { hashToken } = await import('../authStore.js');
const { createApp } = await import('../app.js');
const { loadConfig } = await import('../config.js');

const participant = { employeeId: 'QA-012', name: 'Dina QA', department: 'Riset' };
const outsider = { employeeId: 'QA-01', name: 'Dina QA', department: 'IT' };
const colleague = { employeeId: 'QA-03', name: 'Rekan', department: ' riset ' };

const attendee = { employeeId: 'QA-04', name: 'Arif QA', department: 'IT' };
const invited = { employeeId: 'QA-05', name: 'Rekan IT', department: 'IT' };
const when = '2026-10-30T01:00:00Z';

test('NTL-031: cross-department access requires attendance, not an invite, a name or a department match', () => {
  const archive = { creator_id: participant.employeeId, creator_department: participant.department };
  for (const row of [
    { employee_id: attendee.employeeId, department: 'IT', joined_at: new Date(when) },
    { employeeId: attendee.employeeId, department: 'IT', joinedAt: when },
  ]) {
    assert.equal(canReadSummary(outsider, [row], null, archive), false);
    assert.equal(canReadSummary(attendee, [row], null, archive), true);
    assert.equal(canReadSummary(colleague, [row], null, archive), true);
    assert.equal(canReadSummary({ ...participant, department: 'Other' }, [row], null, archive), true);
    assert.equal(canReadSummary({ ...outsider, department: 'Ris' }, [row], null, archive), false);
  }
  assert.equal(canReadSummary(attendee, [attendee], null, archive), false);
  assert.equal(canReadSummary(attendee, [{ ...attendee, joinedAt: 'invalid' }], null, archive), false);
  assert.equal(canReadSummary({ ...participant, isGuest: true }, [], null, archive), false);
  assert.equal(canReadSummary(null, [], null, archive), false);
  assert.equal(canReadSummary({ ...outsider, department: '' }, [], null, { creator_id: 'other' }), false);
});

test('Legacy archives without a creator only admit actual attendees and authorized admins', () => {
  const rows = [{ ...attendee, joinedAt: when }];
  assert.equal(canReadSummary(attendee, rows), true);
  assert.equal(canReadSummary(outsider, rows, { hostId: outsider.employeeId }), false);
  assert.equal(canReadSummary({ ...outsider, isOperationsAdmin: true }, []), true);
});

test('Scheduled owner stays fixed when another department joins first and becomes host', t => {
  const dir = mkdtempSync(join(tmpdir(), 'balicall-schedule-owner-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'store.json');
  const store = new MeetingStore(file);
  const meeting = store.ensureScheduledRoom({ roomName: 'Aurora', roomCode: 'ABCDE',
    hostId: participant.employeeId, creatorDepartment: participant.department });
  store.join('Aurora', attendee);
  store.presence(meeting.id, attendee.employeeId, true);
  store.join('Aurora', participant);
  store.leave(meeting.id, participant.employeeId);
  const restored = new MeetingStore(file).get(meeting.id);
  assert.equal(restored.hostId, attendee.employeeId);
  assert.equal(restored.creatorId, participant.employeeId);
  assert.equal(canReadSummary(colleague, [], restored), true);
  assert.equal(canReadSummary(outsider, [], restored), false);
  assert.equal(canReadSummary(attendee, [], restored), true);
});

async function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'balicall-archive-'));
  const sessions = new Map();
  const config = { ...loadConfig({ AUTH_ENABLED: 'true', LLM_PROVIDER: 'demo' }), dataFile: join(dir, 'data.json') };
  const ctx = createApp(config, {
    authStore: { session: async hash => sessions.get(hash) },
    livekitProbe: async () => [],
  });
  const meeting = ctx.store.join('Riset', { ...participant, employeeName: participant.name });
  ctx.store.join('Riset', attendee);
  ctx.store.join('Riset', invited);
  ctx.store.presence(meeting.id, attendee.employeeId, true);
  ctx.store.transferHost(meeting.id, participant.employeeId, attendee.employeeId);
  ctx.store.transact(() => {
    meeting.status = 'ended';
    meeting.summary = { title: 'Private summary', attendanceSummary: [outsider.employeeId] };
    meeting.transcripts = [{ text: 'Private transcript' }];
  });
  const server = ctx.app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(async () => {
    ctx.close();
    await new Promise(resolve => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  });
  const get = async (user, path = 'db-details/' + meeting.id) => {
    const session = randomBytes(32).toString('base64url');
    if (user) sessions.set(hashToken(session), user);
    return fetch('http://127.0.0.1:' + server.address().port + '/api/meetings/' + path,
      { headers: { Cookie: 'balicall_session=' + session } });
  };
  return { get, meeting };
}

test('BRD-108: unrelated employee gets 403 without meeting content, recordings or logout', async t => {
  const { get, meeting } = await fixture(t);
  for (const path of ['db-details/' + meeting.id, meeting.id + '/recording', meeting.id + '/recording/download']) {
    const response = await get(outsider, path);
    assert.equal(response.status, 403);
    assert.equal(response.headers.get('set-cookie'), null);
    assert.match(response.headers.get('cache-control'), /no-store/);
    const body = await response.json();
    assert.equal(body.code, 'SUMMARY_ACCESS_DENIED');
    for (const key of ['meeting', 'attendees', 'transcripts', 'summary', 'hasRecording']) assert.equal(key in body, false);
  }
  assert.equal((await get(null)).status, 401);
});

test('NTL-031: participant, same department and administrators can still open a direct link', async t => {
  const { get } = await fixture(t);
  for (const user of [participant, colleague, attendee, { ...outsider, isOperationsAdmin: true }, { ...outsider, isSuperAdmin: true }]) {
    const response = await get(user);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('cache-control'), /no-store/);
    const body = await response.json();
    assert.equal(body.summary.title, 'Private summary');
    assert.equal(body.transcripts[0].text, 'Private transcript');
  }
  assert.equal((await get(outsider)).status, 403);
  assert.equal((await get(invited)).status, 403);
  assert.equal((await get(outsider, 'db-details/not-found')).status, 404);
});

test('NTL-031 / BRD-108: persisted archives enforce the same permissions as the list without a live room', async t => {
  t.after(() => database.close());
  assert.equal(await db.initDb('postgresql://synthetic/in-memory'), true);
  const room = { id: 'archive-visibility-qc', roomName: 'Riset', status: 'ended',
    createdAt: '2026-10-30T01:00:00Z', endedAt: '2026-10-30T02:00:00Z' };
  await db.saveMeeting({ ...room, creatorId: participant.employeeId, creatorDepartment: participant.department });
  await db.saveMeeting({ ...room, creatorId: attendee.employeeId, creatorDepartment: attendee.department });
  await db.saveAttendees(room.id, [{ ...attendee, employeeName: attendee.name, joinedAt: room.createdAt }, invited]);
  await db.saveMeetingSummary(room.id, room.roomName, {
    title: 'Riset', executiveSummary: 'Private', keyDiscussionPoints: [], decisions: [], actionItems: [],
    attendanceSummary: [outsider.employeeId, outsider.name], generatedAt: room.endedAt,
  });
  const { get } = await fixture(t);
  for (const user of [outsider, participant, colleague, attendee, invited, { ...outsider, isSuperAdmin: true }]) {
    const allowed = user !== outsider && user !== invited;
    const list = await get(user, 'db-summaries');
    assert.equal(list.status, 200);
    const { summaries } = await list.json();
    assert.deepEqual(summaries.map(row => row.meeting_id), allowed ? [room.id] : []);
    if (allowed) {
      assert.equal(summaries[0].personalScope, !user.isSuperAdmin);
      assert.equal(summaries[0].creator_department, 'Riset');
      assert.equal('attendees' in summaries[0], false);
    }
    assert.equal((await get(user, 'db-details/' + room.id)).status, allowed ? 200 : 403);
    assert.equal((await get(user, room.id + '/recording')).status, allowed ? 200 : 403);
  }
});

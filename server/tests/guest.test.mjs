import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { hashToken } from '../authStore.js';
process.env.DATABASE_URL = '';
const { createApp } = await import('../app.js');
const { loadConfig } = await import('../config.js');

async function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'balicall-guest-'));
  const hostToken = 'h'.repeat(43), host = { employeeId: 'BT-99001', name: 'Host', email: 'qa@example.test', department: 'IT', position: 'QA' };
  const config = { ...loadConfig({ AUTH_ENABLED: 'true', VERIFY_EMPLOYEE_ID: 'false', LLM_PROVIDER: 'demo' }), dataFile: join(directory, 'meetings.json') };
  const authStore = { async session(hash) { return hash === hashToken(hostToken) ? host : null; }, async revoke() {} };
  let context, server, base;
  const start = async () => { context = createApp(config, { authStore, livekitProbe: async () => true }); server = context.app.listen(0, '127.0.0.1'); await new Promise(r=>server.once('listening',r)); base = 'http://127.0.0.1:'+server.address().port; };
  const stop = async () => { context.close(); await new Promise(r=>server.close(r)); };
  await start();
  t.after(async () => { await stop(); assert.ok(resolve(directory).startsWith(resolve(tmpdir())) && directory.includes('balicall-guest-')); rmSync(directory, { recursive: true, force: true }); });
  const hostSession = { cookie: 'balicall_session='+hostToken, csrfToken: hashToken('balicall-csrf:'+hostToken) };
  async function request(path, body, session, bearer, method = body === undefined ? 'GET' : 'POST', extra = {}) {
    const response = await fetch(base+'/api'+path, { method, headers: { ...(body!==undefined?{'Content-Type':'application/json'}:{}), ...(session?{Cookie:session.cookie,'X-CSRF-Token':session.csrfToken}:{}), ...(bearer?{Authorization:'Bearer '+bearer}:{}), ...extra }, body: body===undefined?undefined:JSON.stringify(body) });
    return { response, status: response.status, data: await response.json() };
  }
  const created = await request('/token', { roomName: 'Guest QC' }, hostSession); assert.equal(created.status,200);
  const { token, meetingId } = created.data;
  const invitation = await request(`/meetings/${meetingId}/guest-invite`, {}, hostSession, token); assert.equal(invitation.status,200);
  async function admit(name = 'External tester') {
    const joined = await request('/auth/guest', { name, inviteCode: invitation.data.inviteCode }); assert.equal(joined.status,200);
    return { ...joined.data, cookie: joined.response.headers.getSetCookie().find(c=>c.startsWith('balicall_guest=')).split(';')[0] };
  }
  return { request, admit, hostSession, token, meetingId, invitation, get store(){return context.store;}, async restart(){await stop();await start();} };
}

test('RRP-096: a guest left alone cannot manage the meeting and its host can return', async t => {
  const f = await fixture(t);
  const guest = await f.admit();
  const joined = await f.request('/token', { roomName: 'Guest QC' }, guest);
  assert.equal(joined.status, 200);
  const path = '/meetings/' + f.meetingId;
  const changeRole = path + '/participants/' + guest.user.employeeId + '/role';
  for (const role of ['host', 'co-host']) {
    assert.equal((await f.request(changeRole, { role }, f.hostSession, f.token, 'PATCH')).status, 403);
  }
  assert.equal((await f.request(path + '/leave', { endMeeting: false }, f.hostSession, f.token)).status, 200);
  const state = await f.request(path + '/transcript', undefined, guest, joined.data.token);
  assert.equal(state.data.currentRole, 'participant');
  assert.equal(state.data.status, 'active');
  assert.equal((await f.request(changeRole, { role: 'host' }, guest, joined.data.token, 'PATCH')).status, 403);
  const back = await f.request('/token', { roomName: 'Guest QC' }, f.hostSession);
  assert.equal(back.data.meetingId, f.meetingId);
  const restored = await f.request(path + '/transcript', undefined, f.hostSession, back.data.token);
  assert.equal(restored.data.currentRole, 'host');
  assert.equal(f.store.meetings.size, 1);
});

test('guest invitation is random, requires active employee meeting and validates input', async t => {
  const f = await fixture(t);
  assert.match(f.invitation.data.inviteCode,/^[\w-]{22}$/);
  assert.equal((await f.request('/auth/guest',{name:'Tester',inviteCode:'Guest QC'})).status,400);
  assert.equal((await f.request('/auth/guest',{name:'Tester',inviteCode:'a'.repeat(22)})).status,404);
  assert.equal((await f.request('/auth/guest',{name:'  ',inviteCode:f.invitation.data.inviteCode})).status,400);
  assert.equal((await f.request('/auth/guest',{name:'Tester',inviteCode:f.invitation.data.inviteCode},undefined,undefined,'POST',{Origin:'https://evil.example'})).status,403);
  assert.equal((await f.request('/auth/guest',{name:'Tester',inviteCode:f.invitation.data.inviteCode},f.hostSession)).status,409);
});

test('guest joins existing room with generated identity and cannot impersonate employees', async t => {
  const f = await fixture(t), guest = await f.admit('Partner');
  assert.equal(guest.user.isGuest,true); assert.match(guest.user.employeeId,/^GUEST-/); assert.equal(guest.user.name,'Partner (Tamu)');
  const joined = await f.request('/token',{roomName:'Guest QC',employeeId:'BT-99001',employeeName:'Forged',department:'CEO'},guest);
  assert.equal(joined.status,200); const claims = JSON.parse(Buffer.from(joined.data.token.split('.')[1],'base64url'));
  assert.equal(claims.sub,guest.user.employeeId); assert.equal(joined.data.meetingId,f.meetingId);
  assert.equal((await f.request('/token',{roomName:'New room'},guest)).status,403);
  assert.equal(f.store.meetings.size,1);
  assert.equal((await f.request(`/meetings/${f.meetingId}/transcript`,{},guest,f.token)).status,403);
  assert.equal((await f.request(`/meetings/${f.meetingId}/transcript`,{text:'Guest speech'},guest,joined.data.token)).status,200);
  const history = await f.request(`/meetings/${f.meetingId}/transcript`,undefined,guest,joined.data.token);
  assert.equal(history.status,200); assert.equal(history.data.transcripts[0].speakerId,guest.user.employeeId);
  assert.ok(!JSON.stringify(history.data).includes('guestSessionHash'));
});

test('guest cannot access company data, recording, invitations, summaries or other meetings', async t => {
  const f = await fixture(t), guest = await f.admit();
  const joined = await f.request('/token',{roomName:'Guest QC'},guest), bearer = joined.data.token;
  for (const path of ['/employees','/schedules','/meetings/db-summaries','/meetings/db-details/'+f.meetingId,'/livekit/webhooks','/meetings/other/transcript']) assert.equal((await f.request(path,undefined,guest,bearer)).status,403,path);
  for (const endpoint of ['recording/start','recording/stop','summarize','guest-invite']) assert.equal((await f.request(`/meetings/${f.meetingId}/${endpoint}`,{},guest,bearer)).status,403,endpoint);
  assert.equal((await f.request('/schedules',{},guest)).status,403);
});

test('guest session survives backend restart and enforces CSRF, expiry and logout revocation', async t => {
  const f = await fixture(t), guest = await f.admit();
  await f.restart();
  const session = await f.request('/auth/session',undefined,guest); assert.equal(session.data.user.employeeId,guest.user.employeeId);
  const noCsrf = {...guest,csrfToken:''};
  assert.equal((await f.request('/token',{roomName:'Guest QC'},noCsrf)).status,403);
  assert.equal((await f.request('/auth/logout',{},noCsrf)).status,403);
  assert.equal((await f.request('/auth/logout',{},guest)).status,200);
  assert.equal((await f.request('/auth/session',undefined,guest)).data.user,null);
  const expired = await f.admit(); f.store.transact(()=>{f.store.get(f.meetingId).participants.get(expired.user.employeeId).guestSessionExpiresAt=Date.now()-1;});
  assert.equal((await f.request('/auth/session',undefined,expired)).data.user,null);
});

test('ended or finalizing rooms reject new guest admission and token issuance', async t => {
  const f = await fixture(t), guest = await f.admit();
  f.store.transact(()=>{ f.store.get(f.meetingId).status='ended'; });
  assert.equal((await f.request('/auth/guest',{name:'Too late',inviteCode:f.invitation.data.inviteCode})).status,404);
  assert.equal((await f.request('/token',{roomName:'Guest QC'},guest)).status,403);
});

test('guest admission has a bounded attempt limit', async t => {
  const f = await fixture(t); let last;
  for(let i=0;i<31;i++)last=await f.request('/auth/guest',{name:'Tester',inviteCode:'a'.repeat(22)});
  assert.equal(last.status,429);
});

test('guest can join with 5-character alphanumeric roomCode', async t => {
  const f = await fixture(t);
  const meeting = f.store.get(f.meetingId);
  assert.ok(meeting.roomCode);
  assert.match(meeting.roomCode, /^[A-Z0-9]{5}$/);
  const joined = await f.request('/auth/guest', { name: 'Five Char Guest', inviteCode: meeting.roomCode.toLowerCase() });
  assert.equal(joined.status, 200);
  assert.equal(joined.data.user.isGuest, true);
  assert.equal(joined.data.user.guestMeetingId, f.meetingId);
  assert.equal(joined.data.user.guestRoomCode, meeting.roomCode);
  const cookie = joined.response.headers.getSetCookie().find(c=>c.startsWith('balicall_guest=')).split(';')[0];
  const tokenRes = await f.request('/token', { roomCode: meeting.roomCode }, { cookie, csrfToken: joined.data.csrfToken });
  assert.equal(tokenRes.status, 200);
  assert.equal(tokenRes.data.roomName, 'Guest QC');
});

test('BRD-080 / RRP-019: bad room codes share a budget across lobbies, not accounts', async t => {
  const f = await fixture(t);
  const valid = f.store.get(f.meetingId).roomCode;
  for (let i = 0; i < 12; i++) {
    const roomCode = (valid.startsWith('BAD') ? 'ALT0' : 'BAD0') + (i % 5);
    const result = await f.request('/token', {
      intent: 'join', employeeId: 'ignored-' + i,
      ...(i % 2 ? { roomName: roomCode } : { roomCode }),
    }, f.hostSession);
    assert.equal(result.status, i < 5 ? 404 : 429);
    if (i < 5) continue;
    assert.equal(result.data.code, 'ROOM_CODE_RATE_LIMITED');
    assert.equal(result.response.headers.get('retry-after'), String(result.data.retryAfterSeconds));
    assert.ok(result.data.retryAfterSeconds > 0 && result.data.retryAfterSeconds <= 60);
  }
  assert.equal((await f.request('/token', { intent: 'join', roomCode: valid }, f.hostSession)).status, 429);
  assert.equal((await f.request('/token', { intent: 'create', roomName: 'Separate room' }, f.hostSession)).status, 200);
  assert.equal((await f.request('/token', { intent: 'create', roomName: 'Collision', roomCode: valid }, f.hostSession)).status, 409);
  assert.equal((await f.request('/auth/guest', { name: 'Guest', inviteCode: valid })).status, 200);
});

test('guest room-code limit counts failed invitations, not successful joins or names', async t => {
  const f = await fixture(t);
  for (let i = 0; i < 6; i++) await f.admit('Guest ' + i);
  const code = f.store.get(f.meetingId).roomCode === 'ZZZZZ' ? 'YYYYY' : 'ZZZZZ';
  const attempts = await Promise.all(Array.from({ length: 12 }, (_, i) =>
    f.request('/auth/guest', { name: 'New guest ' + i, inviteCode: code })));
  assert.equal(attempts.filter(r => r.status === 404).length, 5);
  assert.equal(attempts.filter(r => r.status === 429).length, 7);
  const limited = await f.request('/auth/guest', { name: 'Other guest', inviteCode: code });
  assert.equal(limited.data.code, 'ROOM_CODE_RATE_LIMITED');
  assert.ok(limited.data.retryAfterSeconds > 1);
  assert.equal((await f.request('/token', { intent: 'join', roomCode: code }, f.hostSession)).status, 404);
});

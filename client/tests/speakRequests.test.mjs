import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';

const source = readFileSync(new URL('../src/MeetingRoom.tsx',import.meta.url),'utf8');
const start = source.indexOf('  const prevMicRestrictedRef');
const end = source.indexOf('  const handleUpdatePermissions',start);
const code = ts.transpileModule(source.slice(start,end),{compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText;
const run = new Function('microphoneRestricted','meetingRole','pendingSpeakRequests','dismissed','previous',`
  const employeeId = 'me', meetingHostId = 'host', meetingCoHostIds = ['co'];
  const useRef = () => previous, useEffect = fn => fn(), useState = initial => [Array.isArray(initial) ? dismissed : initial];
  const notices = [], setPolicyNotice = text => notices.push(text);
  ${code}
  return {notices, visible:visibleSpeakPopups.map(r=>r.identity)};
`);

test('RRP-054: limit approvals by role and dismiss only one occurrence',()=>{
  const pending = ['a','b','me','host','co'].map(identity=>({identity,speakRequestAt:'now'}));
  const list = (role,dismissed=[])=>run(false,role,pending,dismissed,{current:false}).visible;
  assert.deepEqual(list('participant'),[]);
  assert.deepEqual(list('co-host'),['a','b']);
  assert.deepEqual(list('host',['a:now']),['b','host','co']);
  assert.deepEqual(list('co-host',['a:earlier']),['a','b']);
});

test('RRP-056: announce permission once only when the microphone restriction is lifted',()=>{
  const previous = {current:false};
  const notice = restricted => run(restricted,'participant',[],[],previous).notices;
  assert.deepEqual(notice(false),[]);
  assert.match(notice(true)[0],/Minta izin bicara/);
  assert.deepEqual(notice(true),[]);
  assert.match(notice(false)[0],/dapat menyalakan mikrofon/);
  assert.deepEqual(notice(false),[]);
});

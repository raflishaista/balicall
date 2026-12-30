import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';

// Execute the actual App join handler without loading LiveKit or opening devices.
const source = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8');
const tree = ts.createSourceFile('App.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
let handler;
function visit(node) {
  if (ts.isVariableDeclaration(node) && node.name.getText(tree) === 'handleJoin') handler = node.initializer.getText(tree);
  ts.forEachChild(node, visit);
}
visit(tree);
assert.ok(handler);
const code = ts.transpileModule(`exports.join = ${handler};`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;

function fixture(apiRequest = async () => ({ token:'qc-token', url:'ws://qc', meetingId:'new-room', sttProvider:'server' })) {
  const state = { isSummarizing: true, summary: {title:'Previous room'}, summaryMeetingId:'previous-room' };
  const scope = {
    meetingIntent:'create', roomCodeCooldown:{message:'',handleLimit:()=>false},
    joinPending:{current:false}, joinGeneration:{current:0}, summaryGeneration:{current:5}, endingMeeting:{current:false},
    department:'QC', employeeId:'qc-owner', employeeName:'QC', roomName:'New room',
    preJoinMedia:{prepareJoin:()=>({microphoneEnabled:false,cameraEnabled:false})}, apiRequest:(path,...args)=>path==='/health' ? Promise.resolve({status:'ok',livekitStatus:'reachable'}) : apiRequest(path,...args),
    navigateTo:route=>{state.view=route.view;},
    userPreferences:{preferences:{}}, transcriptDelivery:{beginMeeting:id=>{state.deliveryMeeting=id;}},
    backendHealth:{sttConfigured:true, sttModels:['sea-asr-id-live'], sttModel:'sea-asr-id-live'},
    getRecommendedProvider:()=> 'server', resolveTranscriptionPreferences:()=>({provider:'server'}),
  };
  for (const name of ['JoinError','CallError','SyncError','IsJoining','CallPreferences','JoinMedia','Token','MeetingId','ServerUrl',
    'SttProvider','Transcripts','CallDuration','MeetingStartTime','RecordingError','IsRecording','GuestInviteCode',
    'Summary','SummaryError','SummaryMeetingId','SummaryToken','SummaryRoomName','View','IsSummarizing','BatchDiarizing']) {
    scope['set'+name] = value => { state[name[0].toLowerCase()+name.slice(1)] = value; };
  }
  const exports = {};
  new Function('exports','scope',`with(scope) { ${code} }`)(exports, scope);
  return { state, scope, join:exports.join };
}

test('joining a new meeting clears previous summary loading so ASR and meeting controls can start', async () => {
  const f=fixture(); await f.join();
  assert.equal(f.state.view,'in-call');
  assert.equal(f.state.deliveryMeeting,'new-room');
  assert.equal(f.state.summary,null);
  assert.equal(f.state.isSummarizing,false, 'Old summary state must not mute the new ASR session or lock its controls');
  assert.equal(f.scope.summaryGeneration.current,6, 'Old summary responses must remain invalidated');
});

test('stale token responses cannot clear a newer summary job', async () => {
  let resolve, started;
  const requested=new Promise(done=>{started=done;});
  const f=fixture(()=>new Promise(done=>{resolve=done;started();}));
  const joining=f.join();
  await requested;
  f.scope.joinGeneration.current++;
  resolve({token:'stale',meetingId:'stale-room'}); await joining;
  assert.equal(f.state.isSummarizing,true);
  assert.equal(f.state.deliveryMeeting,undefined);
});

test('empty speech response removes only its own pending card and stops retry on refresh', async () => {
  const { isNoSpeechError, NO_SPEECH_MESSAGE } = await import('../src/summaryHistory.ts');
  const handlers = {};
  function find(node) {
    if (ts.isVariableDeclaration(node) && ['triggerSummarize','finishEmptySummary'].includes(node.name.getText(tree))) {
      handlers[node.name.getText(tree)] = node.initializer.getText(tree);
    }
    ts.forEachChild(node,find);
  }
  find(tree);
  let pending = [{ meetingId:'silent' }, { meetingId:'other' }];
  let session = { meetingId:'silent', isSummarizing:true };
  let error, loading, visible;
  const scope = {
    isNoSpeechError, NO_SPEECH_MESSAGE, summaryGeneration:{current:0}, useCallback:fn=>fn,
    setIsSummarizing:v=>{loading=v;}, setSummaryError:v=>{error=v;},
    removeInProgressSummary:id=>{pending=pending.filter(item=>item.meetingId!==id);},
    readInProgressSummaries:()=>pending, setInProgressList:v=>{visible=v;},
    readSummarySession:()=>session, saveSummarySession:v=>{session=v;},
    meetingPath:()=>'/summarize',
    apiRequest:async()=>{throw Object.assign(Error('Tidak ada ucapan'),{code:'NO_SPEECH'});},
  };
  for (const name of ['finishEmptySummary','triggerSummarize']) {
    const js = ts.transpileModule('return ('+handlers[name]+');', { compilerOptions:{target:ts.ScriptTarget.ES2022} }).outputText;
    scope[name] = new Function('scope','with(scope){'+js+'}')(scope);
  }
  await scope.triggerSummarize('silent','fixture','QA',[]);
  assert.equal(error,NO_SPEECH_MESSAGE);
  assert.equal(loading,false);
  assert.deepEqual(visible,[{meetingId:'other'}]);
  assert.deepEqual(session,{meetingId:'silent',isSummarizing:false,noSpeech:true});
});

test('BRD-058 checks room availability before creation and never posts on failure',async()=>{
  for(const health of [null,{status:'ok',livekitStatus:'unavailable'},{status:'ok'}]){
    const f=fixture(), paths=[];
    f.scope.apiRequest=async path=>{paths.push(path);if(!health)throw Error('offline');return health;};
    await f.join();
    assert.deepEqual(paths,['/health']);
    assert.match(f.state.joinError,/Rapat belum dibuat/);
    assert.equal(f.scope.joinPending.current,false);
  }
});

test('BRD-080 / RRP-019: a code cooldown prevents joining but still permits creation', async () => {
  let calls = 0;
  const f = fixture(async () => {
    calls++;
    throw new Error('Too many attempts');
  });
  f.scope.meetingIntent = 'join';
  f.scope.roomCode = 'ZZZZZ';
  f.scope.roomCodeCooldown.handleLimit = () => {
    f.scope.roomCodeCooldown.message = 'Tunggu';
    return true;
  };
  await f.join();
  assert.equal(f.state.joinError, null);
  assert.equal(f.scope.joinPending.current, false);
  await f.join();
  assert.equal(calls, 1);
  f.scope.meetingIntent = 'create';
  await f.join();
  assert.equal(calls, 2);
  assert.equal(f.state.joinError, 'Too many attempts');
});

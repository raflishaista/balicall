export const QWEN_LIVE_MODEL='qwen3-asr-0.6b-live';

export function attributedSpeakerName(accountName,segment){
 const name=segment.speakerName || segment.speaker;
 const label=segment.sessionId?`${name} · sesi ${segment.sessionId.slice(0,8)}`:name;
 return `${accountName||'Anonymous'} (${label})`;
}

export const speakerAliasKey=segment=>JSON.stringify([segment.sourceId,segment.sessionId,segment.speaker]);
export function applySpeakerAliases(meeting,segments){
 return segments.map(segment=>{
  const name=segment.attribution==='assigned' && meeting.speakerAliases?.[speakerAliasKey(segment)];
  return name?{...segment,speakerName:name}:segment;
 });
}

export async function qwenLiveCapabilities(config,fetchImpl=fetch){
 if(!config.qwenLiveSttUrl||!config.qwenLiveSttSecret)return {ready:false,diarization:false};
 try{
  const response=await fetchImpl(config.qwenLiveHealthUrl||'http://127.0.0.1:8008/health',{signal:AbortSignal.timeout(1500)});
  if(!response.ok)return {ready:false,diarization:false};
  const data=await response.json();
  const ready=data.ready===true&&data.streaming===true&&data.native===true&&data.model===QWEN_LIVE_MODEL && (!config.qwen17Only || data.loadedModel==='qwen3-asr-1.7b');
  // Use the configured worker's HTTP clock for its short-lived tickets.
  // Expiry and single-use enforcement remain unchanged on the worker.
  const workerTime=Date.parse(response.headers.get('date'))/1000;
  return {ready,diarization:!config.qwen17Only&&ready&&data.diarization===true,...(Number.isFinite(workerTime)?{workerTime:Math.floor(workerTime)}:{})};
 }catch{return {ready:false,diarization:false};}
}

export function validateLiveFinal(value,speakerId){
 const validString=(s,max)=>typeof s==='string'&&s.trim().length>0&&s.length<=max;
 if(!value||value.sourceId!==speakerId||!validString(value.sessionId,100)||!/^[\w-]+$/.test(value.sessionId)
  ||!validString(value.segmentId,150)||!value.segmentId.startsWith(value.sessionId+'-')
  ||!validString(value.text,9000)||!validString(value.speakerLabel,100)
  ||!Number.isFinite(value.start)||!Number.isFinite(value.end)||value.start<0||value.end<=value.start||value.end-value.start>60
  ||!['assigned','unknown','overlap'].includes(value.attribution))throw new Error('Invalid streaming final segment');
 return {text:value.text.trim(),requestId:value.segmentId,segments:[{text:value.text.trim(),speaker:value.speakerLabel,
  start:value.start,end:value.end,sourceId:speakerId,sessionId:value.sessionId,attribution:value.attribution}]};
}

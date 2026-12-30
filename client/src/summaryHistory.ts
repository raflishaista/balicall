import { accountKey, withAccountScope } from './accountScope.ts';
export interface TranscriptEntry {
  id: string; speakerId: string; speakerName: string; text: string; timestamp: string; revision?: number;
  segments?: { text: string; speaker: string; start: number; end: number; sourceId?: string; sessionId?: string; attribution?: string; speakerName?: string }[];
}
export interface SummarySourceEvidence {
  version: number; transcriptDigest: string; utteranceCount: number;
  items: {field: 'decisions' | 'actionItems'; index: number; sources: {utteranceId: string; speaker: string; quote: string; timestamp?: string | null}[]}[];
}
export function validSourceEvidence(value: unknown): value is SummarySourceEvidence {
  if (!object(value) || value.version !== 1 || typeof value.transcriptDigest !== 'string' || !Number.isInteger(value.utteranceCount) || !Array.isArray(value.items)) return false;
  return value.items.every(item => object(item) && ['decisions','actionItems'].includes(String(item.field)) && Number.isInteger(item.index) && Number(item.index) >= 0
    && Array.isArray(item.sources) && item.sources.length > 0 && item.sources.every(source => object(source) && ['utteranceId','speaker','quote'].every(key => typeof source[key] === 'string')
      && (source.timestamp === undefined || source.timestamp === null || typeof source.timestamp === 'string')));
}
export interface MeetingSummary {
  title: string; executiveSummary: string; keyDiscussionPoints: string[]; decisions: string[];
  actionItems: { task: string; assignee: string; priority: 'High' | 'Medium' | 'Low'; deadline: string }[];
  attendanceSummary: string[]; transcriptCount?: number; provider?: string; note?: string;
  generatedAt?: string; dbSummaryId?: number;
  sourceEvidence?: SummarySourceEvidence; summaryVersion?: string;
}
export interface SummaryRecord {
  meetingId: string; roomName: string; savedAt: string; summary: MeetingSummary; transcripts: TranscriptEntry[];
  hostId?: string; hostName?: string; department?: string;
  hasRecording?: boolean; recordingSize?: number;
  personalScope?: boolean;
}
export interface InProgressRecord {
  meetingId: string; roomName: string; token?: string; transcripts: TranscriptEntry[]; startedAt: string;
  hostId?: string; hostName?: string; department?: string;
}
export const NO_SPEECH_MESSAGE = 'Belum ada rekaman percakapan untuk dibuat notulen.';
export function isNoSpeechError(error: unknown): boolean {
  return error instanceof Error && (
    ('code' in error && error.code === 'NO_SPEECH') ||
    error.message.startsWith('No saved speech to summarize')
  );
}

export interface SummarySession {
  meetingId: string; roomName: string; token: string; transcripts: TranscriptEntry[]; open: boolean;
  isSummarizing?: boolean;
  noSpeech?: boolean;
}
export interface ActiveCallSession {
  meetingId: string; roomName: string; token: string; serverUrl: string; joinedAt: number;
  roomCode?: string;
}
export const CALL_SESSION_KEY = 'balicall.call-session.v1';
export const HISTORY_KEY = 'balicall.summary-history.v1';
export const SESSION_KEY = 'balicall.summary-session.v1';
export const IN_PROGRESS_KEY = 'balicall.summary-in-progress.v1';
export const ACTIVE_VIEW_KEY = 'balicall.active-view.v1';
const TOKEN_KEY = 'balicall.summary-tokens.v1';
export const HISTORY_LIMIT = 20;

function read(key: string, session = false): unknown {
  try { return JSON.parse((session ? window.sessionStorage : window.localStorage).getItem(accountKey(key)) || 'null'); }
  catch { return null; }
}
function write(key: string, value: unknown, session = false) {
  try { (session ? window.sessionStorage : window.localStorage).setItem(accountKey(key), JSON.stringify(value)); return true; }
  catch { return false; }
}
function object(value: unknown): value is Record<string, unknown> { return !!value && typeof value === 'object' && !Array.isArray(value); }
function strings(value: unknown): value is string[] { return Array.isArray(value) && value.every(item => typeof item === 'string'); }
export function validSummary(value: unknown): value is MeetingSummary {
  return object(value) && typeof value.title === 'string' && typeof value.executiveSummary === 'string'
    && ['provider', 'note', 'generatedAt'].every(key => value[key] === undefined || typeof value[key] === 'string')
    && ['transcriptCount', 'dbSummaryId'].every(key => value[key] === undefined || typeof value[key] === 'number')
    && strings(value.keyDiscussionPoints) && strings(value.decisions) && strings(value.attendanceSummary)
    && Array.isArray(value.actionItems) && value.actionItems.every(item => object(item) && typeof item.task === 'string'
      && typeof item.assignee === 'string' && typeof item.deadline === 'string' && ['High', 'Medium', 'Low'].includes(String(item.priority)));
}
function validTranscripts(value: unknown): value is TranscriptEntry[] {
  return Array.isArray(value) && value.every(item => object(item)
    && ['id', 'speakerId', 'speakerName', 'text', 'timestamp'].every(key => typeof item[key] === 'string'));
}
export function readSummaryHistory(): SummaryRecord[] {
  const value = read(HISTORY_KEY);
  if (!Array.isArray(value)) return [];
  return newestSummaries(value.filter((item): item is SummaryRecord => object(item) && typeof item.meetingId === 'string'
    && typeof item.roomName === 'string' && typeof item.savedAt === 'string' && Number.isFinite(Date.parse(item.savedAt)) && validSummary(item.summary)
    && validTranscripts(item.transcripts)));
}
export function upsertSummary(records: SummaryRecord[], record: SummaryRecord) {
  return newestSummaries([record, ...records.filter(item => item.meetingId !== record.meetingId)]);
}
export function newestSummaries(records: SummaryRecord[]) {
  return [...records].sort((a,b) => (Date.parse(b.savedAt) || 0) - (Date.parse(a.savedAt) || 0)).slice(0,HISTORY_LIMIT);
}
export function mergeSummaryRecords(records: SummaryRecord[], incoming: SummaryRecord[]) {
  const byId = new Map(records.map(record => [record.meetingId,record]));
  for (const record of incoming) {
    const existing = byId.get(record.meetingId);
    if (!existing || Date.parse(record.savedAt) >= Date.parse(existing.savedAt)) byId.set(record.meetingId,record);
  }
  return newestSummaries([...byId.values()]);
}
export function saveSummaryHistory(records: SummaryRecord[]) {
  // Explicit projection keeps bearer tokens out of persistent localStorage.
  return write(HISTORY_KEY, records.slice(0, HISTORY_LIMIT).map(({ meetingId, roomName, savedAt, summary, transcripts, hostId, hostName, department, hasRecording, recordingSize }) => ({
    meetingId, roomName, savedAt, summary, transcripts,
    ...(hostId ? { hostId } : {}),
    ...(hostName ? { hostName } : {}),
    ...(department ? { department } : {}),
    ...(hasRecording !== undefined ? { hasRecording: Boolean(hasRecording) } : {}),
    ...(typeof recordingSize === 'number' ? { recordingSize } : {}),
  })));
}
export function readSummarySession(): SummarySession | null {
  const value = read(SESSION_KEY, true);
  return object(value) && typeof value.meetingId === 'string' && typeof value.roomName === 'string'
    && typeof value.token === 'string' && typeof value.open === 'boolean' && validTranscripts(value.transcripts) ? value as unknown as SummarySession : null;
}
export function saveSummarySession(value: SummarySession) {
  if (value.token) {
    const previous = read(TOKEN_KEY, true);
    const tokens = object(previous) ? previous : {};
    // Keep credentials in this tab's session, never in localStorage.
    write(TOKEN_KEY, Object.fromEntries([[value.meetingId, value.token], ...Object.entries(tokens).filter(([id]) => id !== value.meetingId)].slice(0, HISTORY_LIMIT)), true);
  }
  return write(SESSION_KEY, value, true);
}
export function summaryTokenFor(id: string): string {
  const tokens = read(TOKEN_KEY, true);
  return object(tokens) && typeof tokens[id] === 'string' ? tokens[id] : '';
}

export function readInProgressSummaries(): InProgressRecord[] {
  const value = read(IN_PROGRESS_KEY, true);
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is InProgressRecord =>
    object(item) && typeof item.meetingId === 'string' && typeof item.roomName === 'string'
    && typeof item.startedAt === 'string' && validTranscripts(item.transcripts)
  );
}

export function saveInProgressSummary(record: InProgressRecord): boolean {
  if (record.token) {
    const previous = read(TOKEN_KEY, true);
    const tokens = object(previous) ? previous : {};
    write(TOKEN_KEY, Object.fromEntries([[record.meetingId, record.token], ...Object.entries(tokens).filter(([id]) => id !== record.meetingId)].slice(0, HISTORY_LIMIT)), true);
  }
  const current = readInProgressSummaries();
  const next = [record, ...current.filter(item => item.meetingId !== record.meetingId)];
  return write(IN_PROGRESS_KEY, next, true);
}

export function removeInProgressSummary(meetingId: string): boolean {
  const current = readInProgressSummaries();
  const next = current.filter(item => item.meetingId !== meetingId);
  return write(IN_PROGRESS_KEY, next, true);
}

export function readActiveView(): string | null {
  const value = read(ACTIVE_VIEW_KEY, true);
  return typeof value === 'string' ? value : null;
}

export function saveActiveView(view: string): boolean {
  return write(ACTIVE_VIEW_KEY, view, true);
}

export function normalizeArchiveTranscripts(value: unknown): TranscriptEntry[] {
  if (!Array.isArray(value)) return [];
  const name = (...values: unknown[]) => values.find(value => typeof value === 'string' && value.trim()) as string | undefined;
  return value.filter(object).map(entry => ({
    ...entry,
    id: typeof entry.id === 'string' ? entry.id : '',
    speakerId: name(entry.speakerId, entry.speaker_id) || '',
    speakerName: name(entry.speakerName, entry.speaker_name) || 'Pembicara tidak diketahui',
    text: typeof entry.text === 'string' ? entry.text : '',
    timestamp: typeof entry.timestamp === 'string' ? entry.timestamp : '',
  } as TranscriptEntry));
}

export function normalizeDbSummary(raw: any): SummaryRecord {
  const s = raw?.summary || raw || {};
  const rawActions = s.action_items || s.actionItems || [];
  const actionItems = Array.isArray(rawActions) ? rawActions.map((item: any) => ({
    task: typeof item?.task === 'string' ? item.task : String(item || ''),
    assignee: typeof item?.assignee === 'string' ? item.assignee : 'Belum ditentukan',
    priority: (['High', 'Medium', 'Low'].includes(String(item?.priority)) ? item.priority : 'Medium') as 'High' | 'Medium' | 'Low',
    deadline: typeof item?.deadline === 'string' ? item.deadline : 'Belum ditentukan',
  })) : [];

  const hasRecording = Boolean(raw.hasRecording ?? raw.has_recording ?? (raw.recording && raw.recording.status !== 'idle'));
  const recordingSize = typeof raw.recordingSize === 'number' ? raw.recordingSize : (typeof raw.recording_size === 'number' ? raw.recording_size : undefined);

  return {
    meetingId: String(raw.meeting_id || raw.meetingId || raw.id || ''),
    roomName: String(raw.room_name || raw.roomName || 'Ruang Rapat'),
    savedAt: String(raw.created_at || raw.createdAt || raw.savedAt || new Date().toISOString()),
    summary: {
      title: String(s.title || 'Notulen Rapat'),
      executiveSummary: String(s.executive_summary || s.executiveSummary || 'Ringkasan tidak tersedia.'),
      keyDiscussionPoints: Array.isArray(s.key_discussion_points || s.keyDiscussionPoints)
        ? (s.key_discussion_points || s.keyDiscussionPoints).map(String) : [],
      decisions: Array.isArray(s.decisions) ? s.decisions.map(String) : [],
      actionItems,
      attendanceSummary: Array.isArray(s.attendance_summary || s.attendanceSummary)
        ? (s.attendance_summary || s.attendanceSummary).map(String) : [],
      provider: s.provider ? String(s.provider) : undefined,
      ...(Number.isInteger(Number(s.transcript_count ?? s.transcriptCount ?? raw.transcript_count)) && Number(s.transcript_count ?? s.transcriptCount ?? raw.transcript_count) >= 0
        ? {transcriptCount:Number(s.transcript_count ?? s.transcriptCount ?? raw.transcript_count)} : {}),
      sourceEvidence: validSourceEvidence(s.source_evidence || s.sourceEvidence) ? (s.source_evidence || s.sourceEvidence) : undefined,
      generatedAt: String(s.created_at || s.createdAt || s.generatedAt || new Date().toISOString()),
      dbSummaryId: typeof raw.id === 'number' ? raw.id : undefined,
    },
    transcripts: normalizeArchiveTranscripts(raw.transcripts),
    hostId: raw.host_id || raw.hostId,
    hostName: raw.host_name || raw.hostName,
    department: raw.creator_department || raw.department,
    ...(typeof raw.personalScope === 'boolean' ? { personalScope: raw.personalScope } : {}),
    hasRecording,
    recordingSize,
  };
}

export function normalizeLivekitServerUrl(rawUrl: string | undefined | null): string {
  const fallback = typeof window !== 'undefined' && window.location?.protocol === 'https:' && window.location.host
    ? `wss://${window.location.host}/livekit`
    : 'ws://127.0.0.1:7880';
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return fallback;
  if (typeof window !== 'undefined' && window.location?.protocol === 'https:' && window.location.host && rawUrl.startsWith('ws://')) {
    return `wss://${window.location.host}/livekit`;
  }
  return rawUrl;
}

export function readCallSession(): ActiveCallSession | null {
  const data = read(CALL_SESSION_KEY, true);
  if (!object(data)) return null;
  if (typeof data.meetingId !== 'string' || typeof data.token !== 'string' || typeof data.roomName !== 'string') return null;
  return {
    meetingId: data.meetingId,
    roomCode: typeof data.roomCode === 'string' ? data.roomCode : undefined,
    roomName: data.roomName,
    token: data.token,
    serverUrl: normalizeLivekitServerUrl(typeof data.serverUrl === 'string' ? data.serverUrl : null),
    joinedAt: typeof data.joinedAt === 'number' ? data.joinedAt : Date.now(),
  };
}
export function saveCallSession(session: ActiveCallSession | null): boolean {
  try {
    if (!session) {
      window.sessionStorage.removeItem(accountKey(CALL_SESSION_KEY));
      return true;
    }
    return write(CALL_SESSION_KEY, session, true);
  } catch {
    return false;
  }
}
// Bind storage to the account at mount, including late async callbacks from an old session.
export function scopedSummaryStorage(employeeId: string | null) {
  const bind = <A extends unknown[], R>(fn: (...args: A) => R) => (...args: A): R => withAccountScope(employeeId, () => fn(...args));
  return { readSummaryHistory: bind(readSummaryHistory), readSummarySession: bind(readSummarySession),
    saveSummaryHistory: bind(saveSummaryHistory), saveSummarySession: bind(saveSummarySession),
    summaryTokenFor: bind(summaryTokenFor), readInProgressSummaries: bind(readInProgressSummaries),
    saveInProgressSummary: bind(saveInProgressSummary), removeInProgressSummary: bind(removeInProgressSummary),
    readActiveView: bind(readActiveView), saveActiveView: bind(saveActiveView),
    readCallSession: bind(readCallSession), saveCallSession: bind(saveCallSession) };
}

export function clearSummarySession() {
  try {
    for (const key of [SESSION_KEY, IN_PROGRESS_KEY, TOKEN_KEY, CALL_SESSION_KEY]) window.sessionStorage.removeItem(accountKey(key));
  } catch { /* A revoked server session remains revoked even if browser storage is blocked. */ }
}

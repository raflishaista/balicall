import { useRoomCodeCooldown } from './useRoomCodeCooldown';
import { SummaryEvidence } from './SummaryEvidence';
import { recordingDownloadName } from './recordingDownload';
import { usePostMeetingBatch } from './usePostMeetingBatch';
import type { PostMeetingBatchJob } from './usePostMeetingBatch';
import { lazy, Suspense, useState, useEffect, useRef, useCallback, useId } from 'react';
import { ApiError, apiRequest, meetingPath, API_BASE, featureError } from './api';
import { SettingsPage } from './SettingsPage';
import { DocumentationPage } from './DocumentationPage';
import { isServerTranscriptionUnavailable, useBackendHealth } from './useBackendHealth';
import { UserAvatar } from './ProfileEditor';
import { NotificationCenter } from './NotificationCenter';
import { EmployeeInvites } from './EmployeeInvites';
import { AIProcessingIndicator } from './AIProcessingIndicator';
import { BalitowerLoading } from './BalitowerLoading';
import { MeetingInfo } from './MeetingInfo';
import { ScheduleReminders } from './ScheduleReminders';
import { useScheduleFeed } from './useScheduleFeed';
import { usePreferences } from './usePreferences';
import { mediaChoices, resolveTranscriptionPreferences, getRecommendedProvider } from './preferences';
import type { MeetingPreferences } from './preferences';
import { createSaveQueue } from './saveQueue';
import { createTranscriptDelivery } from './transcriptDelivery';
import './App.css';
import { isNoSpeechError, NO_SPEECH_MESSAGE, upsertSummary, mergeSummaryRecords, validSummary, normalizeDbSummary, normalizeArchiveTranscripts, scopedSummaryStorage, normalizeLivekitServerUrl } from './summaryHistory';
import { McpReviewPanel } from './McpReviewPanel';
import type { AuthUser } from './AuthGate';
import type { MeetingSummary, TranscriptEntry, SummaryRecord, InProgressRecord } from './summaryHistory';
import { ADMIN_SECTIONS, routeToHash, hashToRoute, isSameRoute, sanitizeRouteForGuest, sanitizeRouteForUser, syncBrowserHistory, type AdminSection } from './navigation';
import type { AppView, SettingsSection, RouteState } from './navigation';
import { SummaryHistoryView } from './SummaryHistoryView';
import { RecordingUploadView } from './RecordingUploadView';
import { BrandLogo, HomeDashboard, LobbyView, WorkspaceSidebar } from './Workspace';
import { generateRoomCode, normalizeRoomCode } from './roomCode';
import { ScheduleView, type ScheduledMeeting } from './ScheduleView';
import { initials } from './presentation';
import { supportsSharedMicrophone, qwenDiarizationForModel } from './preferences';
import type { LiveFinal } from './liveTranscription';
import { liveTranscriptBody, modelPreferencePatch } from './modelSelection';
import { speakerDisplayLabel } from './transcriptSpeakers';
import type { SpeakerNameChange } from './SpeakerNameEditor';
import { mergeTranscripts } from './transcriptMerge';
import { usePreJoinMedia } from './usePreJoinMedia';
import { usePageFocus } from './usePageFocus';
import type { JoinMediaChoices } from './usePreJoinMedia';
import { PreJoinPreview } from './PreJoinPreview';
import { LogOut, Copy, Check, ArrowRight, Clock, AlertCircle, Loader2, Search, ChevronLeft, Home, Sparkles, Video, CalendarX, Info, Download, FileText } from 'lucide-react';
import { downloadMeetingFile, fetchMeetingFiles, formatFileSize, type MeetingFile } from './meetingFiles';

type MeetingRole = 'host' | 'co-host' | 'participant';

function computeSyncedStartMs(startedAt?: string | null, serverNow?: string | null): number | null {
  const startMs = startedAt ? Date.parse(startedAt) : NaN;
  if (!Number.isFinite(startMs)) return null;
  const serverNowMs = serverNow ? Date.parse(serverNow) : NaN;
  const clockOffset = Number.isFinite(serverNowMs) ? Date.now() - serverNowMs : 0;
  return startMs + clockOffset;
}

function formatElapsedDuration(totalSeconds: number): string {
  const clamped = Math.max(0, Math.floor(totalSeconds));
  const hours = Math.floor(clamped / 3600);
  const minutes = Math.floor((clamped % 3600) / 60);
  const seconds = clamped % 60;
  const mm = String(minutes).padStart(2, '0');
  const ss = String(seconds).padStart(2, '0');
  return hours > 0 ? `${String(hours).padStart(2, '0')}:${mm}:${ss}` : `${mm}:${ss}`;
}

const InCallView = lazy(() => import('./InCallView').then(module => ({ default: module.InCallView })));
const AdminDashboard = lazy(() => import('./AdminDashboard'));
const ObserverRoomView = lazy(() => import('./ObserverRoomView').then(module => ({ default: module.ObserverRoomView })));
import type { ObserverSessionData } from './ObserverRoomView';

const PRESET_PERSONAS = [
  { id: 'BT-10492', name: 'Rafli Aditya', dept: 'NOC & Core Network' },
  { id: 'BT-10214', name: 'Budi Santoso', dept: 'Field Transmission' },
  { id: 'BT-10883', name: 'Siti Rahma', dept: 'Project Management' },
  { id: 'BT-10550', name: 'Agus Pratama', dept: 'Fiber Infrastructure' },
];

export default function App({ authUser = null, onLogout, logoutPending = false, onProfileUpdated }: { onProfileUpdated?: (user:AuthUser)=>void; authUser?: AuthUser | null; onLogout?: () => Promise<void>; logoutPending?: boolean }) {
  const isGuest = Boolean(authUser?.isGuest);
  const [guestInviteCode, setGuestInviteCode] = useState('');
  const [guestCodeCopied, setGuestCodeCopied] = useState(false);
  const guestCodeInputRef = useRef<HTMLInputElement>(null);
  const guestCodeCopyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [summaryStorage] = useState(() => scopedSummaryStorage(authUser?.employeeId || null));
  const { readSummaryHistory, readSummarySession, saveSummaryHistory, saveSummarySession, summaryTokenFor,
    readInProgressSummaries, saveInProgressSummary, removeInProgressSummary, readActiveView, saveActiveView,
    readCallSession, saveCallSession } = summaryStorage;
  const [initialCallSession] = useState(() => readCallSession());
  const canRestoreCall = Boolean(
    initialCallSession?.token &&
    initialCallSession?.meetingId
  );
  const [initialSummaryState] = useState(() => {
    const history = readSummaryHistory();
    const session = readSummarySession();
    const inProgress = readInProgressSummaries();
    const savedActiveView = readActiveView();
    const selected = session?.open ? history.find(item => item.meetingId === session.meetingId) : undefined;
    const matchingInProgress = session?.open ? inProgress.find(item => item.meetingId === session.meetingId) : undefined;
    return {
      history,
      session: (session?.open || savedActiveView === 'summary') ? session : null,
      selected,
      matchingInProgress,
      savedActiveView,
    };
  });

  const [initialRoute] = useState<RouteState>(() => {
    if (typeof window !== 'undefined' && window.location.hash && window.location.hash !== '#' && window.location.hash !== '#/' && !window.location.hash.startsWith('#main-content')) {
      const parsed = hashToRoute(window.location.hash);
      const sanitized = sanitizeRouteForUser(parsed, authUser);
      if (sanitized.view === 'observer') {
        return { view: 'admin', adminSection: 'live-monitor' };
      }
      return sanitized;
    }
    if (isGuest) return { view: 'lobby', intent: 'join' };
    if (initialSummaryState.session) return { view: 'summary', meetingId: initialSummaryState.session.meetingId || null };
    if (initialSummaryState.savedActiveView === 'summary') return { view: 'summary' };
    if (canRestoreCall) return { view: 'in-call', meetingId: initialCallSession!.meetingId };
    return { view: 'home' };
  });

  const routeSummaryRecord = initialRoute.view === 'summary' && initialRoute.meetingId
    ? initialSummaryState.history.find(item => item.meetingId === initialRoute.meetingId)
    : undefined;
  const initialSession = initialRoute.view === 'summary' && initialRoute.meetingId === initialSummaryState.session?.meetingId ? initialSummaryState.session : null;
  const selectedInitialSummary = routeSummaryRecord || (initialSession ? initialSummaryState.selected : undefined);

  const [inProgressList, setInProgressList] = useState<InProgressRecord[]>(() => readInProgressSummaries());
  const [summaryHistory, setSummaryHistory] = useState(initialSummaryState.history);
  // A previous browser session may predate a change of permissions.
  const [verifiedHistory, setVerifiedHistory] = useState<SummaryRecord[]>([]);
  const [isLoadingDb, setIsLoadingDb] = useState(false);
  const [historyNotice, setHistoryNotice] = useState<string | null>(null);
  const [settingsSection, setSettingsSection] = useState<SettingsSection>(initialRoute.section || 'overview');
  const [adminSection, setAdminSection] = useState<AdminSection>(initialRoute.adminSection ?? 'overview');
  const [recordingId, setRecordingId] = useState<string | null>(initialRoute.recordingId || null);
  const [meetingIntent, setMeetingIntent] = useState<'create' | 'join'>(initialRoute.intent || (isGuest ? 'join' : 'create'));
  const [createWaitingRoom, setCreateWaitingRoom] = useState(false);
  const [createPostMeetingBatch, setCreatePostMeetingBatch] = useState(false);
  const [waitingRoomState, setWaitingRoomState] = useState<{
    meetingId: string;
    roomName: string;
    roomCode?: string;
    employeeId: string;
    employeeName: string;
    department: string;
    intent: 'create' | 'join';
    mediaChoices: JoinMediaChoices;
    status: 'waiting' | 'denied' | 'ended';
  } | null>(null);
  const [lobbyInviteCode, setLobbyInviteCode] = useState(initialRoute.roomCode);
  const otherLobbyDraft = useRef<{ name: string; code: string } | null>(null);
  const [observerSession, setObserverSession] = useState<ObserverSessionData | null>(null);
  const [view, setView] = useState<AppView>(initialRoute.view);
  const contentRef = useRef<HTMLElement>(null);
  usePageFocus(view, contentRef);
  const [recentMeetings, setRecentMeetings] = useState<SummaryRecord[]>([]);
  const scheduleFeed = useScheduleFeed(!isGuest);
  const schedules = scheduleFeed.upcoming;
  const setSchedules = scheduleFeed.update;
  
  // Lobby state
  const DEV_EMPLOYEE = {
    employeeId: 'BT-10492',
    name: 'Rafli Aditya',
    email: 'rafli.aditya@balitower.co.id',
    department: 'NOC & Core Network',
    position: 'Network Operations Engineer',
  };

  const [employeeId, setEmployeeId] = useState(
    authUser?.employeeId || (import.meta.env.DEV ? DEV_EMPLOYEE.employeeId : '')
  );
  const [employeeName, setEmployeeName] = useState(
    authUser?.name || (import.meta.env.DEV ? DEV_EMPLOYEE.name : '')
  );
  const [department, setDepartment] = useState(
    authUser?.department || (import.meta.env.DEV ? DEV_EMPLOYEE.department : '')
  );
  const shouldRestoreCall = Boolean(
    canRestoreCall &&
    (initialRoute.view === 'in-call' && (!initialRoute.meetingId || initialRoute.meetingId === initialCallSession?.meetingId))
  );
  const [roomName, setRoomName] = useState(() =>
    shouldRestoreCall && initialCallSession?.roomName
      ? initialCallSession.roomName
      : (authUser?.guestRoomName || (import.meta.env.DEV ? 'Rapat Tim NOC & Core Network' : ''))
  );
  const [roomCode, setRoomCode] = useState(() =>
    shouldRestoreCall ? initialCallSession?.roomCode || ''
      : authUser?.guestRoomCode || initialRoute.roomCode || (initialRoute.intent === 'join' ? '' : generateRoomCode())
  );
  const [isJoining, setIsJoining] = useState(false);
  const roomCodeCooldown = useRoomCodeCooldown(isGuest ? undefined : authUser?.employeeId);
  const [joinError, setJoinError] = useState<string | null>(null);
  const [personas, setPersonas] = useState(PRESET_PERSONAS);
  const userPreferences = usePreferences();
  const preJoinMedia = usePreJoinMedia(view === 'lobby', mediaChoices(userPreferences.preferences));
  const [callPreferences, setCallPreferences] = useState<MeetingPreferences>(userPreferences.preferences);
  const summaryGeneration = useRef(0);
  // Restoring a session must never start capture without a fresh user action.
  const [joinMedia, setJoinMedia] = useState<JoinMediaChoices>(() => shouldRestoreCall
    ? { ...preJoinMedia.choices, microphoneEnabled: false, cameraEnabled: false }
    : preJoinMedia.choices);
  const joinGeneration = useRef(0);
  const joinPending = useRef(false);
  const endingMeeting = useRef(false);
  
  // Connection state
  const [token, setToken] = useState<string | null>(() => shouldRestoreCall ? initialCallSession!.token : null);
  const [meetingId, setMeetingId] = useState<string | null>(() => shouldRestoreCall ? initialCallSession!.meetingId : null);
  const [meetingRole, setMeetingRole] = useState<MeetingRole>('participant');
  const [meetingHostId, setMeetingHostId] = useState<string | null>(null);
  const [meetingHost, setMeetingHost] = useState<{ meetingId: string; name?: string } | null>(null);
  const [participantPanelRequest, setParticipantPanelRequest] = useState(0);
  const [meetingCoHostIds, setMeetingCoHostIds] = useState<string[]>([]);
  const [screenSharePolicy, setScreenSharePolicy] = useState<'all' | 'co-hosts' | 'host'>('all');
  const [chatDisabled, setChatDisabled] = useState(false);
  const [breakoutState, setBreakoutState] = useState<{
    active: boolean;
    mode: 'auto' | 'choice' | 'manual';
    rooms: Array<{ id: number; name: string; livekitRoom: string }>;
    assignments: Record<string, number>;
    createdAt: string;
  } | null>(null);
  const [activeBreakoutRoomId, setActiveBreakoutRoomId] = useState<number | null>(null);
  const [breakoutToken, setBreakoutToken] = useState<string | null>(null);
  const [breakoutNotice, setBreakoutNotice] = useState<string | null>(null);
  const activeBreakoutRoomIdRef = useRef<number | null>(null);
  activeBreakoutRoomIdRef.current = activeBreakoutRoomId;
  const breakoutStateRef = useRef(breakoutState);
  breakoutStateRef.current = breakoutState;
  const breakoutTransitionRef = useRef(0);
  const breakoutOptOutSessionRef = useRef<string | null>(null);
  const breakoutAutoAssignInFlightRef = useRef<number | null>(null);
  useEffect(() => {
    if (!breakoutNotice) return;
    const timer = setTimeout(() => setBreakoutNotice(null), 6500);
    return () => clearTimeout(timer);
  }, [breakoutNotice]);
  useEffect(() => {
    if (view === 'in-call') return;
    breakoutTransitionRef.current++;
    breakoutOptOutSessionRef.current = null;
    breakoutAutoAssignInFlightRef.current = null;
    activeBreakoutRoomIdRef.current = null;
    setBreakoutState(null);
    setActiveBreakoutRoomId(null);
    setBreakoutToken(null);
    setBreakoutNotice(null);
  }, [view]);
  const [pollState, setPollState] = useState<{
    id: string;
    active: boolean;
    title: string;
    options: string[];
    counts: number[];
    totalVotes: number;
    winners?: string[];
    durationMinutes: number;
    createdAt: string;
    endsAt: string;
    closedAt?: string | null;
    myVote: number | null;
  } | null>(null);
  const [pollHistory, setPollHistory] = useState<Array<{
    id: string;
    active: boolean;
    title: string;
    options: string[];
    counts: number[];
    totalVotes: number;
    winners?: string[];
    durationMinutes: number;
    createdAt: string;
    endsAt: string;
    closedAt?: string | null;
    myVote: number | null;
  }>>([]);
  const [meetingParticipantNames, setMeetingParticipantNames] = useState<Record<string, string>>({});
  const [microphoneRestricted, setMicrophoneRestricted] = useState(false);
  const [mutedParticipantIds, setMutedParticipantIds] = useState<string[]>([]);
  const [speakRequestAt, setSpeakRequestAt] = useState<string | null>(null);
  const [pendingSpeakRequests, setPendingSpeakRequests] = useState<Array<{ identity: string; name: string; speakRequestAt: string }>>([]);
  const [speakRequestPending, setSpeakRequestPending] = useState(false);

  const [sttProvider, setSttProvider] = useState<'browser' | 'server'>('browser');
  const [serverUrl, setServerUrl] = useState(() => normalizeLivekitServerUrl(shouldRestoreCall ? initialCallSession!.serverUrl : null));
  
  // Active call state
  const [transcripts, setTranscripts] = useState<TranscriptEntry[]>(selectedInitialSummary?.transcripts.length ? selectedInitialSummary.transcripts : initialSession?.transcripts ?? []);
  const [activeTab, setActiveTab] = useState<'transcript' | 'attendance'>('transcript');
  const [callDuration, setCallDuration] = useState('00:00');
  const [meetingStartTime, setMeetingStartTime] = useState<number | null>(() => shouldRestoreCall ? initialCallSession!.joinedAt : null);
  const [isSummarizing, setIsSummarizing] = useState(Boolean(initialRoute.view === 'summary' && initialRoute.meetingId && !selectedInitialSummary && !initialSession?.noSpeech));
  const [batchDiarizing, setBatchDiarizing] = useState(false);
  const [summary, setSummary] = useState<MeetingSummary | null>(selectedInitialSummary?.summary || null);
  const [summaryError, setSummaryError] = useState<string | null>(
    initialSession?.noSpeech && !selectedInitialSummary ? NO_SPEECH_MESSAGE : null
  );
  const [summaryMeetingId, setSummaryMeetingId] = useState<string | null>(initialRoute.view === 'summary' ? initialRoute.meetingId || null : null);
  // Never paint a cached archive while its current account permissions are unknown.
  const [archiveLoad, setArchiveLoad] = useState<{ id: string; error?: string; denied?: boolean } | null>(() => {
    if (!summaryMeetingId || initialSession?.noSpeech ||
        (initialSession?.isSummarizing && !selectedInitialSummary)) return null;
    return authUser || !selectedInitialSummary ? { id: summaryMeetingId } : null;
  });
  const [summaryToken, setSummaryToken] = useState<string | null>(initialSession?.token || (routeSummaryRecord ? summaryTokenFor(routeSummaryRecord.meetingId) : null));
  const [summaryRoomName, setSummaryRoomName] = useState<string>(selectedInitialSummary?.roomName || initialSession?.roomName || '');
  const [summaryHasRecording, setSummaryHasRecording] = useState<boolean>(Boolean(selectedInitialSummary?.hasRecording));
  const [copied, setCopied] = useState(false);
  const [transcriptSaveError, setTranscriptSaveError] = useState<string | null>(null);
  const [pendingSaves, setPendingSaves] = useState(0);
  const [callError, setCallNotice] = useState<{ message: string } | null>(null);
  const setCallError = useCallback((update: React.SetStateAction<string | null>) => {
    setCallNotice(previous => {
      const message = typeof update === 'function' ? update(previous?.message ?? null) : update;
      if (typeof update === 'function' && message === previous?.message) return previous;
      // A repeated error starts a fresh dismissal timer.
      return message ? { message } : null;
    });
  }, []);
  useEffect(() => {
    if (!callError) return;
    const timer = window.setTimeout(() => setCallNotice(null), 6000);
    return () => window.clearTimeout(timer);
  }, [callError]);
  const [meetingEndedModal, setMeetingEndedModal] = useState<{ roomName: string; isGuest: boolean } | null>(null);
  const [syncError, setSyncError] = useState<string | null>(null);
  const [recordingPending, setRecordingPending] = useState(false);
  const [recordingError, setRecordingError] = useState<string | null>(null);
  const [isRecording, setIsRecording] = useState(false);
  const recordingRevision = useRef(0);
  const [transcriptDelivery] = useState(() => createTranscriptDelivery(entry => setTranscripts(previous => mergeTranscripts(previous, [entry]))));
  const receiveTranscripts = useCallback((entries: TranscriptEntry[]) => setTranscripts(previous => mergeTranscripts(previous, entries)), []);
  const [saveQueue] = useState(() => createSaveQueue<{ entry: TranscriptEntry | null; meetingId: string }>({
    onSaved: transcriptDelivery.saved,
    onChange: (count, error) => { setPendingSaves(count); setTranscriptSaveError(error); },
  }));

  useEffect(() => {
    if (view !== 'in-call' || !meetingId || !token) return;

    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    const controller = new AbortController();

    const syncMeetingRole = async () => {
      const revision = recordingRevision.current;
      const breakoutRevision = breakoutTransitionRef.current;
      try {
        const data = await apiRequest<{
          status?: string;
          startedAt?: string;
          serverNow?: string;
          currentRole?: MeetingRole;
          recording?: { status: string } | null;
          hostId?: string;
          roomCode?: string;
          participants?: Array<{ employeeId: string; employeeName: string; moderatorMuted?: boolean }>;
          coHostIds?: string[];
          screenSharePolicy?: 'all' | 'co-hosts' | 'host';
          chatDisabled?: boolean;
          breakout?: {
            active: boolean;
            mode: 'auto' | 'choice' | 'manual';
            rooms: Array<{ id: number; name: string; livekitRoom: string }>;
            assignments: Record<string, number>;
            createdAt: string;
          } | null;
          poll?: {
            id: string;
            active: boolean;
            title: string;
            options: string[];
            counts: number[];
            totalVotes: number;
            winners?: string[];
            durationMinutes: number;
            createdAt: string;
            endsAt: string;
            closedAt?: string | null;
            myVote: number | null;
          } | null;
          pollHistory?: Array<{
            id: string;
            active: boolean;
            title: string;
            options: string[];
            counts: number[];
            totalVotes: number;
            winners?: string[];
            durationMinutes: number;
            createdAt: string;
            endsAt: string;
            closedAt?: string | null;
            myVote: number | null;
          }>;
          microphoneRestricted?: boolean;
          speakRequestAt?: string | null;
          pendingSpeakRequests?: Array<{
            identity: string;
            name: string;
            speakRequestAt: string;
          }>;
        }>(meetingPath(meetingId, 'transcript'), {
          headers: { Authorization: `Bearer ${token}` },
          signal: controller.signal,
        });

        if (cancelled) return;

        if ((data as { kicked?: boolean }).kicked) {
          handleKickedFromMeeting();
          return;
        }

        if (data.status === 'ended' && !endingMeeting.current) {
          handleMeetingEndedByHostRef.current?.();
          return;
        }

        const syncedStart = computeSyncedStartMs(data.startedAt, data.serverNow);
        if (syncedStart !== null) {
          setMeetingStartTime(prev => (prev === null || Math.abs(prev - syncedStart) > 2000 ? syncedStart : prev));
        }

        // Role polling continues even when no one speaks. Ignore pre-toggle responses.
        if (revision === recordingRevision.current && data.recording !== undefined) {
          setIsRecording(data.recording?.status === 'active');
        }
        setMeetingRole(data.currentRole || 'participant');
        setMeetingHostId(data.hostId || null);
        if (Array.isArray(data.participants)) {
          const nextNames: Record<string, string> = {};
          const nextMutedIds: string[] = [];
          for (const person of data.participants) {
            if (person.employeeId) {
              nextNames[person.employeeId] = person.employeeName || person.employeeId;
              if (person.moderatorMuted) nextMutedIds.push(person.employeeId);
            }
          }
          setMeetingParticipantNames(nextNames);
          setMutedParticipantIds(nextMutedIds);
        }
        const hostName = data.participants?.find(person => person.employeeId === data.hostId)?.employeeName;
        setMeetingHost(current => current?.meetingId === meetingId && current.name === hostName
          ? current : { meetingId, name: hostName });
        const confirmedCode = normalizeRoomCode(data.roomCode);
        if (confirmedCode) setRoomCode(confirmedCode);
        setMeetingCoHostIds(data.coHostIds || []);
        if (data.screenSharePolicy) setScreenSharePolicy(data.screenSharePolicy);
        if (typeof data.chatDisabled === 'boolean') setChatDisabled(data.chatDisabled);
        setPollState(data.poll || null);
        if (Array.isArray(data.pollHistory)) setPollHistory(data.pollHistory);
        setMicrophoneRestricted(Boolean(data.microphoneRestricted));
        setSpeakRequestAt(data.speakRequestAt || null);
        setPendingSpeakRequests(data.pendingSpeakRequests || []);
        // An older poll must not undo an explicit switch or a confirmed return.
        if (breakoutRevision !== breakoutTransitionRef.current || data.breakout === undefined) {
          timer = setTimeout(syncMeetingRole, 2000);
          return;
        }
        const nextBreakout = data.breakout;
        setBreakoutState(nextBreakout);
        if (!nextBreakout?.active) {
          if (breakoutAutoAssignInFlightRef.current !== null || activeBreakoutRoomIdRef.current !== null) {
            breakoutTransitionRef.current++;
          }
          if (activeBreakoutRoomIdRef.current !== null) {
            setBreakoutNotice('Penyelenggara menutup semua ruang kelompok. Anda telah kembali ke ruang utama.');
          }
          // A late snapshot may still contain the old assignment. A new session has its own createdAt.
          breakoutAutoAssignInFlightRef.current = null;
          setActiveBreakoutRoomId(null);
          setBreakoutToken(null);
        } else if (
          (nextBreakout.mode === 'auto' || nextBreakout.mode === 'manual') &&
          nextBreakout.assignments?.[employeeId] &&
          activeBreakoutRoomIdRef.current === null &&
          breakoutOptOutSessionRef.current !== nextBreakout.createdAt &&
          breakoutAutoAssignInFlightRef.current !== nextBreakout.assignments[employeeId]
        ) {
          const assignedId = nextBreakout.assignments[employeeId];
          const transitionId = ++breakoutTransitionRef.current;
          breakoutAutoAssignInFlightRef.current = assignedId;
          void apiRequest<{ token: string }>(meetingPath(meetingId, `breakout-rooms/${assignedId}/token`), {
            method: 'POST',
            headers: { Authorization: `Bearer ${token}` },
          }).then(res => {
            if (cancelled || transitionId !== breakoutTransitionRef.current) return;
            if (res?.token) {
              activeBreakoutRoomIdRef.current = assignedId;
              setActiveBreakoutRoomId(assignedId);
              setBreakoutToken(res.token);
              setBreakoutNotice(`Penyelenggara memindahkan Anda ke Ruang ${assignedId}. Klik "Kembali ke Ruang Utama" jika ingin kembali.`);
            }
          }).catch(() => {
            if (!cancelled && transitionId === breakoutTransitionRef.current) {
              setBreakoutNotice('Belum bisa masuk ke ruang kelompok. Mencoba lagi…');
            }
          }).finally(() => {
            if (transitionId === breakoutTransitionRef.current && breakoutAutoAssignInFlightRef.current === assignedId) {
              breakoutAutoAssignInFlightRef.current = null;
            }
          });
        }
     
      } catch {
        // Abaikan kegagalan polling sementara; coba lagi pada interval berikutnya.
      }

      if (!cancelled) {
        timer = setTimeout(syncMeetingRole, 2000);
      }
    };

    void syncMeetingRole();

    return () => {
      cancelled = true;
      controller.abort();
      clearTimeout(timer);
    };
  }, [view, meetingId, token]);

  const currentRouteRef = useRef<RouteState>({
    view,
    section: settingsSection,
    adminSection,
    meetingId: summaryMeetingId,
    intent: meetingIntent,
    roomCode: lobbyInviteCode,
    recordingId,
  });
  currentRouteRef.current = {
    view,
    section: settingsSection,
    adminSection,
    meetingId: summaryMeetingId,
    intent: meetingIntent,
    roomCode: lobbyInviteCode,
    recordingId,
  };

  const meetingIdRef = useRef<string | null>(meetingId);
  meetingIdRef.current = meetingId;
  const handleEndMeetingRef = useRef<((generate?: boolean) => Promise<void>) | undefined>(undefined);
  const handleMeetingEndedByHostRef = useRef<(() => void) | undefined>(undefined);

  const settingsDirty = useRef(false);
  const updateSettingsDirty = useCallback((dirty: boolean) => { settingsDirty.current = dirty; }, []);
  const canLeaveSettings = useCallback(() => !settingsDirty.current ||
    window.confirm('Perubahan pengaturan belum disimpan. Buang perubahan dan keluar dari Pengaturan?'), []);
  const logoutWithDraftCheck = async () => {
    if (canLeaveSettings()) await onLogout?.();
  };

  const navigateTo = useCallback((next: RouteState, replace = false) => {
    const sanitized = sanitizeRouteForUser(next, authUser);
    const current = currentRouteRef.current;
    if (isSameRoute(current, sanitized)) {
      return;
    }

    if (current.view === 'settings' && sanitized.view !== 'settings' && !canLeaveSettings()) return;
    if (current.view === 'lobby' && sanitized.view !== 'lobby') {
      joinGeneration.current++;
      joinPending.current = false;
      setIsJoining(false);
      preJoinMedia.stopAll();
    }

    syncBrowserHistory(sanitized, replace);

    if (sanitized.view === 'observer' && !observerSession) {
      syncBrowserHistory({ view: 'admin', adminSection: 'live-monitor' }, true);
      setView('admin');
      setAdminSection('live-monitor');
      return;
    }

    if (sanitized.view !== 'summary' || !sanitized.meetingId) setArchiveLoad(null);
    setView(sanitized.view);
    if (sanitized.view === 'settings') {
      setSettingsSection(sanitized.section || 'overview');
    }
    if (sanitized.view === 'admin') {
      setAdminSection(sanitized.adminSection ?? 'overview');
    }
    if (sanitized.view === 'summary') {
      setSummaryMeetingId(sanitized.meetingId || null);
      if (!sanitized.meetingId) {
        setSummary(null);
        setIsSummarizing(false);
        setSummaryError(null);
      }
    }
    if (sanitized.view === 'recordings') {
      setRecordingId(sanitized.recordingId || null);
    }
    if (sanitized.view === 'lobby') {
      const nextIntent = sanitized.intent || (isGuest ? 'join' : 'create');
      setMeetingIntent(nextIntent);
      setLobbyInviteCode(sanitized.roomCode);
      if (sanitized.roomCode) setRoomCode(sanitized.roomCode);
      else if (nextIntent === 'create') setRoomCode(generateRoomCode());
    }
  }, [
    authUser, isGuest, preJoinMedia, canLeaveSettings, observerSession,
    setIsJoining, setView, setAdminSection, setSettingsSection, setSummaryMeetingId,
    setSummary, setIsSummarizing, setSummaryError, setRecordingId, setMeetingIntent,
    setLobbyInviteCode, setRoomCode,
  ]);

  useEffect(() => {
    syncBrowserHistory(initialRoute, true);
  }, [initialRoute]);

  useEffect(() => {
    if (!archiveLoad) return;
    if (view !== 'summary' || archiveLoad.id !== summaryMeetingId) {
      setArchiveLoad(null);
      return;
    }
    if (archiveLoad.error) return;
    const { id } = archiveLoad;
    const controller = new AbortController();
    const current = () => !controller.signal.aborted && currentRouteRef.current.view === 'summary'
      && currentRouteRef.current.meetingId === id;
    void apiRequest<any>(`/meetings/db-details/${encodeURIComponent(id)}`, { signal: controller.signal })
      .then(details => {
        if (!current()) return;
        if (!details.summary) throw new Error('Belum ada notulen untuk rapat ini.');
        const record = normalizeDbSummary({ ...details, meeting_id: id, room_name: details.meeting?.room_name || details.roomName });
        const token = summaryTokenFor(id);
        setSummary(record.summary);
        setTranscripts(record.transcripts);
        setSummaryRoomName(record.roomName);
        setSummaryHasRecording(Boolean(record.hasRecording));
        setSummaryToken(token);
        setSummaryError(null);
        setIsSummarizing(false);
        saveSummarySession({ meetingId: id, roomName: record.roomName, token, transcripts: record.transcripts, open: true, isSummarizing: false });
        setArchiveLoad(null);
      }).catch(error => {
        if (!current()) return;
        const denied = error instanceof ApiError && error.status === 403;
        setSummary(null);
        setTranscripts([]);
        setSummaryRoomName('');
        setSummaryHasRecording(false);
        setSummaryToken(null);
        setIsSummarizing(false);
        if (denied) {
          setSummaryHistory(previous => previous.filter(item => item.meetingId !== id));
          setVerifiedHistory(previous => previous.filter(item => item.meetingId !== id));
          setRecentMeetings(previous => previous.filter(item => item.meetingId !== id));
          saveSummaryHistory(readSummaryHistory().filter(item => item.meetingId !== id));
          if (readSummarySession()?.meetingId === id) {
            saveSummarySession({ meetingId: '', roomName: '', token: '', transcripts: [], open: false, isSummarizing: false });
          }
        }
        setArchiveLoad({ id, denied, error: denied ? 'Akun Anda tidak memiliki akses ke notulen ini.'
          : 'Periksa tautan atau coba buka kembali notulen dari daftar.' });
      });
    return () => controller.abort();
  }, [archiveLoad, view, summaryMeetingId, summaryTokenFor, readSummarySession, saveSummarySession, readSummaryHistory, saveSummaryHistory]);

  // History rows can omit transcripts. Hydrate completed summaries on list open,
  // reload and browser navigation, without overwriting another meeting's session.
  const archiveId = !authUser && !archiveLoad && view === 'summary' && summary && !isSummarizing && !transcripts.length
    && (summaryHistory.some(item => item.meetingId === summaryMeetingId) || recentMeetings.some(item => item.meetingId === summaryMeetingId))
    ? summaryMeetingId : null;
  useEffect(() => {
    if (!archiveId) return;
    const controller = new AbortController();
    void apiRequest<{ transcripts?: TranscriptEntry[]; hasRecording?: boolean }>(
      `/meetings/db-details/${encodeURIComponent(archiveId)}`, { signal: controller.signal }
    ).then(details => {
      if (controller.signal.aborted || currentRouteRef.current.view !== 'summary'
        || currentRouteRef.current.meetingId !== archiveId) return;
      if (details.hasRecording) setSummaryHasRecording(true);
      const entries = normalizeArchiveTranscripts(details.transcripts);
      if (!entries.length) return;
      setTranscripts(entries);
      const session = readSummarySession();
      if (session?.meetingId === archiveId) saveSummarySession({ ...session, transcripts: entries });
    }).catch(() => {
      if (!controller.signal.aborted) setHistoryNotice('Transkrip belum dapat dimuat. Buka kembali notulen untuk mencoba lagi.');
    });
    return () => controller.abort();
  }, [archiveId, readSummarySession, saveSummarySession]);

  useEffect(() => {
    if (typeof window === 'undefined') return;

    const handlePopState = (event: PopStateEvent) => {
      if (currentRouteRef.current.view === 'in-call') {
        const confirmed = window.confirm('Apakah Anda yakin ingin meninggalkan rapat aktif? Percakapan yang sedang berlangsung akan dihentikan.');
        if (!confirmed) {
          const callRoute: RouteState = { view: 'in-call', meetingId: meetingIdRef.current };
          window.history.pushState(callRoute, '', routeToHash(callRoute));
          return;
        }
        void handleEndMeetingRef.current?.(false);
      }

      const rawRoute: RouteState = (event.state && typeof event.state.view === 'string')
        ? event.state
        : hashToRoute(window.location.hash, currentRouteRef.current);

      const nextRoute = typeof sanitizeRouteForUser === 'function'
        ? sanitizeRouteForUser(rawRoute, authUser)
        : (typeof sanitizeRouteForGuest === 'function' ? sanitizeRouteForGuest(rawRoute, isGuest) : rawRoute);

      if (currentRouteRef.current.view === 'settings' && nextRoute.view !== 'settings' && !canLeaveSettings()) {
        syncBrowserHistory(currentRouteRef.current, false);
        return;
      }
      if (currentRouteRef.current.view === 'lobby' && nextRoute.view !== 'lobby') {
        joinGeneration.current++;
        joinPending.current = false;
        setIsJoining(false);
        preJoinMedia.stopAll();
      }

      if (nextRoute.view === 'observer' && !observerSession) {
        setView('admin');
        setAdminSection('live-monitor');
        syncBrowserHistory({ view: 'admin', adminSection: 'live-monitor' }, true);
        return;
      }

      setView(nextRoute.view);
      if (nextRoute.view === 'settings') {
        setSettingsSection(nextRoute.section || 'overview');
      }
      if (nextRoute.view === 'admin') {
        setAdminSection(nextRoute.adminSection ?? 'overview');
      }
      if (nextRoute.view === 'summary') {
        setArchiveLoad(null);
        const targetMeetingId = nextRoute.meetingId || null;
        setSummaryMeetingId(targetMeetingId);
        if (!targetMeetingId) {
          setSummary(null);
          setIsSummarizing(false);
          setSummaryError(null);
          const session = readSummarySession();
          if (session) saveSummarySession({ ...session, meetingId: '', open: true });
        } else {
          const found = summaryHistory.find(item => item.meetingId === targetMeetingId);
          if (found && !authUser) {
            setSummary(found.summary);
            setTranscripts(found.transcripts);
            setIsSummarizing(false);
            setSummaryError(null);
            setSummaryHasRecording(Boolean(found.hasRecording));
            setSummaryRoomName(found.roomName);
            setSummaryToken(summaryTokenFor(found.meetingId));
          } else {
            summaryGeneration.current++;
            setArchiveLoad({ id: targetMeetingId });
          }
        }
      }
      if (nextRoute.view === 'recordings') {
        setRecordingId(nextRoute.recordingId || null);
      }
      if (nextRoute.view === 'lobby') {
        // A history entry starts a new lobby, not a tab switch in the current draft.
        const intent = isGuest ? 'join' : nextRoute.intent || 'create';
        const invite = intent === 'join' ? nextRoute.roomCode : undefined;
        otherLobbyDraft.current = null;
        setMeetingIntent(intent);
        setLobbyInviteCode(invite);
        setRoomCode(intent === 'create' ? generateRoomCode() : invite || authUser?.guestRoomCode || '');
        setRoomName(isGuest ? authUser?.guestRoomName || '' : '');
        setJoinError(null);
      }
    };

    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, [canLeaveSettings, isGuest, summaryHistory, readSummarySession, saveSummarySession, summaryTokenFor, authUser, preJoinMedia, observerSession]);

  useEffect(() => {
    if (view !== 'in-call') return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [view]);

  useEffect(() => {
    if (view !== 'in-call' && view !== 'lobby') {
      saveActiveView(view);
    }
    const session = readSummarySession();
    if (session) saveSummarySession({ ...session, open: view === 'summary' });
  }, [view, readSummarySession, saveSummarySession, saveActiveView]);

  const finishEmptySummary = useCallback((id: string) => {
    removeInProgressSummary(id);
    setInProgressList(readInProgressSummaries().filter(item => item.meetingId !== id));
    const current = readSummarySession();
    if (current?.meetingId === id) {
      saveSummarySession({ ...current, noSpeech: true, isSummarizing: false });
    }
    setSummaryError(NO_SPEECH_MESSAGE);
    setIsSummarizing(false);
  }, [
    readSummarySession, saveSummarySession, removeInProgressSummary, readInProgressSummaries,
    setInProgressList, setSummaryError, setIsSummarizing,
  ]);

  // Robust reload recovery: poll for in-progress summaries without immediately throwing errors
  useEffect(() => {
    const session = initialSession;
    if (!session?.isSummarizing || session.noSpeech || initialSummaryState.selected || !session.meetingId) return;
    let cancelled = false;
    const controller = new AbortController();
    const generation = ++summaryGeneration.current;
    let pollTimer: ReturnType<typeof setTimeout>;

    const poll = async (attempt = 0) => {
      if (cancelled || generation !== summaryGeneration.current) return;
      try {
        const data = await apiRequest<{
          summary: MeetingSummary | null;
          transcripts: TranscriptEntry[];
          isSummarizing?: boolean;
        }>(meetingPath(session.meetingId, 'transcript'), {
          headers: session.token ? { Authorization: 'Bearer ' + session.token } : {},
          signal: controller.signal,
        });

        if (cancelled || generation !== summaryGeneration.current) return;

        if (validSummary(data.summary)) {
          setSummary(data.summary);
          setTranscripts(data.transcripts);
          setIsSummarizing(false);
          setSummaryError(null);
          const record: SummaryRecord = {
            meetingId: session.meetingId,
            roomName: session.roomName,
            savedAt: data.summary.generatedAt || new Date().toISOString(),
            summary: data.summary,
            transcripts: data.transcripts,
          };
          const next = upsertSummary(readSummaryHistory(), record);
          setSummaryHistory(next);
          saveSummaryHistory(next);
          removeInProgressSummary(session.meetingId);
          setInProgressList(readInProgressSummaries());
          return;
        }

        // Trigger summarize if first attempt and token exists
        if (attempt === 0 && session.token) {
          apiRequest<{ summary: MeetingSummary }>(
            meetingPath(session.meetingId, 'summarize'),
            {
              method: 'POST',
              headers: { Authorization: 'Bearer ' + session.token, 'Content-Type': 'application/json' },
              body: '{}',
              signal: controller.signal,
            },
            125000
          ).then(res => {
            if (cancelled || generation !== summaryGeneration.current) return;
            if (validSummary(res.summary)) {
              setSummary(res.summary);
              setTranscripts(data.transcripts.length ? data.transcripts : session.transcripts);
              setIsSummarizing(false);
              setSummaryError(null);
              const record: SummaryRecord = {
                meetingId: session.meetingId,
                roomName: session.roomName,
                savedAt: res.summary.generatedAt || new Date().toISOString(),
                summary: res.summary,
                transcripts: data.transcripts.length ? data.transcripts : session.transcripts,
              };
              const next = upsertSummary(readSummaryHistory(), record);
              setSummaryHistory(next);
              saveSummaryHistory(next);
              removeInProgressSummary(session.meetingId);
              setInProgressList(readInProgressSummaries());
            }
          }).catch(err => {
            if (cancelled || generation !== summaryGeneration.current) return;
            if (isNoSpeechError(err)) {
              clearTimeout(pollTimer);
              cancelled = true;
              controller.abort();
              finishEmptySummary(session.meetingId);
              return;
            }
            console.warn('Summarize re-trigger note:', err);
          });
        }

        if (attempt < 30) {
          pollTimer = setTimeout(() => void poll(attempt + 1), 3000);
        } else {
          setSummaryError('Waktu proses notulen melebihi batas. Silakan coba buat notulen lagi.');
          setIsSummarizing(false);
        }
      } catch (error) {
        if (cancelled || generation !== summaryGeneration.current) return;
        if (attempt < 5) {
          pollTimer = setTimeout(() => void poll(attempt + 1), 3000);
        } else {
          setSummaryError(error instanceof Error ? error.message : 'Gagal memulihkan proses notulen.');
          setIsSummarizing(false);
        }
      }
    };

    void poll(0);

    return () => {
      cancelled = true;
      controller.abort();
      clearTimeout(pollTimer);
    };
  }, [finishEmptySummary, initialSession, initialSummaryState, readSummaryHistory, removeInProgressSummary, saveSummaryHistory, readInProgressSummaries]);

  const openSavedSummary = (record: SummaryRecord) => {
    summaryGeneration.current++;
    if (authUser) {
      setCopied(false);
      setArchiveLoad({ id: record.meetingId });
      navigateTo({ view: 'summary', meetingId: record.meetingId });
      return;
    }
    setIsSummarizing(false);
    setSummaryError(null);
    setCopied(false);
    setSummary(record.summary);
    setTranscripts(normalizeArchiveTranscripts(record.transcripts));
    setSummaryMeetingId(record.meetingId);
    setSummaryRoomName(record.roomName);
    setSummaryHasRecording(Boolean(record.hasRecording));
    const savedToken = summaryTokenFor(record.meetingId);
    setSummaryToken(savedToken);
    saveSummarySession({
      meetingId: record.meetingId,
      roomName: record.roomName,
      token: savedToken,
      transcripts: normalizeArchiveTranscripts(record.transcripts),
      open: true,
      isSummarizing: false,
    });
    saveActiveView('summary');
    navigateTo({ view: 'summary', meetingId: record.meetingId });
  };

  const openInProgressSummary = (record: InProgressRecord) => {
    summaryGeneration.current++;
    setIsSummarizing(true);
    setSummary(null);
    setSummaryError(null);
    setSummaryMeetingId(record.meetingId);
    setSummaryRoomName(record.roomName);
    const savedToken = record.token || summaryTokenFor(record.meetingId);
    setSummaryToken(savedToken);
    setTranscripts(record.transcripts);
    saveSummarySession({
      meetingId: record.meetingId,
      roomName: record.roomName,
      token: savedToken,
      transcripts: record.transcripts,
      open: true,
      isSummarizing: true,
    });
    saveActiveView('summary');
    navigateTo({ view: 'summary', meetingId: record.meetingId });
    void triggerSummarize(record.meetingId, savedToken, record.roomName, record.transcripts);
  };

  const healthStatus = useBackendHealth();
  const backendHealth = healthStatus.health;
  const healthChecked = healthStatus.checked;
  const meetingReady = backendHealth?.livekitStatus === 'reachable';
  const transcriptionUnavailable = isServerTranscriptionUnavailable(backendHealth);
  const [creationBlocked, setCreationBlocked] = useState(false);
  useEffect(() => {
    if (meetingReady || view !== 'home') setCreationBlocked(false);
  }, [meetingReady, view]);

  useEffect(() => {
    let cancelled = false;
    if (!isGuest) apiRequest<{ employees?: { employee_id: string; name: string; department: string }[] }>('/employees', {}, 5000)
      .then(data => {
        if (!cancelled && data?.employees && data.employees.length > 0) {
          setPersonas(data.employees.map(employee => ({ id: employee.employee_id, name: employee.name, dept: employee.department })));
        }
      }).catch(() => {});
    return () => { cancelled = true; };
  }, [isGuest]);

  const fetchDbSummaries = useCallback(async () => {
    try {
      setIsLoadingDb(true);
      const data = await apiRequest<{ success: boolean; summaries: any[]; inProgress?: any[] }>('/meetings/db-summaries', {}, 5000);
      if (data?.summaries && Array.isArray(data.summaries)) {
        const dbRecords = data.summaries.map(normalizeDbSummary);
        if (authUser) setVerifiedHistory(dbRecords);
        setSummaryHistory(prev => {
          const merged = mergeSummaryRecords(prev, dbRecords);
          saveSummaryHistory(merged);
          return merged;
        });
        setHistoryNotice('Arsip notulen berhasil disinkronkan dengan server.');
        setTimeout(() => setHistoryNotice(null), 3500);
      }
    } catch (err) {
      console.warn('DB summaries fetch note:', err);
      if (authUser) setVerifiedHistory([]);
      setHistoryNotice(authUser ? 'Daftar notulen belum dapat diverifikasi. Coba sinkronkan kembali.'
        : 'Menggunakan arsip notulen lokal (database standby).');
      setTimeout(() => setHistoryNotice(null), 3500);
    } finally {
      setIsLoadingDb(false);
    }
  }, [authUser, saveSummaryHistory]);

  useEffect(() => {
    if (!isGuest) void fetchDbSummaries();
  }, [fetchDbSummaries, isGuest]);

  useEffect(() => {
    if (view !== 'in-call' || !meetingStartTime) return;
    const tick = () => {
      const elapsed = Math.max(0, Math.floor((Date.now() - meetingStartTime) / 1000));
      setCallDuration(formatElapsedDuration(elapsed));
    };
    tick();
    const interval = setInterval(tick, 1000);
    return () => clearInterval(interval);
  }, [view, meetingStartTime]);

  useEffect(() => {
    if (!pendingSaves) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ''; };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [pendingSaves]);

  const handleCreateSchedule = async (scheduleData: {
    title: string;
    roomName: string;
    description: string;
    hostId: string;
    hostName: string;
    department: string;
    scheduledStart: string;
    scheduledEnd: string;
  }) => {
    const data = await apiRequest<{ success: boolean; schedule: ScheduledMeeting }>('/schedules', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(scheduleData),
    });
    if (data.schedule) {
      setSchedules(prev => [data.schedule, ...prev].sort((a, b) => Date.parse(a.scheduledStart) - Date.parse(b.scheduledStart)));
    }
    return data.schedule;
  };

  const applyPostMeetingBatch = useCallback((job: PostMeetingBatchJob) => {
    if (!summaryMeetingId || !validSummary(job.summary) || !job.transcripts?.length) return;
    summaryGeneration.current++;
    setSummary(job.summary);
    setTranscripts(job.transcripts);
    setIsSummarizing(false);
    setSummaryError(null);
    setSummaryHasRecording(true);
    const previous = readSummaryHistory().find(record => record.meetingId === summaryMeetingId);
    const record: SummaryRecord = {...previous, meetingId:summaryMeetingId, roomName:summaryRoomName, hasRecording:true,
      summary:job.summary, transcripts:job.transcripts, savedAt:job.summary.generatedAt || new Date().toISOString()};
    const next = upsertSummary(readSummaryHistory(), record);
    setSummaryHistory(next); saveSummaryHistory(next);
    removeInProgressSummary(summaryMeetingId);
    setInProgressList(readInProgressSummaries());
  }, [summaryMeetingId, summaryRoomName, readSummaryHistory, saveSummaryHistory, removeInProgressSummary, readInProgressSummaries]);
  const postMeetingBatchState = usePostMeetingBatch({meetingId:summaryMeetingId, token:summaryToken,
    enabled:view === 'summary' && !archiveLoad, onResult:applyPostMeetingBatch});

  const handleCancelSchedule = async (id: string) => {
    await apiRequest<{ success: boolean }>(`/schedules/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
    setSchedules(prev => prev.filter(s => s.id !== id));
  };

  const handleReschedule = async (id: string, updateData: {
    scheduledStart: string;
    scheduledEnd: string;
    title?: string;
    description?: string;
    roomName?: string;
  }) => {
    const data = await apiRequest<{ success: boolean; schedule: ScheduledMeeting }>(`/schedules/${encodeURIComponent(id)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(updateData),
    });
    if (data.schedule) {
      setSchedules(prev => prev.map(s => s.id === id ? data.schedule : s).sort((a, b) => Date.parse(a.scheduledStart) - Date.parse(b.scheduledStart)));
    }
  };

  const handleJoinScheduledRoom = (scheduledRoomOrCode: string) => {
    const trimmed = scheduledRoomOrCode.trim();
    const matched = schedules.find(
      s => (s.roomCode && s.roomCode.toUpperCase() === trimmed.toUpperCase()) || s.roomName.toLowerCase() === trimmed.toLowerCase()
    );
    const resolvedCode = matched?.roomCode || (/^[A-Za-z0-9]{5}$/.test(trimmed) ? trimmed.toUpperCase() : '');
    setRoomName(matched?.roomName || trimmed);
    setRoomCode(resolvedCode);
    openLobby('join', undefined, resolvedCode);
  };

  const openSchedule = () => {
    joinGeneration.current++; joinPending.current = false; setIsJoining(false); preJoinMedia.stopAll();
    saveActiveView('schedule');
    navigateTo({ view: 'schedule' });
  };

  const handleJoin = async () => {
    if (joinPending.current || (meetingIntent === 'join' && roomCodeCooldown.message)) return;
    const userDept = department.trim() || 'General';
    const currentIntent = typeof meetingIntent !== 'undefined' ? meetingIntent : 'create';
    const currentRoomCode = (typeof roomCode !== 'undefined' ? roomCode : '').trim().toUpperCase();

    if (!employeeId.trim() || !employeeName.trim()) {
      setJoinError('Lengkapi identitas.'); return;
    }
    if (currentIntent === 'create') {
      if (!roomName.trim()) {
        setJoinError('Lengkapi identitas dan nama ruang.'); return;
      }
    } else {
      if (!currentRoomCode && !roomName.trim()) {
        setJoinError('Masukkan 5 digit kode ruang rapat.'); return;
      }
    }
    const cleanId = employeeId.trim();

    // DISABLED ID FORMAT CHECK (saved for future re-enabling):
    /*
    if (!isGuest && !/^BT-\d{4,6}$/i.test(cleanId)) {
      setJoinError('Format ID Salah.');
      return;
    }
    */

    const mediaChoices = preJoinMedia.prepareJoin();
    if ((mediaChoices.microphoneEnabled || mediaChoices.cameraEnabled) && (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia)) {
      setJoinError('Mikrofon membutuhkan HTTPS atau localhost. Untuk PC lain, gunakan alamat HTTPS aplikasi.'); return;
    }
    const generation = ++joinGeneration.current;
    joinPending.current = true;
    setJoinError(null); setCallError(null); setSyncError(null); setIsJoining(true);
    try {
      if (currentIntent === 'create') {
        const latest = await apiRequest<{ status: string; livekitStatus?: string }>('/health', {}, 5000).catch(() => null);
        if (generation !== joinGeneration.current) return;
        if (latest?.status !== 'ok' || latest.livekitStatus !== 'reachable') {
          setJoinError('Layanan rapat tidak tersedia. Rapat belum dibuat. Silakan coba lagi.');
          return;
        }
      }
      const payload: Record<string, any> = {
        roomName: roomName.trim() || currentRoomCode,
        employeeId: cleanId,
        employeeName: employeeName.trim(),
        department: userDept,
        intent: currentIntent,
      };
      if (currentIntent === 'create') {
        payload.waitingRoom = typeof createWaitingRoom !== 'undefined' ? createWaitingRoom : false;
      }
      if (currentRoomCode) {
        payload.roomCode = currentRoomCode;
      }
      const data = await apiRequest<{
        waiting?: boolean;
        token?: string;
        url?: string;
        meetingId: string;
        startedAt?: string;
        serverNow?: string;
        sttProvider?: 'browser' | 'server';
        roomName?: string;
        roomCode?: string;
      }>('/token', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (generation !== joinGeneration.current) return;
      if (data.waiting) {
        setWaitingRoomState({
          meetingId: data.meetingId,
          roomName: data.roomName || roomName.trim(),
          roomCode: data.roomCode || currentRoomCode,
          employeeId: cleanId,
          employeeName: employeeName.trim(),
          department: userDept,
          intent: currentIntent,
          mediaChoices,
          status: 'waiting',
        });
        return;
      }
      if (!data.token || !data.url) throw new Error('Token rapat tidak tersedia.');
      const tokenStr = data.token;
      const serverUrlStr = typeof normalizeLivekitServerUrl === 'function' ? normalizeLivekitServerUrl(data.url) : data.url;
      const resolvedSttProvider = data.sttProvider || 'browser';
      endingMeeting.current = false;
      summaryGeneration.current++;
      // Old summary work must not pause ASR or lock controls in the new room.
      setIsSummarizing(false);
      setBatchDiarizing(false);
      setCallPreferences({
        ...userPreferences.preferences,
        sharedRoomMic: mediaChoices.sharedRoomMic ?? userPreferences.preferences.sharedRoomMic ?? false,
        liveDiarization: mediaChoices.liveDiarization ?? userPreferences.preferences.liveDiarization ?? true,
        batchDiarization: mediaChoices.batchDiarization ?? userPreferences.preferences.batchDiarization ?? true,
      });
      setJoinMedia(mediaChoices);
      transcriptDelivery.beginMeeting(data.meetingId);
      const recommended = getRecommendedProvider(backendHealth?.sttConfigured || false);
      const defaultProvider = userPreferences.preferences.transcriptionProvider === 'auto' ? recommended : resolvedSttProvider;
      const activeRoomName = data.roomName || roomName.trim();
      const activeRoomCode = data.roomCode || currentRoomCode;
      if (data.roomName) setRoomName(data.roomName);
      if (data.roomCode) setRoomCode(data.roomCode);
      const syncedStart = (typeof computeSyncedStartMs === 'function' ? computeSyncedStartMs(data.startedAt, data.serverNow) : null) ?? Date.now();
      if (typeof saveCallSession === 'function') saveCallSession({
        meetingId: data.meetingId,
        roomName: activeRoomName,
        roomCode: activeRoomCode,
        token: tokenStr,
        serverUrl: serverUrlStr,
        joinedAt: syncedStart,
      });
      setToken(tokenStr); setMeetingId(data.meetingId); setServerUrl(serverUrlStr); setSttProvider(resolveTranscriptionPreferences(userPreferences.preferences, backendHealth?.sttConfigured || false, backendHealth?.sttModels || [], backendHealth?.sttModel || '', defaultProvider).provider);
      const initialDuration = typeof formatElapsedDuration === 'function'
        ? formatElapsedDuration(Math.max(0, Math.floor((Date.now() - syncedStart) / 1000)))
        : '00:00';
      setTranscripts([]); setCallDuration(initialDuration); setMeetingStartTime(syncedStart); setRecordingError(null); setIsRecording(false);
      setGuestInviteCode('');
      if (typeof setMeetingRole === 'function') setMeetingRole('participant');
      if (typeof setMeetingHost === 'function') setMeetingHost(null);
      if (typeof setParticipantPanelRequest === 'function') setParticipantPanelRequest(0);
      setSummary(null); setSummaryError(null); setSummaryMeetingId(null); setSummaryToken(null); setSummaryRoomName('');
      navigateTo({ view: 'in-call', meetingId: data.meetingId });
      if (currentIntent === 'create' && createPostMeetingBatch && backendHealth?.qwenBatchConfigured) {
        void apiRequest<{ success: boolean; recording?: { status: string } }>(
          meetingPath(data.meetingId, 'recording/start'),
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${tokenStr}`,
            },
            body: JSON.stringify({
              audioOnly: true,
              postMeetingBatch: true,
              language: userPreferences.preferences.speechLanguage === 'en-US' ? 'en' : 'id',
            }),
          }
        ).then(recRes => {
          if (recRes?.recording?.status === 'active') setIsRecording(true);
        }).catch(err => {
          setRecordingError(err instanceof Error ? err.message : 'Gagal memulai rekaman batch Qwen otomatis.');
        });
      }
    } catch (error) {
      if (generation !== joinGeneration.current) return;
      if (currentIntent === 'join' && roomCodeCooldown.handleLimit(error)) return;
      setJoinError(error instanceof Error ? error.message : 'Gagal bergabung');
    }
    finally { if (generation === joinGeneration.current) { joinPending.current = false; setIsJoining(false); } }
  };

  const waitingContextRef = useRef({ backendHealth, preferences: userPreferences.preferences });
  waitingContextRef.current = { backendHealth, preferences: userPreferences.preferences };

  useEffect(() => {
    if (!waitingRoomState || waitingRoomState.status !== 'waiting') return;
    let active = true;
    let completing = false;

    const completeAdmission = async () => {
      if (!active || completing) return;
      completing = true;
      try {
        const data = await apiRequest<{
          waiting?: boolean;
          token?: string;
          url?: string;
          meetingId: string;
          startedAt?: string;
          serverNow?: string;
          sttProvider?: 'browser' | 'server';
          roomName?: string;
          roomCode?: string;
        }>('/token', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            roomName: waitingRoomState.roomName || waitingRoomState.roomCode,
            roomCode: waitingRoomState.roomCode,
            employeeId: waitingRoomState.employeeId,
            employeeName: waitingRoomState.employeeName,
            department: waitingRoomState.department,
            intent: waitingRoomState.intent,
          }),
        });
        if (!active || !data.token || !data.url) {
          completing = false;
          return;
        }
        const { backendHealth: latestHealth, preferences: latestPrefs } = waitingContextRef.current;
        setWaitingRoomState(null);
        endingMeeting.current = false;
        summaryGeneration.current++;
        setIsSummarizing(false);
        setBatchDiarizing(false);
        setCallPreferences({
          ...latestPrefs,
          sharedRoomMic: waitingRoomState.mediaChoices.sharedRoomMic ?? latestPrefs.sharedRoomMic ?? false,
          liveDiarization: waitingRoomState.mediaChoices.liveDiarization ?? latestPrefs.liveDiarization ?? true,
          batchDiarization: waitingRoomState.mediaChoices.batchDiarization ?? latestPrefs.batchDiarization ?? true,
        });
        setJoinMedia(waitingRoomState.mediaChoices);
        transcriptDelivery.beginMeeting(data.meetingId);
        const recommended = getRecommendedProvider(latestHealth?.sttConfigured || false);
        const defaultProvider = latestPrefs.transcriptionProvider === 'auto' ? recommended : (data.sttProvider || 'browser');
        if (data.roomName) setRoomName(data.roomName);
        if (data.roomCode) setRoomCode(data.roomCode);
        const syncedStart = computeSyncedStartMs(data.startedAt, data.serverNow) ?? Date.now();
        if (typeof saveCallSession === 'function') saveCallSession({
          meetingId: data.meetingId,
          roomName: data.roomName || waitingRoomState.roomName,
          roomCode: data.roomCode || waitingRoomState.roomCode,
          token: data.token,
          serverUrl: normalizeLivekitServerUrl(data.url),
          joinedAt: syncedStart,
        });
        setToken(data.token);
        setMeetingId(data.meetingId);
        setServerUrl(normalizeLivekitServerUrl(data.url));
        setSttProvider(resolveTranscriptionPreferences(latestPrefs, latestHealth?.sttConfigured || false, latestHealth?.sttModels || [], latestHealth?.sttModel || '', defaultProvider).provider);
        setTranscripts([]); setCallDuration(formatElapsedDuration(Math.max(0, Math.floor((Date.now() - syncedStart) / 1000)))); setMeetingStartTime(syncedStart); setRecordingError(null); setIsRecording(false);
        setGuestInviteCode('');
        setMeetingRole('participant');
        setMeetingHost(null);
        setParticipantPanelRequest(0);
        setSummary(null); setSummaryError(null); setSummaryMeetingId(null); setSummaryToken(null); setSummaryRoomName('');
        navigateTo({ view: 'in-call', meetingId: data.meetingId });
      } catch {
        completing = false;
      }
    };

    const handleStatus = (status: 'waiting' | 'admitted' | 'denied' | 'ended' | 'none') => {
      if (!active) return;
      if (status === 'denied' || status === 'ended') {
        setWaitingRoomState(prev => (prev ? { ...prev, status } : null));
        return;
      }
      if (status === 'admitted') {
        void completeAdmission();
      }
    };

    const checkStatus = async () => {
      try {
        const res = await apiRequest<{ status: 'waiting' | 'admitted' | 'denied' | 'ended' | 'none' }>(
          `/meetings/${encodeURIComponent(waitingRoomState.meetingId)}/waiting-status?employeeId=${encodeURIComponent(waitingRoomState.employeeId)}`
        );
        handleStatus(res.status);
      } catch {
        /* retry on next poll */
      }
    };

    let source: EventSource | null = null;
    if (typeof EventSource !== 'undefined') {
      source = new EventSource(
        `${API_BASE}/meetings/${encodeURIComponent(waitingRoomState.meetingId)}/waiting-events?employeeId=${encodeURIComponent(waitingRoomState.employeeId)}`,
        { withCredentials: true }
      );
      source.addEventListener('status', event => {
        try {
          const parsed = JSON.parse((event as MessageEvent).data) as { status?: 'waiting' | 'admitted' | 'denied' | 'ended' | 'none' };
          if (parsed?.status) handleStatus(parsed.status);
        } catch {
          /* ignore malformed event */
        }
      });
    }

    const timer = setInterval(() => void checkStatus(), 8000);
    void checkStatus();
    return () => {
      active = false;
      source?.close();
      clearInterval(timer);
    };
  }, [waitingRoomState]);

  const triggerSummarize = async (
    targetMeetingId: string,
    targetToken: string,
    targetRoomName: string,
    fallbackTranscripts: TranscriptEntry[],
    leavePromise?: Promise<{ status: string } | void>,
    batchDiarize: boolean = false
  ) => {
    const generation = ++summaryGeneration.current;
    setIsSummarizing(true);
    setSummaryError(null);
    try {
      const left = leavePromise ? await leavePromise : null;
      const data = await apiRequest<{ summary: MeetingSummary; meetingStatus?: string; transcripts?: TranscriptEntry[] }>(
        meetingPath(targetMeetingId, `summarize${batchDiarize ? '?batchDiarize=true' : ''}`),
        {
          method: 'POST',
          headers: { Authorization: 'Bearer ' + targetToken, 'Content-Type': 'application/json' },
          body: JSON.stringify({ batchDiarize }),
        },
        180000
      );
      if (generation !== summaryGeneration.current) return;
      const resultTranscripts = data.transcripts?.length ? data.transcripts : fallbackTranscripts;
      if (data.transcripts?.length) {
        setTranscripts(data.transcripts);
      }
      const isOtherActive = left && typeof left === 'object' && 'status' in left && left.status === 'active';
      const completedSummary =
        isOtherActive
          ? {
              ...data.summary,
              note: [
                data.summary.note,
                'Peserta lain masih berada di meeting. Ringkasan ini memakai transkrip saat permintaan ringkasan dikirim.',
              ]
                .filter(Boolean)
                .join(' '),
            }
          : data.summary;
      setSummary(completedSummary);
      removeInProgressSummary(targetMeetingId);
      setInProgressList(readInProgressSummaries());
      const hadRecording = Boolean((data as any).hasRecording || isRecording);
      setSummaryHasRecording(hadRecording);
      const record: SummaryRecord = {
        meetingId: targetMeetingId,
        roomName: targetRoomName,
        savedAt: data.summary.generatedAt || new Date().toISOString(),
        summary: completedSummary,
        transcripts: resultTranscripts,
        hostId: employeeId,
        hostName: employeeName,
        department,
        hasRecording: hadRecording,
        ...((data as any).recordingSize ? { recordingSize: (data as any).recordingSize } : {}),
      };
      setRecentMeetings(previous => upsertSummary(previous, record).slice(0, 5));
      if (callPreferences.saveSummaryOffline !== false) {
        const next = upsertSummary(readSummaryHistory(), record);
        setSummaryHistory(next);
        if (!saveSummaryHistory(next)) setHistoryNotice('Riwayat belum tersimpan di browser. Unduh atau salin notulen sebelum menutup tab.');
      }
      if (callPreferences.autoCopySummary) {
        try {
          const md = `# Notulen BaliTower Sentra: ${completedSummary.title}\n**Tanggal:** ${new Date(completedSummary.generatedAt || Date.now()).toLocaleDateString('id-ID')} | **Ruang:** ${targetRoomName}\n**Peserta:** ${completedSummary.attendanceSummary?.join(', ') || 'Belum tercatat'}\n**Layanan ringkasan:** ${completedSummary.provider || 'Tidak diketahui'}\n\n---\n### Ringkasan\n${completedSummary.executiveSummary}\n\n### Poin Pembahasan\n${completedSummary.keyDiscussionPoints.map(p => `- ${p}`).join('\n')}\n\n### Keputusan\n${completedSummary.decisions.map(d => `- ${d}`).join('\n')}\n\n### Tindak Lanjut\n${completedSummary.actionItems.map(a => `- [${a.priority}] ${a.task} (@${a.assignee}) - Batas: ${a.deadline}`).join('\n')}`;
          void navigator.clipboard?.writeText(md);
        } catch {
          // ignore clipboard write failure
        }
      }
    } catch (error) {
      if (generation !== summaryGeneration.current) return;
      const rawMessage = error instanceof Error ? error.message : '';
      if (isNoSpeechError(error)) {
        finishEmptySummary(targetMeetingId);
        return;
      }
      const message = rawMessage || 'Gagal membuat notulen AI. Silakan coba lagi.';
      setSummaryError(message);
    } finally {
      if (generation === summaryGeneration.current) setIsSummarizing(false);
    }
  };

  const handleEndMeeting = async (generate = true) => {
    if (isGuest) generate = false;
    if (!meetingId || !token || endingMeeting.current) return;
    endingMeeting.current = true;
    const currentMeetingId = meetingId;
    const currentToken = token;
    const currentRoomName = roomName;
    const capturedTranscripts = [...transcripts];

    // 1. Terminate call media session immediately (turns off microphone, camera, and screen share)
    if (typeof saveCallSession === 'function') saveCallSession(null);
    setToken(null);
    setMeetingStartTime(null);
    setCallDuration('00:00');
    setRecordingPending(false);
    setRecordingError(null);
    setIsRecording(false);

    if (!generate) {
      setMeetingId(null);
      setTranscripts([]);
      saveActiveView('home');
      navigateTo({ view: isGuest ? 'lobby' : 'home', intent: isGuest ? 'join' : undefined });
      void (async () => {
        try { await saveQueue.flush(); } catch (err) { console.warn('Background flush note:', err); }
        const leaveData = await apiRequest<{ status?: string }>(meetingPath(currentMeetingId, 'leave'), {
          method: 'POST',
          headers: { Authorization: 'Bearer ' + currentToken, 'Content-Type': 'application/json' },
          body: '{}',
        }).catch(err => {
          console.warn('Leave request note:', err);
          return { status: 'ended' };
        });
        endingMeeting.current = false;
        if (!isGuest && leaveData?.status === 'ended' && currentRouteRef.current.view === 'home') {
          openInProgressSummary({
            meetingId: currentMeetingId,
            roomName: currentRoomName,
            token: currentToken,
            transcripts: capturedTranscripts,
            startedAt: new Date().toISOString(),
            hostId: employeeId,
            hostName: employeeName,
            department,
          });
        }
      })();
      return;
    }

    // 2. Immediately transition to summary view with loading card
    const inProgressRecord: InProgressRecord = {
      meetingId: currentMeetingId,
      roomName: currentRoomName,
      token: currentToken,
      transcripts: capturedTranscripts,
      startedAt: new Date().toISOString(),
      hostId: employeeId,
      hostName: employeeName,
      department,
    };
    saveInProgressSummary(inProgressRecord);
    setInProgressList(readInProgressSummaries());

    if (!saveSummarySession({
      meetingId: currentMeetingId,
      roomName: currentRoomName,
      token: currentToken,
      transcripts: capturedTranscripts,
      open: true,
      isSummarizing: true,
    })) {
      setHistoryNotice('Browser memblokir penyimpanan sesi. Refresh belum dapat memulihkan halaman ini.');
    }
    saveActiveView('summary');
    navigateTo({ view: 'summary', meetingId: currentMeetingId });
    setIsSummarizing(true);
    setSummary(null);
    setSummaryError(null);
    setSummaryMeetingId(currentMeetingId);
    setSummaryToken(currentToken);
    setSummaryRoomName(currentRoomName);

    // 3. In background: flush queued audio transcripts (bounded), end the meeting immediately, then fetch finalized transcripts and summarize.
    void (async () => {
      try {
        await Promise.race([
          saveQueue.flush(),
          new Promise<void>(resolve => setTimeout(resolve, 3000)),
        ]);
      } catch (flushErr) {
        console.warn('Background transcript flush warning:', flushErr);
      }

      // Notify backend to end the meeting right away so remaining participants are disconnected immediately
      const leavePromise = apiRequest<{ status: string }>(meetingPath(currentMeetingId, 'leave'), {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + currentToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({ endMeeting: true }),
      }).catch(err => {
        console.warn('Leave request note:', err);
        return { status: 'ended' };
      });

      // Fetch the latest finalized transcripts from server
      let finalTranscripts = capturedTranscripts;
      try {
        const transcriptData = await apiRequest<{ transcripts: TranscriptEntry[] }>(
          meetingPath(currentMeetingId, 'transcript'),
          { headers: { Authorization: 'Bearer ' + currentToken } }
        );
        if (transcriptData?.transcripts) {
          finalTranscripts = transcriptData.transcripts;
          setTranscripts(finalTranscripts);
        }
      } catch {
        // Fallback to capturedTranscripts
      }

      // Update in-progress record with all finalized transcripts
      const updatedRecord: InProgressRecord = {
        meetingId: currentMeetingId,
        roomName: currentRoomName,
        token: currentToken,
        transcripts: finalTranscripts,
        startedAt: inProgressRecord.startedAt,
        hostId: employeeId,
        hostName: employeeName,
        department,
      };
      saveInProgressSummary(updatedRecord);
      setInProgressList(readInProgressSummaries());
      saveSummarySession({
        meetingId: currentMeetingId,
        roomName: currentRoomName,
        token: currentToken,
        transcripts: finalTranscripts,
        open: true,
        isSummarizing: true,
      });

      // 4. Request summary in the background with complete transcripts
      const isSharedMic = Boolean(callPreferences.sharedRoomMic || joinMedia.sharedRoomMic);
      const useBatchDiarize = !callPreferences.transcriptionModel.startsWith('qwen3-asr-') && isSharedMic && (callPreferences.batchDiarization ?? joinMedia.batchDiarization ?? true);
      try {
        await triggerSummarize(currentMeetingId, currentToken, currentRoomName, finalTranscripts, leavePromise, useBatchDiarize);
      } finally {
        endingMeeting.current = false;
      }
    })();
  };

  useEffect(() => {
    handleEndMeetingRef.current = handleEndMeeting;
  });

  const handleRetrySummarize = () => {
    if (summaryMeetingId && summaryToken) {
      void triggerSummarize(summaryMeetingId, summaryToken, summaryRoomName || roomName, transcripts);
    } else {
      setSummaryError('Sesi akses rapat sudah tidak tersedia. Hasil yang tersimpan masih dapat dibaca dan disalin dari riwayat.');
    }
  };

  const handleBatchDiarize = async () => {
    const targetMeetingId = summaryMeetingId || meetingId;
    const targetToken = summaryToken || token;
    if (!targetMeetingId || !targetToken || batchDiarizing) return;
    setBatchDiarizing(true);
    setSummaryError(null);
    try {
      const generation = joinGeneration.current;
      type BatchJob = { status: string; error?: string; transcripts?: TranscriptEntry[] };
      const path = meetingPath(targetMeetingId, 'post-meeting-batch');
      const headers = { Authorization: 'Bearer ' + targetToken, 'Content-Type': 'application/json' };
      let { job } = await apiRequest<{ job: BatchJob }>(path, {
        method: 'POST', headers, body: JSON.stringify({ language: callPreferences.speechLanguage === 'en-US' ? 'en' : 'id' }),
      });
      const deadline = Date.now() + 4 * 60 * 60 * 1000;
      while (job.status !== 'done') {
        if (generation !== joinGeneration.current) return;
        if (job.status === 'failed') throw new Error(job.error || 'Batch gagal. Transkrip live tetap tersedia.');
        if (Date.now() > deadline) throw new Error('Pemrosesan masih berlangsung. Buka kembali hasil rapat untuk memeriksa status.');
        await new Promise(resolve => setTimeout(resolve, 3000));
        ({ job } = await apiRequest<{ job: BatchJob }>(path, { headers }));
        if (!job) throw new Error('Status batch tidak ditemukan.');
      }
      if (generation === joinGeneration.current && job.transcripts?.length) {
        setTranscripts(job.transcripts);
        await triggerSummarize(targetMeetingId, targetToken, summaryRoomName || roomName, job.transcripts);
      }
    } catch (err) {
      setSummaryError(err instanceof Error ? err.message : 'Gagal melakukan batch diarization.');
    } finally {
      setBatchDiarizing(false);
    }
  };

  const handleUploadAudioBatch = async (file: File) => {
    if (batchDiarizing || isSummarizing) return;
    setBatchDiarizing(true);
    setIsSummarizing(true);
    setSummary(null);
    setSummaryError(null);
    saveActiveView('summary');
    navigateTo({ view: 'summary' });
    const formData = new FormData();
    formData.append('audio', file);
    try {
      const res = await fetch(`${API_BASE}/audio/batch-diarize`, {
        method: 'POST',
        body: formData,
      });
      if (!res.ok) {
        const errJson = await res.json().catch(() => null);
        throw new Error(errJson?.error || `Upload gagal (${res.status})`);
      }
      const data = await res.json();
      if (data.transcripts?.length) {
        setTranscripts(data.transcripts);
      }
      if (data.meetingId) {
        setSummaryMeetingId(data.meetingId);
        navigateTo({ view: 'summary', meetingId: data.meetingId }, true);
      }
      if (data.token) {
        setSummaryToken(data.token);
      }
      setSummaryRoomName(data.roomName || file.name);
      if (data.summary) {
        setSummary(data.summary);
        const record: SummaryRecord = {
          meetingId: data.meetingId || `batch-${Date.now()}`,
          roomName: data.roomName || file.name,
          savedAt: data.summary.generatedAt || new Date().toISOString(),
          summary: data.summary,
          transcripts: data.transcripts || [],
          hostId: employeeId,
          hostName: employeeName,
          department,
        };
        const next = upsertSummary(readSummaryHistory(), record);
        setSummaryHistory(next);
        saveSummaryHistory(next);
      }
    } catch (err) {
      setSummaryError(err instanceof Error ? err.message : 'Gagal memproses file audio batch.');
    } finally {
      setBatchDiarizing(false);
      setIsSummarizing(false);
    }
  };

  const handleRenameSpeaker = async (change: SpeakerNameChange) => {
    const targetMeeting=meetingId,targetToken=token;
    if (!targetMeeting || !targetToken) throw new Error('Akses rapat tidak tersedia.');
    const data=await apiRequest<{updatedEntries:TranscriptEntry[]}>(meetingPath(targetMeeting,'speaker-name'),{
      method:'POST',headers:{Authorization:'Bearer '+targetToken,'Content-Type':'application/json'},body:JSON.stringify(change),
    });
    for (const entry of data.updatedEntries) transcriptDelivery.saved({meetingId:targetMeeting,entry});
  };

  const handleAddSpeechLine = (value: LiveFinal, model = 'qwen3-asr-0.6b-live', onChatSaved?: () => void) => {
    const text = typeof value === 'string' ? value : value.text;
    if (!text.trim() || !meetingId || !token) return;
    const path = meetingPath(meetingId, 'transcript');
    saveQueue.enqueue(requestId => apiRequest<{ entry: TranscriptEntry | null }>(path, {
      method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify(liveTranscriptBody(value, model, requestId)),
    }).then(result => {
      if (onChatSaved) {
        if (!result.entry) throw new Error('Server belum mengonfirmasi pesan chat.');
        onChatSaved();
      }
      return { ...result, meetingId };
    }));
  };

  const updateMeetingPermissions = useCallback(async (patch: { screenSharePolicy?: 'all' | 'co-hosts' | 'host'; chatDisabled?: boolean }) => {
    if (!meetingId || !token) return;
    const res = await apiRequest<{ success: boolean; screenSharePolicy: 'all' | 'co-hosts' | 'host'; chatDisabled: boolean }>(
      meetingPath(meetingId, 'permissions'),
      {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(patch),
      }
    );
    setScreenSharePolicy(res.screenSharePolicy);
    setChatDisabled(res.chatDisabled);
  }, [meetingId, token]);

  const createBreakoutRooms = useCallback(async (roomCount: number, mode: 'auto' | 'choice' | 'manual', assignments?: Record<string, number>) => {
    if (!meetingId || !token) return;
    const res = await apiRequest<{ breakout: NonNullable<typeof breakoutState> }>(
      meetingPath(meetingId, 'breakout-rooms'),
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ roomCount, mode, ...(assignments ? { assignments } : {}) }),
      }
    );
    setBreakoutState(res.breakout);
  }, [meetingId, token]);

  const joinBreakoutRoom = useCallback(async (roomId: number) => {
    if (!meetingId || !token) return;
    const transitionId = ++breakoutTransitionRef.current;
    breakoutOptOutSessionRef.current = null;
    breakoutAutoAssignInFlightRef.current = null;
    const res = await apiRequest<{ token: string }>(
      meetingPath(meetingId, `breakout-rooms/${roomId}/token`),
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      }
    );
    if (transitionId !== breakoutTransitionRef.current) return;
    if (res?.token) {
      activeBreakoutRoomIdRef.current = roomId;
      setActiveBreakoutRoomId(roomId);
      setBreakoutToken(res.token);
      setBreakoutNotice(`Anda telah bergabung ke Ruang ${roomId}.`);
    }
  }, [meetingId, token]);

  const leaveBreakoutRoom = useCallback(async () => {
    if (!meetingId || !token || activeBreakoutRoomIdRef.current === null) return;
    const session = breakoutStateRef.current?.createdAt;
    const transition = ++breakoutTransitionRef.current;
    breakoutAutoAssignInFlightRef.current = null;
    try {
      const res = await apiRequest<{ success: boolean; breakout: typeof breakoutState }>(
        meetingPath(meetingId, 'breakout-rooms/leave'), {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ createdAt: session }),
        }, 8000
      );
      if (transition !== breakoutTransitionRef.current) return;
      if (!res.success || res.breakout === undefined || res.breakout?.assignments?.[employeeId]) {
        throw new Error('Breakout assignment not cleared');
      }
      breakoutTransitionRef.current++;
      breakoutOptOutSessionRef.current = session || null;
      setBreakoutState(res.breakout);
      activeBreakoutRoomIdRef.current = null;
      setActiveBreakoutRoomId(null);
      setBreakoutToken(null);
      setBreakoutNotice('Kamu sudah keluar dari ruang kelompok. Mikrofon dan kamera dinonaktifkan.');
    } catch {
      if (transition === breakoutTransitionRef.current) {
        setBreakoutNotice('Belum bisa kembali ke ruang utama. Periksa koneksi lalu tekan Kembali ke Ruang Utama lagi.');
      }
    }
  }, [meetingId, token, employeeId]);

  const closeBreakoutRooms = useCallback(async () => {
    if (!meetingId || !token) return;
    breakoutTransitionRef.current++;
    breakoutOptOutSessionRef.current = null;
    breakoutAutoAssignInFlightRef.current = null;
    await apiRequest(meetingPath(meetingId, 'breakout-rooms/close'), {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    });
    activeBreakoutRoomIdRef.current = null;
    setBreakoutState(null);
    setActiveBreakoutRoomId(null);
    setBreakoutToken(null);
    setBreakoutNotice('Semua ruang kelompok telah ditutup. Seluruh peserta kembali ke ruang utama.');
  }, [meetingId, token]);

  const createPoll = useCallback(async (title: string, options: string[], durationMinutes: number) => {
    if (!meetingId || !token) return;
    const res = await apiRequest<{ poll: NonNullable<typeof pollState>; pollHistory?: typeof pollHistory }>(
      meetingPath(meetingId, 'polls'),
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ title, options, durationMinutes }),
      }
    );
    setPollState(res.poll);
    if (Array.isArray(res.pollHistory)) setPollHistory(res.pollHistory);
  }, [meetingId, token]);

  const votePoll = useCallback(async (optionIndex: number) => {
    if (!meetingId || !token) return;
    const res = await apiRequest<{ poll: NonNullable<typeof pollState>; pollHistory?: typeof pollHistory }>(
      meetingPath(meetingId, 'polls/vote'),
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ optionIndex }),
      }
    );
    setPollState(res.poll);
    if (Array.isArray(res.pollHistory)) setPollHistory(res.pollHistory);
  }, [meetingId, token]);

  const closePoll = useCallback(async () => {
    if (!meetingId || !token) return;
    const res = await apiRequest<{ pollHistory?: typeof pollHistory }>(meetingPath(meetingId, 'polls/close'), {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    });
    setPollState(null);
    if (Array.isArray(res?.pollHistory)) setPollHistory(res.pollHistory);
  }, [meetingId, token]);

  const handleKickedFromMeeting = useCallback(() => {
    setToken(null);
    setMeetingId(null);
    if (typeof saveCallSession === 'function') saveCallSession(null);
    navigateTo({ view: isGuest ? 'lobby' : 'home', intent: isGuest ? 'join' : undefined });
    window.dispatchEvent(new CustomEvent('balicall:kicked'));
  }, [isGuest]);

  const handleMeetingEndedByHost = useCallback(() => {
    if (endingMeeting.current) return;
    endingMeeting.current = true;
    const endedMeetingId = meetingIdRef.current;
    const endedRoomName = roomName;
    const endedToken = token;
    const capturedTranscripts = [...transcripts];

    if (typeof saveCallSession === 'function') saveCallSession(null);
    setToken(null);
    setMeetingId(null);
    setMeetingStartTime(null);
    setCallDuration('00:00');
    setRecordingPending(false);
    setRecordingError(null);
    setIsRecording(false);
    setMeetingEndedModal({ roomName: endedRoomName || 'Rapat', isGuest });

    if (isGuest || !endedMeetingId) {
      setTranscripts([]);
      setRoomCode('');
      setRoomName('');
      setJoinError(null);
      saveActiveView('lobby');
      navigateTo({ view: 'lobby', intent: 'join' });
      endingMeeting.current = false;
      return;
    }

    setSummaryMeetingId(endedMeetingId);
    setSummaryToken(endedToken);
    setSummaryRoomName(endedRoomName);
    setSummary(null);
    setSummaryError(null);
    setIsSummarizing(true);
    saveActiveView('summary');
    navigateTo({ view: 'summary', meetingId: endedMeetingId });

    void (async () => {
      try {
        await saveQueue.flush();
      } catch {
        // Ignore background flush error when meeting was already ended by host
      }
      try {
        const details = await apiRequest<{
          summary?: any;
          transcripts?: any[];
          meeting?: { room_name?: string; host_id?: string };
          hasRecording?: boolean;
          recordingSize?: number | null;
        }>(`/meetings/db-details/${encodeURIComponent(endedMeetingId)}`, {}, 5000).catch(() => null);
        if (details?.summary) {
          const normalized = normalizeDbSummary({
            meeting_id: endedMeetingId,
            room_name: details.meeting?.room_name || endedRoomName,
            summary: details.summary,
            transcripts: details.transcripts || capturedTranscripts,
            hasRecording: details.hasRecording,
            recordingSize: details.recordingSize,
          });
          setSummary(normalized.summary);
          setTranscripts(normalized.transcripts);
          setSummaryHasRecording(Boolean(normalized.hasRecording));
          setIsSummarizing(false);
        } else if (endedToken) {
          await triggerSummarize(endedMeetingId, endedToken, endedRoomName, capturedTranscripts);
        } else {
          setIsSummarizing(false);
        }
        void fetchDbSummaries();
      } finally {
        endingMeeting.current = false;
      }
    })();
  }, [isGuest, roomName, token, transcripts, fetchDbSummaries, navigateTo]);

  useEffect(() => {
    handleMeetingEndedByHostRef.current = handleMeetingEndedByHost;
  }, [handleMeetingEndedByHost]);

  const manageParticipant = async (
    participantId: string,
    action: 'promote' | 'demote' | 'transfer-host' | 'mute' | 'unmute' | 'remove' | 'approve-speak'
  ) => {
    if (!meetingId || !token) return;

    const participantPath = meetingPath(
      meetingId,
      `participants/${encodeURIComponent(participantId)}`
    );

    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
    };

    if (action === 'promote' || action === 'demote' || action === 'transfer-host') {
      headers['Content-Type'] = 'application/json';

      await apiRequest(`${participantPath}/role`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({
          role: action === 'transfer-host' ? 'host' : action === 'promote' ? 'co-host' : 'participant',
        }),
      });
    } else if (action === 'mute') {
      headers['Content-Type'] = 'application/json';

      await apiRequest(`${participantPath}/mute`, {
        method: 'POST',
        headers,
        body: JSON.stringify({}),
      });
      setMutedParticipantIds(prev => (prev.includes(participantId) ? prev : [...prev, participantId]));
    } else if (action === 'unmute') {
      await apiRequest(`${participantPath}/unmute`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      });
      setMutedParticipantIds(prev => prev.filter(id => id !== participantId));
      setPendingSpeakRequests(prev => prev.filter(req => req.identity !== participantId));
    } else if (action === 'approve-speak') {
      await apiRequest(
        `${participantPath}/approve-speak`,
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}` },
        });
      setMutedParticipantIds(prev => prev.filter(id => id !== participantId));
      setPendingSpeakRequests(prev => prev.filter(req => req.identity !== participantId));
    } else {
      await apiRequest(participantPath, {
        method: 'DELETE',
        headers,
      });
    }
  };

  const requestToSpeak = async () => {
    if (!meetingId || !token || speakRequestPending) return;

    setSpeakRequestPending(true);

    try {
      await apiRequest(
        meetingPath(meetingId, 'request-to-speak'),
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}` },
        }
      );
    } catch (error) {
      setCallError(
        error instanceof Error
          ? error.message
          : 'Permintaan izin bicara gagal dikirim.'
      );
    } finally {
      setSpeakRequestPending(false);
    }
  };

  const handleCreateLiveSession = (language: string, model = 'whisperlivekit-small', diarize = false, streamId?: string) => {
    if (!meetingId || !token) return Promise.reject(new Error('Akses rapat tidak tersedia.'));
    return apiRequest<{ url: string }>(meetingPath(meetingId, 'live-session'), {
    method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, diarize, language: language.split('-')[0], ...(streamId?{streamId}:{}) }),
    });
  };

  const handleAddAudio = (audio: Blob, language: string, model?: string) => {
    if (!meetingId || !token) return;
    const path = meetingPath(meetingId, 'audio');
    const isSharedMic = supportsSharedMicrophone(model || backendHealth?.sttModel, qwenDiarizationForModel(model || backendHealth?.sttModel, backendHealth)) && Boolean(callPreferences.sharedRoomMic || joinMedia.sharedRoomMic);
    const useLiveDiarize = isSharedMic && (callPreferences.liveDiarization ?? joinMedia.liveDiarization ?? true);
    saveQueue.enqueue(requestId => apiRequest<{ entry: TranscriptEntry | null }>(path, {
      method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': audio.type,
        'X-Request-Id': requestId, 'X-Speech-Language': language.split('-')[0], ...(model ? { 'X-Speech-Model': model } : {}),
        'X-Speech-Diarize': useLiveDiarize ? 'true' : 'false' }, body: audio,
    }, 125000).then(result => ({ ...result, meetingId })));
  };

  const handlePresence = async (connected: boolean) => {
    if (!meetingId || !token || endingMeeting.current) return;
    const generation = joinGeneration.current;
    try { await apiRequest(meetingPath(meetingId, 'presence'), {
      method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: JSON.stringify({ connected }),
    }, 5000); } catch { if (connected && !endingMeeting.current && generation === joinGeneration.current) setSyncError('Kehadiran belum tersinkron. Periksa koneksi layanan.'); }
  };
  const handleToggleRecording = async (enabled: boolean, postMeetingBatch = false) => {
    if (!meetingId || !token || recordingPending) return;
    const generation = joinGeneration.current;
    setRecordingPending(true); setRecordingError(null);
    try {
      const action = enabled ? 'start' : 'stop';
      const data = await apiRequest<{ success: boolean; recording?: { status: string } }>(meetingPath(meetingId, `recording/${action}`), {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ postMeetingBatch, language: callPreferences.speechLanguage === 'en-US' ? 'en' : 'id' }),
      }, 15000);
      if (generation === joinGeneration.current) {
        recordingRevision.current++;
        setIsRecording(data?.recording?.status === 'active');
      }
    } catch (error) {
      if (generation === joinGeneration.current) setRecordingError(featureError(enabled?'Memulai rekaman':'Menghentikan rekaman',error));
    } finally {
      if (generation === joinGeneration.current) setRecordingPending(false);
    }
  };

  const handleToggleSharedMic = useCallback((enabled: boolean) => {
    setCallPreferences(prev => ({ ...prev, sharedRoomMic: enabled }));
    setJoinMedia(prev => ({ ...prev, sharedRoomMic: enabled }));
  }, []);

  const handleToggleLiveDiarization = useCallback((enabled: boolean) => {
    setCallPreferences(prev => ({ ...prev, liveDiarization: enabled }));
    setJoinMedia(prev => ({ ...prev, liveDiarization: enabled }));
  }, []);

  const handleToggleBatchDiarization = useCallback((enabled: boolean) => {
    setCallPreferences(prev => ({ ...prev, batchDiarization: enabled }));
    setJoinMedia(prev => ({ ...prev, batchDiarization: enabled }));
  }, []);

  const copyMarkdownSummary = () => {
    if (!summary) return;
    const md = `
# Notulen BaliTower Sentra: ${summary.title}
**Tanggal:** ${new Date(summary?.generatedAt || Date.now()).toLocaleDateString('id-ID')} | **Ruang:** ${summaryRoomName || roomName}
**Peserta:** ${summary.attendanceSummary?.join(', ') || 'Belum tercatat'}
**Layanan ringkasan:** ${summary.provider || 'Tidak diketahui'}

---
### Ringkasan
${summary.executiveSummary}

---
### Pokok pembahasan
${summary.keyDiscussionPoints?.map(p => `- ${p}`).join('\n')}

---
### Keputusan
${summary.decisions?.map(d => `- ${d}`).join('\n')}

---
### Tindak lanjut
| No | Tugas | PIC / Penanggung jawab | Prioritas | Tenggat / Syarat |
| --- | --- | --- | --- | --- |
${summary.actionItems?.map((a, idx) => `| ${idx + 1} | ${a.task} | ${a.assignee || 'Belum ditentukan'} | ${a.priority} | ${a.deadline || '-'} |`).join('\n')}

---
*Dibuat oleh BaliTower Sentra Meeting*
    `.trim();

    navigator.clipboard.writeText(md).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    }).catch(() => setCallError('Tidak dapat menyalin ringkasan. Periksa izin clipboard browser.'));
  };

  useEffect(() => {
    if (view !== 'lobby') otherLobbyDraft.current = null;
  }, [view]);
  const switchLobbyIntent = (intent: 'create' | 'join') => {
    if (isGuest || isJoining || intent === meetingIntent) return;
    const draft = otherLobbyDraft.current;
    otherLobbyDraft.current = { name: roomName, code: roomCode };
    navigateTo({ view: 'lobby', intent }, true);
    setRoomName(draft?.name ?? '');
    if (draft || intent === 'join') setRoomCode(draft?.code ?? '');
    setJoinError(null);
  };

  const openLobby = (intent: 'create' | 'join', preferences = userPreferences.preferences, presetRoomCode?: string) => {
    const targetIntent = isGuest ? 'join' : intent;
    otherLobbyDraft.current = null;
    joinGeneration.current++; joinPending.current = false; setIsJoining(false);
    if (view !== 'lobby') {
      preJoinMedia.resetLobby();
      preJoinMedia.applyChoices(mediaChoices(preferences, qwenDiarizationForModel(preferences.transcriptionModel, backendHealth)));
    }
    setMeetingIntent(targetIntent);
    if (targetIntent === 'create') {
      setRoomName('');
      setRoomCode(presetRoomCode || generateRoomCode());
    } else if (presetRoomCode !== undefined) {
      setRoomCode(presetRoomCode);
    } else if (!isGuest) {
      setRoomCode('');
    }
    setJoinError(null);
    navigateTo({ view: 'lobby', intent: targetIntent });
  };

  const shareCode = normalizeRoomCode(roomCode);
  const inviteLink = token && shareCode && !isGuest
    ? `${window.location.origin}${window.location.pathname}${routeToHash({ view: 'lobby', intent: 'join', roomCode: shareCode })}`
    : undefined;

  if (view === 'observer' && observerSession) {
    return (
      <div className={userPreferences.preferences.reduceMotion ? 'reduce-motion' : undefined}>
        <a className="skip-link" href="#main-content">Lewati navigasi ke konten</a>
        <Suspense fallback={<BalitowerLoading variant="meeting" reduceMotion={userPreferences.preferences.reduceMotion} />}>
          <ObserverRoomView
            session={observerSession}
            onExit={() => {
              setObserverSession(null);
              navigateTo({ view: 'admin', adminSection: 'live-monitor' });
            }}
          />
        </Suspense>
      </div>
    );
  }

  return (
    <div className={`app-root ${view === 'in-call' ? 'in-call-layout' : ''} ${userPreferences.preferences.reduceMotion ? 'reduce-motion' : ''}`}>
      <a className="skip-link" href="#main-content">Lewati navigasi ke konten</a>
      {view !== 'in-call' && (
        <WorkspaceSidebar
          isGuest={isGuest} authUser={authUser}
          view={view}
          employeeName={employeeName}
          hasSummary={summaryHistory.length > 0 || inProgressList.length > 0 || Boolean(summary) || isSummarizing || Boolean(summaryError)}
          onHome={() => {
            saveActiveView('home');
            navigateTo({ view: 'home' });
          }}
          onLobby={() => { if (view !== 'lobby') openLobby(isGuest ? 'join' : 'create'); }}
          onSchedule={openSchedule}
          onSettings={() => {
            saveActiveView('settings');
            navigateTo({ view: 'settings', section: 'overview' });
          }}
          onDocumentation={() => {
            saveActiveView('documentation');
            navigateTo({ view: 'documentation' });
          }}
          adminSection={adminSection}
          onAdmin={section => navigateTo({ view: 'admin', adminSection: section })}
          onSummary={() => {
            saveActiveView('summary');
            navigateTo({ view: 'summary', meetingId: null });
            if (!summary && !isSummarizing) {
              setSummaryMeetingId(null);
            }
          }}
        />
      )}
      <div className="workspace-body">
      <header className={`app-header ${view === 'in-call' ? 'app-header-call' : ''}`}>
        {view === 'in-call' ? (
          <div className="call-brand">
            <BrandLogo inverse />
            {token && meetingId ? <MeetingInfo key={meetingId} roomName={roomName} roomCode={shareCode}
              hostName={meetingHost?.meetingId === meetingId ? meetingHost.name : undefined}
              role={meetingRole} inviteLink={inviteLink}
              onOpenHostTools={!isGuest && meetingRole !== 'participant' ? () => setParticipantPanelRequest(value => value + 1) : undefined} />
              : <span>Bali Tower Sentra</span>}
          </div>
        ) : view === 'admin' ? (
          <div className="page-identity">
            <span>Admin / {ADMIN_SECTIONS[adminSection]}</span>
            <strong>Administrasi BaliCall</strong>
          </div>
        ) : (
          <div className="page-identity">
            <span>Workspace / {view === 'home' ? 'Beranda' : view === 'lobby' ? 'Ruang rapat' : view === 'schedule' ? 'Jadwalkan rapat' : view === 'settings' ?'Pengaturan' : view === 'documentation' ? 'Dokumentasi' : view === 'recordings' ? 'Rekaman' : 'Notulen'}</span>
            <strong>Internal Meeting & AI Minutes</strong>
          </div>
        )}

        <div className="header-meta">
          {authUser&&!isGuest&&<NotificationCenter onJoin={room=>{if(view==='in-call'){setCallError('Keluar dari rapat aktif sebelum membuka undangan lain.');return;}handleJoinScheduledRoom(room);}} onSummary={()=>{if(view==='in-call'){setCallError('Buka notulen setelah keluar dari rapat aktif.');return;}void fetchDbSummaries();navigateTo({ view: 'summary', meetingId: null });}}
            onRecording={id => {
              if (view === 'in-call') { setCallError('Buka rekaman setelah keluar dari rapat aktif.'); return; }
              navigateTo({ view: 'recordings', recordingId: id });
            }} />}
          {authUser&&!isGuest&&view==='in-call'&&meetingId&&token&&<EmployeeInvites meetingId={meetingId} token={token}/>}
          {view === 'in-call' && authUser && !isGuest && <button className="button-secondary" type="button" onClick={() => {
            void apiRequest<{inviteCode:string; roomCode?: string}>(meetingPath(meetingId!, 'guest-invite'), {method:'POST',headers:{Authorization:'Bearer '+token}})
              .then(data => { setGuestCodeCopied(false); setGuestInviteCode(data.roomCode || data.inviteCode); }).catch(error => setCallError(featureError('Membuat undangan tamu',error)));
          }}>Undang tamu</button>}
          {isGuest && <span className="service-status">Akses tamu</span>}
          {view === 'in-call' ? <div className="call-clock"><Clock size={15} />{callDuration}</div> : (
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <div className={`service-status ${meetingReady ? (transcriptionUnavailable ? 'is-limited' : 'is-online') : healthChecked ? 'is-offline' : 'is-checking'}`} role="status">
                <span className="status-dot" />
                {meetingReady ? (transcriptionUnavailable ? 'Transkripsi terbatas' : 'Layanan siap') : !healthChecked ? 'Memeriksa layanan' : backendHealth ? 'Rapat tidak tersedia' : 'Layanan tidak tersambung'}
              </div>
              {backendHealth?.database && (
                <div className={`service-status ${backendHealth.database.connected ? 'is-online' : 'is-offline'}`} title={backendHealth.database.connected ? 'Database PostgreSQL Terhubung' : 'Database tidak terhubung'} style={{ fontSize: '11px', padding: '4px 8px' }}>
                  <span className="status-dot" />
                  {backendHealth.database.connected ? 'DB: Aktif' : 'DB: Terputus'}
                </div>
              )}
            </div>
          )}
          {view !== 'in-call' && <button type="button" className="header-account-logout" disabled={logoutPending || !onLogout} onClick={() => void logoutWithDraftCheck()} title={!onLogout ? 'Mode tanpa login: tidak ada sesi akun untuk dikeluarkan' : 'Keluar dari akun BaliCall'} aria-label="Keluar akun" aria-busy={logoutPending}>
            {logoutPending ? <Loader2 className="ui-spinner" size={17} aria-hidden="true" /> : <LogOut size={17} aria-hidden="true" />}<span>{logoutPending ? 'Keluar…' : 'Keluar akun'}</span>
          </button>}
          <span className="user-avatar" title={employeeName || 'Bali Tower Sentra'}>{authUser&&!isGuest?<UserAvatar user={authUser}/>:initials(employeeName)}</span>
        </div>
      </header>
      {view === 'in-call' && guestInviteCode && (
        <div className="guest-invite-strip" role="status">
          <label>
            Kode undangan tamu{' '}
            <input
              ref={guestCodeInputRef}
              readOnly
              value={guestInviteCode}
              onFocus={event => event.currentTarget.select()}
            />
          </label>
          <button
            className="button-secondary"
            type="button"
            onClick={() => {
              void navigator.clipboard
                .writeText(guestInviteCode)
                .then(() => {
                  setGuestCodeCopied(true);
                  if (guestCodeCopyTimerRef.current) clearTimeout(guestCodeCopyTimerRef.current);
                  guestCodeCopyTimerRef.current = setTimeout(() => setGuestCodeCopied(false), 2500);
                })
                .catch(() => {
                  guestCodeInputRef.current?.focus();
                  guestCodeInputRef.current?.select();
                  setCallError('Salin kode undangan dari kolom di atas.');
                });
            }}
          >
            {guestCodeCopied ? <><Check size={15} aria-hidden="true" /> Tersalin</> : <><Copy size={15} aria-hidden="true" /> Salin kode</>}
          </button>
          <button
            className="text-button"
            type="button"
            onClick={() => {
              setGuestCodeCopied(false);
              setGuestInviteCode('');
            }}
          >
            Tutup
          </button>
        </div>
      )}

      <ScheduleReminders schedules={schedules} enabled={userPreferences.preferences.scheduleReminders}
        available={scheduleFeed.available} failed={scheduleFeed.error} suppressed={view === 'in-call'}
        onOpenSchedule={openSchedule}
        onRetry={() => void scheduleFeed.refresh()} />

      {(callError || syncError || transcriptSaveError || pendingSaves > 0) && <div className="app-alert" role="status" aria-live="polite" aria-busy={pendingSaves > 0}>
        {pendingSaves > 0 && <Loader2 className="ui-spinner" size={15} aria-hidden="true" />}
        {callError && <>
          <span>{callError.message}</span>
          <button type="button" className="text-button dismiss-call-notice" onClick={() => setCallError(null)}>
            Tutup pesan
          </button>
        </>}
        {syncError && <span>Sinkronisasi rapat: {syncError}</span>}
        {transcriptSaveError && <span>Penyimpanan transkrip: {transcriptSaveError}</span>}
        {pendingSaves > 0 && <span>{pendingSaves} ucapan menunggu tersimpan.</span>}
        {transcriptSaveError && <button className="text-button" onClick={() => saveQueue.retry()}>Coba simpan lagi</button>}
      </div>}
      <main ref={contentRef} id="main-content" className="app-main" tabIndex={-1} aria-label={{home:'Beranda',lobby:meetingIntent === 'create'?'Buat rapat':'Gabung rapat','in-call':'Ruang rapat',summary:'Notulen rapat',schedule:'Jadwal rapat',settings:'Pengaturan',documentation:'Dokumentasi',recordings:'Rekaman terunggah',admin:'Admin',observer:'Mode Pemantau Pribadi'}[view]}>
        {view === 'admin' && (
          <Suspense fallback={<BalitowerLoading variant="workspace" reduceMotion={userPreferences.preferences.reduceMotion} />}>
            <AdminDashboard
              section={adminSection}
              onEnterObserverMode={session => {
                setObserverSession(session);
                navigateTo({ view: 'observer', meetingId: session.meetingId });
              }}
            />
          </Suspense>
        )}
        {(view === 'home' || view === 'lobby') && healthChecked && (!meetingReady || backendHealth?.database?.connected === false) && (
          <div className="availability-warning" role="status">
            <div>
              {!meetingReady && <p>{creationBlocked ? 'Rapat belum bisa dibuat. ' : ''}
                {backendHealth ? 'Layanan rapat tidak tersedia.' : 'Layanan tidak tersambung. Periksa koneksi internet Anda.'}</p>}
              {backendHealth?.database?.connected === false && <p>Database terputus. Perubahan dan notulen mungkin belum tersimpan.</p>}
            </div>
            <button type="button" disabled={healthStatus.checking} onClick={() => void healthStatus.refresh()}>
              {healthStatus.checking ? 'Memeriksa…' : 'Periksa ulang'}
            </button>
          </div>
        )}
        {view === 'home' && <HomeDashboard
          codeCooldown={roomCodeCooldown.message}
          backendHealth={backendHealth}
          transcriptionUnavailable={transcriptionUnavailable}
          recentMeetings={recentMeetings.map(record => ({
            meetingId: record.meetingId,
            title: record.summary.title,
            roomName: record.roomName,
            endedAt: record.savedAt,
            transcriptCount: record.summary.transcriptCount ?? record.transcripts.length,
          }))}
          onOpenRecent={id => {
            const record = recentMeetings.find(item => item.meetingId === id);
            if (record) openSavedSummary(record);
          }}
          onViewAll={() => {
            setSummaryMeetingId(null);
            setSummary(null);
            setSummaryError(null);
            saveActiveView('summary');
            navigateTo({ view: 'summary', meetingId: null });
          }}
          employeeName={employeeName}
          onCreate={() => {
            if (meetingReady) openLobby('create');
            else {
              setCreationBlocked(true);
              document.querySelector('.availability-warning')?.scrollIntoView({ block: 'nearest' });
            }
          }}
          onJoin={(code?: string) => {
            if (code) {
              handleJoinScheduledRoom(code);
            } else {
              setRoomCode('');
              openLobby('join', undefined, '');
            }
          }}
          onSchedule={openSchedule}
          upcomingSchedules={schedules}
        />}
        {view === 'schedule' && (
          <ScheduleView
            profileDepartment={authUser?.department}
            identityLocked={Boolean(authUser)}
            schedules={schedules}
            employeeId={authUser?.employeeId ?? employeeId}
            employeeName={authUser?.name ?? employeeName}
            department={department}
            onBack={() => {
              if (typeof window !== 'undefined' && window.history.state?.view && window.history.state.view !== 'schedule') {
                window.history.back();
              } else {
                navigateTo({ view: 'home' });
              }
            }}
            onCreateSchedule={handleCreateSchedule}
            onReschedule={handleReschedule}
            onCancelSchedule={handleCancelSchedule}
            onJoinRoom={handleJoinScheduledRoom}
          />
        )}
        {view === 'settings' && (
          <SettingsPage
            section={settingsSection}
            onDirtyChange={updateSettingsDirty}
            onSectionChange={nextSection => {
              if (nextSection === 'overview' && typeof window !== 'undefined' && window.history.state?.view === 'settings' && window.history.state?.section && window.history.state.section !== 'overview') {
                window.history.back();
              } else {
                navigateTo({ view: 'settings', section: nextSection });
              }
            }}
            aiStatus={healthStatus}
            transcription={backendHealth ? { configured: Boolean(backendHealth.sttConfigured), models: backendHealth.sttModels || [], defaultModel: backendHealth.sttModel || '' } : null}
            authUser={isGuest ? null : authUser}
            onProfileUpdated={user => { setEmployeeName(user.name); onProfileUpdated?.(user); }}
            preferences={userPreferences.preferences}
            notice={userPreferences.notice}
            employeeId={employeeId}
            employeeName={employeeName}
            department={department}
            onSave={userPreferences.save}
            onCheckDevices={next => openLobby('create', next)}
            onOpenRecordings={isGuest ? undefined : () => { saveActiveView('recordings'); navigateTo({ view: 'recordings' }); }}
            onLogout={onLogout ? logoutWithDraftCheck : undefined}
            logoutPending={logoutPending}
          />
        )}
        {view === 'documentation' && <DocumentationPage />}

        {view === 'lobby' && waitingRoomState && (
          <div className="call-recovery-wrapper">
            <div className="call-recovery-card waiting-room-card" role="status" aria-live="polite">
              <div className="call-recovery-icon-badge" aria-hidden="true">
                {waitingRoomState.status === 'waiting'
                  ? <Loader2 size={32} className="ui-spinner" />
                  : <Clock size={32} />}
              </div>
              <h2>
                {waitingRoomState.status === 'waiting'
                  ? 'Ruang Tunggu'
                  : waitingRoomState.status === 'denied'
                    ? 'Permintaan Ditolak'
                    : 'Rapat Telah Berakhir'}
              </h2>
              <p>
                {waitingRoomState.status === 'waiting'
                  ? 'Menunggu penyelenggara menyetujui Anda masuk ke rapat.'
                  : waitingRoomState.status === 'denied'
                    ? 'Host tidak mengizinkan Anda masuk ke ruang rapat ini.'
                    : 'Ruang rapat ini sudah berakhir sebelum permintaan Anda disetujui.'}
              </p>
              <small className="waiting-room-meta">
                Ruang: <strong>{waitingRoomState.roomName}</strong>
                {waitingRoomState.roomCode ? ` (${waitingRoomState.roomCode})` : ''}
              </small>
              <div className="call-recovery-actions">
                <button
                  type="button"
                  className="button-secondary"
                  onClick={() => setWaitingRoomState(null)}
                >
                  Kembali
                </button>
              </div>
            </div>
          </div>
        )}

        {view === 'lobby' && !waitingRoomState && (
          <LobbyView
            isGuest={isGuest}
            intent={meetingIntent}
            onIntentChange={switchLobbyIntent}
            waitingRoom={createWaitingRoom}
            setWaitingRoom={setCreateWaitingRoom}
            employeeId={employeeId}
            setEmployeeId={setEmployeeId}
            employeeName={employeeName}
            setEmployeeName={setEmployeeName}
            department={department}
            profileDepartment={authUser?.department}
            setDepartment={setDepartment}
            roomName={roomName}
            setRoomName={setRoomName}
            roomCode={roomCode}
            setRoomCode={setRoomCode}
            onRegenerateCode={() => setRoomCode(generateRoomCode())}
            isJoining={isJoining}
            codeCooldown={meetingIntent === 'join' ? roomCodeCooldown.message : ''}
            joinError={joinError}
            scheduleExpired={scheduleFeed.expiredCodes.has(roomCode.trim().toUpperCase())}
            onJoin={handleJoin}
            mediaPreview={<PreJoinPreview
              media={preJoinMedia}
              employeeName={employeeName}
              blocked={isJoining}
              mirror={userPreferences.preferences.mirrorLocalVideo}
              onToggleSharedMic={enabled => userPreferences.save({ ...userPreferences.preferences, sharedRoomMic: enabled })}
              onToggleLiveDiarization={enabled => userPreferences.save({ ...userPreferences.preferences, liveDiarization: enabled })}
              onToggleBatchDiarization={enabled => userPreferences.save({ ...userPreferences.preferences, batchDiarization: enabled })}
              transcriptionProvider={userPreferences.preferences.transcriptionProvider}
              onChangeTranscriptionProvider={provider => userPreferences.save({ ...userPreferences.preferences, transcriptionProvider: provider })}
              transcriptionModel={resolveTranscriptionPreferences(userPreferences.preferences, Boolean(backendHealth?.sttConfigured), backendHealth?.sttModels || [], backendHealth?.sttModel || '', 'browser').model}
              onChangeTranscriptionModel={model => userPreferences.save({ ...userPreferences.preferences, ...modelPreferencePatch(model) })}
              sttConfigured={backendHealth?.sttConfigured ?? false}
              qwenDiarizationReady={qwenDiarizationForModel(userPreferences.preferences.transcriptionModel, backendHealth)}
              sttModels={backendHealth?.sttModels ?? []}
              isCreateMeeting={meetingIntent === 'create'}
              qwenBatchConfigured={Boolean(backendHealth?.qwenBatchConfigured)}
              postMeetingBatch={createPostMeetingBatch}
              onTogglePostMeetingBatch={setCreatePostMeetingBatch}
            />}
            // DISABLED IDENTITY LOCK (saved for future re-enabling):
            // identityLocked={Boolean(authUser)}
            identityLocked={false}
            personas={authUser ? [] : personas}
          />
        )}

        {view === 'summary' && !archiveLoad && postMeetingBatchState && <p role="status" className="settings-notice">
          {postMeetingBatchState.status === 'done' ? 'Batch audio Qwen + Nemotron selesai. Transkrip dan notulen batch tersimpan.'
            : postMeetingBatchState.status === 'waiting' ? 'Batch audio menunggu seluruh peserta keluar dan rekaman Egress selesai.'
            : postMeetingBatchState.status === 'failed' || postMeetingBatchState.status === 'timeout' ? `Batch audio belum berhasil: ${postMeetingBatchState.error || 'Coba kembali setelah layanan siap.'} Transkrip live tetap tersedia.`
            : postMeetingBatchState.status === 'reconnecting' ? 'Koneksi status batch terputus. Mencoba kembali; proses server tetap berjalan.'
            : postMeetingBatchState.status === 'summarizing' ? 'Qwen selesai mentranskripsi. AI sedang menyusun notulen batch audio.'
            : 'Qwen + Nemotron sedang memproses rekaman audio seluruh peserta.'}
        </p>}

        {view === 'in-call' && token && (
          <Suspense fallback={<BalitowerLoading variant="meeting" reduceMotion={userPreferences.preferences.reduceMotion} />}><InCallView qwenBatchConfigured={backendHealth?.qwenBatchConfigured} callDuration={callDuration}
            meetingId={meetingId!} onTranscriptEntries={receiveTranscripts} onTranscriptSyncError={setSyncError} registerTranscriptPublisher={transcriptDelivery.register}
            meetingRole={meetingRole}
            participantPanelRequest={participantPanelRequest}
            meetingHostId={meetingHostId}
            meetingCoHostIds={meetingCoHostIds}
            onManageParticipant={manageParticipant}
            screenSharePolicy={screenSharePolicy}
            chatDisabled={chatDisabled}
            onUpdatePermissions={updateMeetingPermissions}
            breakoutState={breakoutState}
            activeBreakoutRoomId={activeBreakoutRoomId}
            breakoutToken={breakoutToken}
            breakoutNotice={breakoutNotice}
            onDismissBreakoutNotice={() => setBreakoutNotice(null)}
            meetingParticipantNames={meetingParticipantNames}
            onCreateBreakoutRooms={createBreakoutRooms}
            onJoinBreakoutRoom={joinBreakoutRoom}
            onLeaveBreakoutRoom={leaveBreakoutRoom}
            onCloseBreakoutRooms={closeBreakoutRooms}
            pollState={pollState}
            pollHistory={pollHistory}
            onCreatePoll={createPoll}
            onVotePoll={votePoll}
            onClosePoll={closePoll}
            onKicked={handleKickedFromMeeting}
            onRoomEnded={handleMeetingEndedByHost}
            joinMedia={joinMedia}
            recordingPending={recordingPending}
            recordingError={recordingError}
            isRecording={isRecording}
            onToggleRecording={handleToggleRecording}
            callPreferences={callPreferences}
            onSttModelChanged={(model: string) => setCallPreferences(prev => ({ ...prev, ...modelPreferencePatch(model) }))}
            qwenDiarizationReady={qwenDiarizationForModel(callPreferences.transcriptionModel, backendHealth)}
            onToggleSharedMic={handleToggleSharedMic}
            onToggleLiveDiarization={handleToggleLiveDiarization}
            onToggleBatchDiarization={handleToggleBatchDiarization}
            token={token}
            sttProvider={sttProvider}
            setSttProvider={setSttProvider}
            sttConfigured={backendHealth?.sttConfigured || false}
            sttModels={backendHealth?.sttModels || []}
            defaultSttModel={backendHealth?.sttModel || ''}
            pendingSaves={pendingSaves}
            saveBlocked={Boolean(transcriptSaveError)}
            onAddAudio={handleAddAudio} onCreateLiveSession={handleCreateLiveSession}
            onPresence={handlePresence}
            serverUrl={serverUrl}
            roomName={roomName}
            roomCode={roomCode}
            employeeId={employeeId}
            employeeName={employeeName}
            isSuperAdmin={Boolean(authUser?.isSuperAdmin)}
            transcripts={transcripts}
            activeTab={activeTab}
            setActiveTab={setActiveTab}
            onAddSpeechLine={handleAddSpeechLine}
            onRenameSpeaker={handleRenameSpeaker}
            onEndMeeting={handleEndMeeting}
            isSummarizing={isSummarizing}
            microphoneRestricted={microphoneRestricted}
            mutedParticipantIds={mutedParticipantIds}
            speakRequestPending={speakRequestPending}
            speakRequestAt={speakRequestAt}
            pendingSpeakRequests={pendingSpeakRequests}
            onRequestToSpeak={requestToSpeak}
          /></Suspense>
        )}

        {view === 'in-call' && !token && (
          <div className="call-recovery-wrapper">
            <div className="call-recovery-card" role="region" aria-label="Sesi rapat">
              <div className="call-recovery-icon-badge" aria-hidden="true">
                <CalendarX size={34} strokeWidth={2.2} />
              </div>
            <h2>Sesi Rapat Telah Berakhir atau Kedaluwarsa</h2>
            <p>Ruang rapat ini sudah selesai atau token sesi telah kedaluwarsa. Silakan kembali untuk membuat rapat baru atau memasukkan kode ruang rapat yang aktif.</p>
            <div className="call-recovery-actions">
              <button type="button" className="button-primary" onClick={() => navigateTo({ view: isGuest ? 'lobby' : 'home', intent: isGuest ? 'join' : undefined })}>
                <Home size={15} /><span>{isGuest ? 'Kembali ke Lobi' : 'Kembali ke Beranda'}</span>
              </button>
              {!isGuest && (
                <button type="button" className="button-secondary" onClick={() => openLobby('join')}>
                  <ArrowRight size={15} /><span>Gabung Rapat Lain</span>
                </button>
              )}
            </div>
          </div>
        </div>
        )}
        
        {view === 'recordings' && !isGuest && (
          <RecordingUploadView
            preferredDiarizer={userPreferences.preferences.defaultRecordingDiarizer}
            recordingId={recordingId}
            onRecordingChange={recId => navigateTo({ view: 'recordings', recordingId: recId })}
            onBack={() => {
              if (typeof window !== 'undefined' && window.history.state?.view && window.history.state.view !== 'recordings') {
                window.history.back();
              } else {
                saveActiveView('summary');
                navigateTo({ view: 'summary', meetingId: null });
              }
            }}
          />
        )}

        {view === 'summary' && !summaryMeetingId && !isSummarizing && (
          <SummaryHistoryView
            summaryHistory={authUser ? mergeSummaryRecords(recentMeetings, verifiedHistory) : summaryHistory}
            inProgressList={inProgressList}
            employeeId={employeeId}
            employeeName={employeeName}
            department={department}
            canViewAllCompanySummaries={Boolean(authUser?.isSuperAdmin || authUser?.isOperationsAdmin)}
            onSelectSummary={openSavedSummary}
            onSelectInProgress={openInProgressSummary}
            onBackToHome={() => {
              if (typeof window !== 'undefined' && window.history.state?.view && window.history.state.view !== 'summary') {
                window.history.back();
              } else {
                saveActiveView('home');
                navigateTo({ view: 'home' });
              }
            }}
            onRefreshData={fetchDbSummaries}
            isLoadingDb={isLoadingDb}
            notice={historyNotice}
            onUploadAudio={handleUploadAudioBatch}
            onOpenRecordings={isGuest ? undefined : () => { saveActiveView('recordings'); navigateTo({ view: 'recordings' }); }}
          />
        )}

        {view === 'summary' && archiveLoad && (
          <div className="summary-page archive-status-page">
            <section className="summary-card" aria-labelledby="archive-status">
              {archiveLoad.error ? (
                <>
                  <div role="alert">
                    <AlertCircle size={32} aria-hidden="true" />
                    <h1 id="archive-status">{archiveLoad.denied ? 'Akses notulen dibatasi' : 'Notulen belum dapat dibuka'}</h1>
                    <p>{archiveLoad.error}</p>
                  </div>
                  <button type="button" className="button-primary" onClick={() => navigateTo({ view: 'summary', meetingId: null })}>
                    Kembali ke daftar notulen
                  </button>
                </>
              ) : <p id="archive-status" role="status">Memuat notulen…</p>}
            </section>
          </div>
        )}

        {view === 'summary' && !archiveLoad && (summaryMeetingId || isSummarizing) && (
          <SummaryView
            key={summaryMeetingId || 'active-summary'}
            summary={summary}
            roomName={summaryRoomName || roomName}
            meetingId={summaryMeetingId || meetingId || ''}
            token={summaryToken || token || ''}
            transcripts={transcripts}
            copied={copied}
            onCopy={copyMarkdownSummary}
            isSummarizing={isSummarizing}
            hasRecording={summaryHasRecording}
            batchDiarizing={batchDiarizing}
            onBatchDiarize={handleBatchDiarize}
            pendingSaves={pendingSaves}
            summaryError={summaryError}
            onRetry={handleRetrySummarize}
            onBackToHistory={() => {
              if (typeof window !== 'undefined' && window.history.state?.view === 'summary' && window.history.state?.meetingId) {
                window.history.back();
              } else {
                setSummaryMeetingId(null);
                setSummary(null);
                setIsSummarizing(false);
                setSummaryError(null);
                const session = readSummarySession();
                if (session) saveSummarySession({ ...session, meetingId: '', open: true });
                navigateTo({ view: 'summary', meetingId: null });
              }
            }}
            onNewCall={() => {
              summaryGeneration.current++;
              setIsSummarizing(false);
              setToken(null);
              setMeetingId(null);
              setCallError(null);
              setTranscripts([]);
              setSummary(null);
              setSummaryError(null);
              setSummaryMeetingId(null);
              setSummaryToken(null);
              setSummaryRoomName('');
              saveActiveView('home');
              navigateTo({ view: 'home' });
            }}
          />
        )}
      </main>
      </div>
      {meetingEndedModal && (
        <div className="kicked-modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="meeting-ended-modal-title" aria-describedby="meeting-ended-modal-desc">
          <div className="kicked-modal">
            <div className="ended-modal-icon" aria-hidden="true">
              <Info size={32} />
            </div>
            <h2 id="meeting-ended-modal-title">Rapat telah diakhiri oleh host</h2>
            <p id="meeting-ended-modal-desc" className="kicked-modal-desc">
              {meetingEndedModal.isGuest
                ? `Sesi rapat "${meetingEndedModal.roomName}" telah berakhir. Anda diarahkan ke halaman gabung rapat untuk mengatur mikrofon/kamera atau memasukkan kode ruang lain.`
                : `Sesi rapat "${meetingEndedModal.roomName}" telah diakhiri oleh host. Ringkasan notulen rapat sedang disiapkan di halaman ini.`}
            </p>
            <button
              type="button"
              className="kicked-modal-continue"
              autoFocus
              onClick={() => setMeetingEndedModal(null)}
            >
              {meetingEndedModal.isGuest ? 'Kembali ke Halaman Gabung' : 'Lihat Ringkasan Notulen'}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

function SummaryView({
  summary,
  roomName,
  meetingId,
  token,
  transcripts,
  copied,
  onCopy,
  onNewCall,
  isSummarizing = false,
  batchDiarizing = false,
  pendingSaves = 0,
  summaryError = null,
  onRetry,
  onBackToHistory,
  onBatchDiarize,
  hasRecording = false,
}: {
  summary: MeetingSummary | null;
  roomName: string;
  meetingId: string;
  token: string;
  transcripts: TranscriptEntry[];
  copied: boolean;
  onCopy: () => void;
  onNewCall: () => void;
  isSummarizing?: boolean;
  batchDiarizing?: boolean;
  pendingSaves?: number;
  summaryError?: string | null;
  onRetry?: () => void;
  onBackToHistory?: () => void;
  onBatchDiarize?: () => void;
  hasRecording?: boolean;
}) {
  const [tab, setTab] = useState<'summary' | 'decisions' | 'actions' | 'transcript' | 'files' | 'polls'>('summary');
  const tabsId = useId();
  const [query, setQuery] = useState('');
  const [exporting, setExporting] = useState<'pdf' | 'json' | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);
  const [hasRec, setHasRec] = useState<boolean>(Boolean(hasRecording));
  const [downloadingRecording, setDownloadingRecording] = useState(false);
  const [recordingDownloadError, setRecordingDownloadError] = useState<string | null>(null);
  const [meetingFiles, setMeetingFiles] = useState<MeetingFile[]>([]);
  const [pollsState, setPollsState] = useState<'loading' | 'ready' | 'unavailable'>('loading');
  const [meetingPolls, setMeetingPolls] = useState<Array<{
    id: string;
    active: boolean;
    title: string;
    options: string[];
    counts: number[];
    totalVotes: number;
    winners?: string[];
    durationMinutes: number;
    createdAt: string;
    endsAt: string;
    closedAt?: string | null;
  }>>([]);
  const [downloadingFileId, setDownloadingFileId] = useState<string | null>(null);
  const [fileDownloadError, setFileDownloadError] = useState<string | null>(null);

  useEffect(() => {
    setMeetingFiles([]);
    setMeetingPolls([]);
    setPollsState(meetingId ? 'loading' : 'unavailable');
    if (!meetingId) {
      return;
    }
    let active = true;
    fetchMeetingFiles(meetingId, token)
      .then(files => {
        if (active) setMeetingFiles(files);
      })
      .catch(() => {});
    apiRequest<{ polls?: typeof meetingPolls }>(meetingPath(meetingId, 'polls'), {
      headers: token ? { Authorization: `Bearer ${token}` } : undefined,
    })
      .then(res => {
        if (!active) return;
        if (Array.isArray(res?.polls)) {
          setMeetingPolls(res.polls);
          setPollsState('ready');
        } else setPollsState('unavailable');
      })
      .catch(() => { if (active) setPollsState('unavailable'); });
    return () => {
      active = false;
    };
  }, [meetingId, token]);

  useEffect(() => {
    if (hasRecording) {
      setHasRec(true);
      return;
    }
    if (meetingId) {
      const cleanId = meetingId.replace(/^meeting-/, '');
      fetch(`${API_BASE}/meetings/${cleanId}/recording`, { credentials: 'include' })
        .then(r => r.ok ? r.json() : null)
        .then(data => {
          if (data?.hasRecording) setHasRec(true);
        })
        .catch(() => {});
    }
  }, [meetingId, hasRecording]);

  const downloadRecording = async () => {
    setDownloadingRecording(true);
    setRecordingDownloadError(null);
    const cleanId = meetingId.replace(/^meeting-/, '');
    const url = `${API_BASE}/meetings/${encodeURIComponent(cleanId)}/recording/download`;
    try {
      const res = await fetch(url, {
        method: 'GET',
        credentials: 'include',
        headers: {
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
      });
      if (!res.ok) {
        let msg = 'Gagal mengunduh rekaman rapat.';
        try {
          const errData = await res.json();
          if (errData?.error) msg = errData.error;
        } catch { /* ignore non-JSON */ }
        throw new Error(msg);
      }
      const blob = await res.blob();
      const blobUrl = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = blobUrl;
      a.download = recordingDownloadName(res, cleanId);
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(blobUrl);
    } catch (err: any) {
      setRecordingDownloadError(err?.message || 'Gagal mengunduh rekaman rapat.');
    } finally {
      setDownloadingRecording(false);
    }
  };

  const downloadExport = async (format: 'pdf' | 'json') => {
    setExporting(format);
    setExportError(null);

    try {
      if (!token && format === 'json') {
        const blob = new Blob([JSON.stringify({ meetingId, roomName, summary, transcripts, source: 'browser-history' }, null, 2)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const anchor = document.createElement('a'); anchor.href = url; anchor.download = `balicall-meeting-${meetingId}.json`;
        document.body.appendChild(anchor); anchor.click(); anchor.remove(); URL.revokeObjectURL(url);
        return;
      }
      if (!token) throw new Error('Sesi akses unduhan server sudah berakhir. Salin notulen atau unduh JSON dari riwayat browser.');
      const response = await fetch(
        `${API_BASE}${meetingPath(meetingId, `export/${format}`)}`,
        {
          method: 'GET',
          credentials: 'include',
          headers: {
            Authorization: `Bearer ${token}`,
          },
        },
      );

      if (!response.ok) {
        let message = `Gagal mengunduh ${format.toUpperCase()}.`;

        try {
          const errorData = await response.json();
          if (errorData?.error) message = errorData.error;
        } catch {
          // Keep the default message when the server response is not JSON.
        }

        throw new Error(message);
      }

      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');

      anchor.href = url;
      anchor.download = `balicall-meeting-${meetingId}.${format}`;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();

      URL.revokeObjectURL(url);
    } catch (error) {
      setExportError(
        error instanceof Error
          ? error.message
          : `Gagal mengunduh ${format.toUpperCase()}.`,
      );
    } finally {
      setExporting(null);
    }
  };
  const filteredTranscripts = transcripts.filter(entry => {
    const q = query.trim().toLocaleLowerCase('id-ID');
    if (!q) return true;
    if (`${entry.speakerName} ${entry.text}`.toLocaleLowerCase('id-ID').includes(q)) return true;
    if (entry.segments?.some(s => `${s.speaker} ${s.text}`.toLocaleLowerCase('id-ID').includes(q))) return true;
    return false;
  });

  if (isSummarizing && !summary) {
    return (
      <div className="summary-page">
        <div style={{ display: 'flex', gap: '12px', marginBottom: '16px', alignItems: 'center' }}>
          {onBackToHistory && (
            <button className="back-link" onClick={onBackToHistory} style={{ margin: 0 }}>
              <ChevronLeft size={16} /> Riwayat notulen
            </button>
          )}
          <button className="back-link" onClick={onNewCall} style={{ margin: 0 }}>
            <Home size={15} /> Kembali ke beranda
          </button>
        </div>
        <section className="summary-card">
          <header className="summary-heading" style={{ borderBottom: '1px solid #e3ebf6', paddingBottom: '20px' }}>
            <div>
              <AIProcessingIndicator />
              <h1 style={{ marginTop: '12px' }}>
                {batchDiarizing
                  ? 'Sedang menjalankan batch diarization & transkripsi…'
                  : pendingSaves > 0
                  ? 'Menyelesaikan transkripsi sisa ucapan…'
                  : 'AI sedang menyusun notulen'}
              </h1>
              <p className="summary-meta">
                Panggilan telah diakhiri · Ruang <strong>#{roomName}</strong> · <strong>{transcripts.length} ucapan</strong> direkam
                {pendingSaves > 0 && <span> · <strong>{pendingSaves} potongan suara</strong> sedang diproses…</span>}
              </p>
            </div>
            <div className="summary-actions">
              <button className="button-secondary" onClick={onNewCall}>Kembali ke beranda</button>
            </div>
          </header>

          <div className="summary-processing-notice">
            <Clock size={24} style={{ color: '#2563eb', flexShrink: 0 }} />
            <div>
              <strong>Kamera dan mikrofon Anda telah dinonaktifkan.</strong>
              <p>
                {batchDiarizing
                  ? 'Sistem sedang menganalisis seluruh aliran audio rekaman secara menyeluruh dengan model diarization untuk membedakan setiap pembicara (Pembicara 1, Pembicara 2, dst) secara konsisten dari awal hingga akhir rapat.'
                  : pendingSaves > 0
                  ? `Sistem sedang menyelesaikan pengenalan suara untuk ${pendingSaves} potongan audio terakhir. Setelah selesai, AI akan langsung membuat notulen rapat secara otomatis.`
                  : 'Panggilan telah selesai. AI sedang menganalisis seluruh percakapan yang terekam untuk menyusun ringkasan eksekutif, pokok pembahasan, keputusan, dan daftar tindak lanjut (action items).'}
              </p>
            </div>
          </div>

          <section className="summary-section" style={{ marginTop: '20px' }}>
            <div className="transcript-heading">
              <div>
                <h2>Transkrip Percakapan ({transcripts.length} ucapan)</h2>
                <p>Pratinjau percakapan yang sedang diproses oleh AI</p>
              </div>
            </div>
            {transcripts.length > 0 ? (
              <div className="recap-transcript-list" style={{ maxHeight: '350px', overflowY: 'auto' }}>
                {transcripts.flatMap(entry => (
                  entry.segments && entry.segments.length > 0 ? (
                    entry.segments.map((segment, sIdx) => (
                      <article className="recap-transcript-entry diarized" data-speaker={segment.speaker} key={`${entry.id}-${sIdx}`}>
                        <time>{new Date(entry.timestamp).toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' })}</time>
                        <div>
                          <strong className="transcript-username">{entry.speakerName}</strong>
                          <div className="transcript-diarized-row">
                            <span className="transcript-diarized-speaker" data-speaker={segment.speaker}>{speakerDisplayLabel(segment, entry.speakerName)}</span>
                            <span className="segment-time-pill">{segment.start.toFixed(1)}s–{segment.end.toFixed(1)}s</span>
                          </div>
                          <p>{segment.text}</p>
                        </div>
                      </article>
                    ))
                  ) : [
                    <article className="recap-transcript-entry" key={entry.id}>
                      <time>{new Date(entry.timestamp).toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' })}</time>
                      <div>
                        <strong>{entry.speakerName}</strong>
                        <p>{entry.text}</p>
                      </div>
                    </article>
                  ]
                ))}
              </div>
            ) : (
              <p className="empty-transcript">Belum ada transkrip ucapan yang terekam.</p>
            )}
          </section>
        </section>
      </div>
    );
  }

  if (summaryError && !summary) {
    const isNoDialogue = summaryError === NO_SPEECH_MESSAGE;
    const displayError = summaryError.replace(/\.?\s*Silakan berbicara terlebih dahulu saat rapat\.?/gi, '').trim();
    return (
      <div className="summary-page">
        <div style={{ display: 'flex', gap: '12px', marginBottom: '16px', alignItems: 'center' }}>
          {onBackToHistory && (
            <button className="back-link" onClick={onBackToHistory} style={{ margin: 0 }}>
              <ChevronLeft size={16} /> Riwayat notulen
            </button>
          )}
          <button className="back-link" onClick={onNewCall} style={{ margin: 0 }}>
            <Home size={15} /> Kembali ke beranda
          </button>
        </div>
        <section className="summary-card">
          <header className="summary-heading" style={{ borderBottom: isNoDialogue ? '1px solid #e2e8f0' : '1px solid #fed7d7', paddingBottom: '20px' }}>
            <div>
              <div className={isNoDialogue ? 'ai-neutral-pill' : 'ai-error-pill'}>
                {isNoDialogue ? <Info size={14} style={{ color: '#64748b' }} /> : <AlertCircle size={14} />}
                <span>{isNoDialogue ? 'TIDAK ADA PERCAKAPAN' : 'GAGAL MEMBUAT NOTULEN'}</span>
              </div>
              <h1 style={{ marginTop: '12px', color: isNoDialogue ? '#1e293b' : '#b91c1c' }}>{isNoDialogue ? 'Belum Ada Percakapan untuk Notulen' : 'Notulen Rapat Belum Dapat Dibuat'}</h1>
              <p className="summary-meta">Ruang <strong>#{roomName}</strong> · Panggilan telah diakhiri · {transcripts.length} ucapan tersimpan</p>
            </div>
            <div className="summary-actions">
              {onRetry && !isNoDialogue && (
                <button className="button-primary" onClick={onRetry}>
                  🔄 Coba Buat Notulen Lagi
                </button>
              )}
              <button className="button-secondary" onClick={onNewCall}>Kembali ke beranda</button>
            </div>
          </header>

          <div className={isNoDialogue ? 'summary-neutral-notice' : 'summary-error-notice'}>
            {isNoDialogue ? <Info size={22} style={{ color: '#64748b', flexShrink: 0 }} /> : <AlertCircle size={22} style={{ color: '#dc2626', flexShrink: 0 }} />}
            <div>
              <strong>{isNoDialogue ? 'Informasi Notulen Rapat:' : 'Terjadi kendala saat menghubungi asisten AI:'}</strong>
              <p>{displayError}</p>
            </div>
          </div>

          <section className="summary-section" style={{ marginTop: '20px' }}>
            <div className="transcript-heading">
              <div>
                <h2>Transkrip Percakapan ({transcripts.length} ucapan)</h2>
                <p>Transkrip Anda tetap aman dan dapat dibaca di bawah:</p>
              </div>
            </div>
            {transcripts.length > 0 ? (
              <div className="recap-transcript-list" style={{ maxHeight: '350px', overflowY: 'auto' }}>
                {transcripts.flatMap(entry => (
                  entry.segments && entry.segments.length > 0 ? (
                    entry.segments.map((segment, sIdx) => (
                      <article className="recap-transcript-entry diarized" data-speaker={segment.speaker} key={`${entry.id}-${sIdx}`}>
                        <time>{new Date(entry.timestamp).toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' })}</time>
                        <div>
                          <strong className="transcript-username">{entry.speakerName}</strong>
                          <div className="transcript-diarized-row">
                            <span className="transcript-diarized-speaker" data-speaker={segment.speaker}>{speakerDisplayLabel(segment, entry.speakerName)}</span>
                            <span className="segment-time-pill">{segment.start.toFixed(1)}s–{segment.end.toFixed(1)}s</span>
                          </div>
                          <p>{segment.text}</p>
                        </div>
                      </article>
                    ))
                  ) : [
                    <article className="recap-transcript-entry" key={entry.id}>
                      <time>{new Date(entry.timestamp).toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' })}</time>
                      <div>
                        <strong>{entry.speakerName}</strong>
                        <p>{entry.text}</p>
                      </div>
                    </article>
                  ]
                ))}
              </div>
            ) : (
              <p className="empty-transcript">Tidak ada transkrip ucapan pada rapat ini.</p>
            )}
          </section>
        </section>
      </div>
    );
  }

  if (!summary) {
    return (
      <div className="summary-page">
        <div style={{ display: 'flex', gap: '12px', marginBottom: '16px', alignItems: 'center' }}>
          {onBackToHistory && (
            <button className="back-link" onClick={onBackToHistory} style={{ margin: 0 }}>
              <ChevronLeft size={16} /> Riwayat notulen
            </button>
          )}
          <button className="back-link" onClick={onNewCall} style={{ margin: 0 }}>
            <Home size={15} /> Kembali ke beranda
          </button>
        </div>
        <section className="summary-card">
          <p>Belum ada notulen yang tersedia.</p>
        </section>
      </div>
    );
  }

  const tabs = [
    { id: 'summary', label: 'Ringkasan' },
    { id: 'decisions', label: `Keputusan (${summary.decisions?.length || 0})` },
    { id: 'actions', label: `Tindak lanjut (${summary.actionItems?.length || 0})` },
    { id: 'transcript', label: `Transkrip (${transcripts.length})` },
    { id: 'files', label: `Files (${meetingFiles.length})` },
    { id: 'polls', label: pollsState === 'ready' ? `Polling (${meetingPolls.length})` : 'Polling' },
  ] as const;

  return (
    <div className="summary-page">
      <div style={{ display: 'flex', gap: '12px', marginBottom: '16px', alignItems: 'center' }}>
        {onBackToHistory && (
          <button className="back-link" onClick={onBackToHistory} style={{ margin: 0 }}>
            <ChevronLeft size={16} /> Kembali ke riwayat notulen
          </button>
        )}
        <button className="back-link" onClick={onNewCall} style={{ margin: 0 }}>
          <Home size={15} /> Beranda
        </button>
      </div>
      <section className="summary-card">
        <header className="summary-heading">
          <div>
            <p className="eyebrow">NOTULEN RAPAT · {summary.provider || 'AI ASSISTANT'}</p>
            <h1>{summary.title}</h1>
            <p className="summary-meta">
              Ruang <strong>#{roomName}</strong> · {summary.generatedAt ? new Date(summary.generatedAt).toLocaleString('id-ID') : 'Waktu tidak tersedia'} · {transcripts.length} ucapan
              {summary.dbSummaryId && <span className="db-badge">💾 Tersimpan di Database (ID: #{summary.dbSummaryId})</span>}
            </p>
          </div>
          <div className="summary-actions">
            {onBatchDiarize && token && (
              <button
                className="button-secondary"
                onClick={onBatchDiarize}
                disabled={batchDiarizing || isSummarizing}
                title="Qwen + Nemotron memproses satu rekaman LiveKit seluruh peserta. Rekam sejak awal dan tunggu semua peserta keluar."
              >
                {batchDiarizing ? <Loader2 className="ui-spinner" size={15} /> : <Sparkles size={15} />}
                <span>{batchDiarizing ? 'Memproses batch Qwen…' : 'Batch Qwen + Nemotron'}</span>
              </button>
            )}
            <button className="button-secondary" onClick={onCopy}>
              {copied ? <Check size={15} /> : <Copy size={15} />}
              {copied ? 'Tersalin' : 'Salin notulen'}
            </button>

            <button className="button-secondary" onClick={() => void downloadExport('json')} disabled={exporting !== null}>
              {exporting === 'json' ? <Loader2 className="ui-spinner" size={15} /> : null}
              {exporting === 'json' ? 'Menyiapkan JSON...' : 'Export JSON'}
            </button>

            <button className="button-secondary" onClick={() => void downloadExport('pdf')} disabled={exporting !== null}>
              {exporting === 'pdf' ? <Loader2 className="ui-spinner" size={15} /> : null}
              {exporting === 'pdf' ? 'Menyiapkan PDF...' : 'Export PDF'}
            </button>

            {hasRec && (
              <button
                type="button"
                className="button-secondary"
                onClick={downloadRecording}
                disabled={downloadingRecording}
                title="Unduh rekaman rapat dalam format aslinya (MP4 video atau OGG audio)"
              >
                {downloadingRecording ? <Loader2 className="ui-spinner" size={15} /> : <Video size={15} />}
                <span>{downloadingRecording ? 'Menyiapkan Rekaman...' : 'Unduh Rekaman'}</span>
              </button>
            )}

            <button className="button-primary" onClick={onNewCall}> Rapat baru <ArrowRight size={15} /></button>
          </div>
        </header>

        <McpReviewPanel meetingId={meetingId} token={token} summaryVersion={`${summary.summaryVersion || ''}:${summary.generatedAt || ''}`} />
        <SummaryEvidence summary={summary} />
        {summary.note && <div className="summary-note"><AlertCircle size={16} />{summary.note}</div>}
        {!token && <div className="summary-note">Hasil ini dibuka dari riwayat browser. Salin notulen atau unduh JSON; PDF server memerlukan sesi akses rapat yang masih berlaku.</div>}

        {exportError && (
          <div className="summary-note" role="alert">
            <AlertCircle size={16} />
            {exportError}
          </div>
        )}

        {recordingDownloadError && (
          <div className="summary-note" role="alert">
            <AlertCircle size={16} />
            {recordingDownloadError}
          </div>
        )}
        <nav className="summary-tabs" aria-label="Bagian notulen" role="tablist" onKeyDown={event => {
          if (!['ArrowLeft','ArrowRight','Home','End'].includes(event.key)) return;
          const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
          const current = buttons.indexOf(event.target as HTMLButtonElement);
          if (current < 0) return;
          event.preventDefault();
          const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 : (current + (event.key === 'ArrowRight' ? 1 : -1) + buttons.length) % buttons.length;
          setTab(tabs[next].id);
          buttons[next].focus();
          buttons[next].scrollIntoView({block:'nearest',inline:'nearest'});
        }}>
          {tabs.map(item => <button key={item.id} type="button" role="tab" id={`${tabsId}-${item.id}`} aria-controls={`${tabsId}-panel`} aria-selected={tab === item.id} tabIndex={tab === item.id ? 0 : -1} className={`summary-tab ${tab === item.id ? 'active' : ''}`} onClick={() => setTab(item.id)}>{item.label}</button>)}
        </nav>

        <div id={`${tabsId}-panel`} role="tabpanel" aria-labelledby={`${tabsId}-${tab}`} tabIndex={0}>
        {tab === 'summary' && <div className="summary-panel">
          <section className="summary-section"><h2>Ringkasan rapat</h2><p>{summary.executiveSummary || 'Belum ada ringkasan yang tersedia.'}</p></section>
          <div className="summary-preview-grid">
            <section className="summary-section"><h2>Keputusan</h2>{summary.decisions?.length ? <ol className="summary-list">{summary.decisions.slice(0, 3).map((decision, index) => <li key={index}>{decision}</li>)}</ol> : <p>Belum ada keputusan yang tercatat.</p>}</section>
            <section className="summary-section"><h2>Tindak lanjut</h2>{summary.actionItems?.length ? <ol className="summary-list">{summary.actionItems.slice(0, 3).map((item, index) => <li key={index}><strong>{item.assignee}</strong> · {item.task}</li>)}</ol> : <p>Belum ada tindak lanjut yang tercatat.</p>}</section>
          </div>
          <section className="summary-section"><h2>Pokok pembahasan</h2>{summary.keyDiscussionPoints?.length ? <ul className="summary-list">{summary.keyDiscussionPoints.map((point, index) => <li key={index}>{point}</li>)}</ul> : <p>Belum ada pokok pembahasan.</p>}</section>
          <section className="summary-section"><h2>Peserta</h2><div className="attendee-list">{summary.attendanceSummary?.length ? summary.attendanceSummary.map((attendee, index) => <span key={index}>{attendee}</span>) : <span>Data peserta tidak tersedia</span>}</div></section>
        </div>}

        {tab === 'decisions' && <div className="summary-panel"><section className="summary-section"><h2>Keputusan rapat</h2>{summary.decisions?.length ? <ol className="summary-list ordered">{summary.decisions.map((decision, index) => <li key={index}>{decision}</li>)}</ol> : <p>Belum ada keputusan yang tercatat.</p>}</section></div>}

        {tab === 'actions' && <div className="summary-panel"><section className="summary-section"><h2>Tindak lanjut</h2>{summary.actionItems?.length ? <div className="action-table-wrap"><table className="action-table"><thead><tr><th style={{ width: '40px' }}>No</th><th>Tugas</th><th>PIC / Penanggung jawab</th><th>Prioritas</th><th>Tenggat / Syarat</th></tr></thead><tbody>{summary.actionItems.map((item, index) => <tr key={index}><td>{index + 1}</td><td>{item.task}</td><td>{item.assignee || 'Belum ditentukan'}</td><td><span className={`priority priority-${item.priority.toLowerCase()}`}>{item.priority}</span></td><td>{item.deadline || 'Belum ditentukan'}</td></tr>)}</tbody></table></div> : <p>Belum ada tindak lanjut yang tercatat.</p>}</section></div>}

        {tab === 'transcript' && <div className="summary-panel"><section className="summary-section">
          <div className="transcript-heading"><div><h2>Transkrip lengkap</h2><p>{filteredTranscripts.length} dari {transcripts.length} ucapan</p></div><label className="transcript-search"><Search size={15} /><input aria-label="Cari transkrip" value={query} onChange={event => setQuery(event.target.value)} placeholder="Cari nama atau isi ucapan" /></label></div>
          {filteredTranscripts.length ? <div className="recap-transcript-list">{filteredTranscripts.flatMap(entry => (
            entry.segments && entry.segments.length > 0 ? (
              entry.segments.map((segment, sIdx) => (
                <article className="recap-transcript-entry diarized" data-speaker={segment.speaker} key={`${entry.id}-${sIdx}`}>
                  <time>{new Date(entry.timestamp).toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' })}</time>
                  <div>
                    <strong className="transcript-username">{entry.speakerName}</strong>
                    <div className="transcript-diarized-row">
                      <span className="transcript-diarized-speaker" data-speaker={segment.speaker}>{speakerDisplayLabel(segment, entry.speakerName)}</span>
                      <span className="segment-time-pill">{segment.start.toFixed(1)}s–{segment.end.toFixed(1)}s</span>
                    </div>
                    <p>{segment.text}</p>
                  </div>
                </article>
              ))
            ) : [
              <article className="recap-transcript-entry" key={entry.id}>
                <time>{new Date(entry.timestamp).toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' })}</time>
                <div>
                  <strong>{entry.speakerName}</strong>
                  <p>{entry.text}</p>
                </div>
              </article>
            ]
          ))}</div> : <p className="empty-transcript">{transcripts.length ? 'Tidak ada ucapan yang cocok dengan pencarian.' : 'Belum ada transkrip untuk rapat ini.'}</p>}
        </section></div>}

        {tab === 'files' && <div className="summary-panel"><section className="summary-section">
          <div className="transcript-heading"><div><h2>File rapat</h2><p>{meetingFiles.length} berkas dibagikan di chat rapat</p></div></div>
          {fileDownloadError && (
            <div className="summary-note" role="alert">
              <AlertCircle size={16} />
              {fileDownloadError}
            </div>
          )}
          {meetingFiles.length ? (
            <div className="summary-files-list">
              {meetingFiles.map(file => (
                <article className="summary-file-row" key={file.id}>
                  <div className="summary-file-main">
                    <FileText size={20} className="summary-file-icon" aria-hidden="true" />
                    <div className="summary-file-meta">
                      <strong>{file.originalFilename}</strong>
                      <small>
                        Dikirim oleh {file.uploaderName} · {formatFileSize(file.fileSize)} · {new Date(file.createdAt).toLocaleString('id-ID')}
                      </small>
                    </div>
                  </div>
                  <button
                    type="button"
                    className="button-secondary"
                    disabled={downloadingFileId === file.id}
                    onClick={async () => {
                      setDownloadingFileId(file.id);
                      setFileDownloadError(null);
                      try {
                        await downloadMeetingFile(meetingId, file.id, file.originalFilename, token);
                      } catch (err) {
                        setFileDownloadError(err instanceof Error ? err.message : 'Gagal mengunduh file.');
                      } finally {
                        setDownloadingFileId(null);
                      }
                    }}
                  >
                    {downloadingFileId === file.id ? <Loader2 size={15} className="ui-spinner" /> : <Download size={15} />}
                    <span>{downloadingFileId === file.id ? 'Mengunduh…' : 'Unduh'}</span>
                  </button>
                </article>
              ))}
            </div>
          ) : (
            <p className="empty-transcript">Belum ada file yang dibagikan pada rapat ini.</p>
          )}
        </section></div>}

        {tab === 'polls' && <div className="summary-panel"><section className="summary-section">
          <div className="transcript-heading"><div><h2>Hasil polling</h2>{pollsState === 'ready' && <p>{meetingPolls.length} polling dijalankan selama rapat</p>}</div></div>
          {pollsState !== 'ready' ? (
            <p className="empty-transcript" role="status">{pollsState === 'loading' ? 'Memuat hasil polling.' : 'Hasil polling tidak tersedia untuk arsip ini.'}</p>
          ) : meetingPolls.length ? (
            <div className="summary-polls-list">
              {meetingPolls.map(item => {
                const maxVotes = item.counts.length ? Math.max(...item.counts) : 0;
                const winners = item.winners && item.winners.length
                  ? item.winners
                  : maxVotes > 0
                    ? item.options.filter((_, idx) => item.counts[idx] === maxVotes)
                    : [];
                return (
                  <article className="poll-history-card" key={item.id}>
                    <div className="poll-history-card-head">
                      <strong>{item.title}</strong>
                      <span className={`poll-history-badge ${item.active ? 'active' : 'ended'}`}>
                        {item.active ? 'Berjalan' : 'Selesai'}
                      </span>
                    </div>
                    <p className="poll-history-meta">
                      Total pemilih: <strong>{item.totalVotes}</strong> · {new Date(item.createdAt).toLocaleString('id-ID')}
                    </p>
                    <p className="poll-history-winner">
                      {winners.length === 0
                        ? 'Pemenang: Belum ada suara'
                        : winners.length > 1
                          ? `Seri (${maxVotes} suara): ${winners.join(' & ')}`
                          : `Pemenang: ${winners[0]} (${maxVotes} suara)`}
                    </p>
                    <div className="poll-history-options">
                      {item.options.map((opt, idx) => {
                        const count = item.counts[idx] ?? 0;
                        const pct = item.totalVotes > 0 ? Math.round((count / item.totalVotes) * 100) : 0;
                        const isWinner = maxVotes > 0 && count === maxVotes;
                        return (
                          <div className={`poll-history-option ${isWinner ? 'is-winner' : ''}`} key={idx}>
                            <span className="poll-option-bar" style={{ width: `${pct}%` }} aria-hidden="true" />
                            <span className="poll-option-label">{opt}</span>
                            <span className="poll-option-stats">{count} suara ({pct}%)</span>
                          </div>
                        );
                      })}
                    </div>
                  </article>
                );
              })}
            </div>
          ) : (
            <p className="empty-transcript">Belum ada polling yang dibuat pada rapat ini.</p>
          )}
        </section></div>}
        </div>
      </section>
    </div>
  );
}

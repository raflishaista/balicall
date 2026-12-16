import type { JoinMediaChoices } from './usePreJoinMedia';
import { MING_LIVE_MODEL, SEA_LIVE_MODEL, QWEN_GGUF_LIVE_MODEL } from './modelSelection.ts';

export type ScreenShareResolution = '360p' | '540p' | '720p' | '1080p' | '1440p' | '4k' | 'original';
export type UiScale = '80%' | '90%' | '100%';

export interface MeetingPreferences {
  microphoneEnabled: boolean;
  cameraEnabled: boolean;
  microphoneId: string;
  cameraId: string;
  outputId: string;
  mirrorLocalVideo: boolean;
  autoSpotlight: boolean;
  reduceMotion: boolean;
  scheduleReminders: boolean;
  speechLanguage: 'id-ID' | 'en-US';
  transcriptionProvider: 'auto' | 'browser' | 'server';
  transcriptionModel: string;
  sharedRoomMic: boolean;
  liveDiarization: boolean;
  batchDiarization: boolean;
  aiNoiseSuppression: boolean;

  // Rekaman & Penyimpanan
  autoRecordMeeting: boolean;
  recordingQuality: 'standard' | 'hd' | 'audio-only';
  recordingConsentPrompt: boolean;
  defaultRecordingLanguage: 'id' | 'en';
  defaultRecordingDiarizer: 'none' | 'nemotron' | 'pyannote';
  saveSummaryOffline: boolean;
  autoCopySummary: boolean;

  // Keamanan & Akses
  allowGuestJoin: boolean;
  muteOnJoin: boolean;
  hostOnlyScreenShare: boolean;
  requireSpeakApprovalForGuests: boolean;
  autoReleaseDevicesOnLeave: boolean;
  showSecurityBadge: boolean;
  screenShareResolution: ScreenShareResolution;
  uiScale: UiScale;
}

export const PREFERENCES_KEY = 'sentra.meeting-preferences.v1';
export const DEFAULT_PREFERENCES: MeetingPreferences = {
  microphoneEnabled: true, cameraEnabled: true,
  microphoneId: 'default', cameraId: 'default', outputId: 'default',
  mirrorLocalVideo: true, autoSpotlight: true, reduceMotion: false, scheduleReminders: true,
  speechLanguage: 'id-ID', transcriptionProvider: 'browser', transcriptionModel: '',
  sharedRoomMic: false,
  liveDiarization: true,
  batchDiarization: true,
  aiNoiseSuppression: false,

  // Rekaman & Penyimpanan
  autoRecordMeeting: false,
  recordingQuality: 'standard',
  recordingConsentPrompt: true,
  defaultRecordingLanguage: 'id',
  defaultRecordingDiarizer: 'none',
  saveSummaryOffline: true,
  autoCopySummary: false,

  // Keamanan & Akses
  allowGuestJoin: true,
  muteOnJoin: false,
  hostOnlyScreenShare: false,
  requireSpeakApprovalForGuests: false,
  autoReleaseDevicesOnLeave: true,
  showSecurityBadge: true,
  screenShareResolution: '1080p',
  uiScale: '80%',
};

export function normalizePreferences(value: unknown): MeetingPreferences {
  const result = { ...DEFAULT_PREFERENCES };
  if (!value || typeof value !== 'object' || Array.isArray(value)) return result;
  const input = value as Record<string, unknown>;
  if (input.speechLanguage === 'id-ID' || input.speechLanguage === 'en-US') result.speechLanguage = input.speechLanguage;
  if (input.transcriptionProvider === 'auto' || input.transcriptionProvider === 'browser' || input.transcriptionProvider === 'server') result.transcriptionProvider = input.transcriptionProvider;
  if (typeof input.transcriptionModel === 'string' && /^[a-zA-Z0-9._-]{0,64}$/.test(input.transcriptionModel)) result.transcriptionModel = input.transcriptionModel;
  if (result.transcriptionModel === 'qwen3-asr-0.6b') result.transcriptionModel = '';
  for (const key of [
    'microphoneEnabled', 'cameraEnabled', 'mirrorLocalVideo', 'autoSpotlight', 'reduceMotion', 'scheduleReminders',
    'sharedRoomMic', 'liveDiarization', 'batchDiarization',
    'autoRecordMeeting', 'recordingConsentPrompt', 'saveSummaryOffline', 'autoCopySummary',
    'allowGuestJoin', 'muteOnJoin', 'hostOnlyScreenShare', 'requireSpeakApprovalForGuests',
    'autoReleaseDevicesOnLeave', 'showSecurityBadge',
  ] as const) {
    if (typeof input[key] === 'boolean') result[key] = input[key];
  }
  if (input.recordingQuality === 'standard' || input.recordingQuality === 'hd' || input.recordingQuality === 'audio-only') {
    result.recordingQuality = input.recordingQuality;
  }
  if (input.defaultRecordingLanguage === 'id' || input.defaultRecordingLanguage === 'en') {
    result.defaultRecordingLanguage = input.defaultRecordingLanguage;
  }
  if (input.defaultRecordingDiarizer === 'none' || input.defaultRecordingDiarizer === 'nemotron' || input.defaultRecordingDiarizer === 'pyannote') {
    result.defaultRecordingDiarizer = input.defaultRecordingDiarizer;
  }
  if (input.screenShareResolution === '360p' || input.screenShareResolution === '540p' || input.screenShareResolution === '720p' || input.screenShareResolution === '1080p' || input.screenShareResolution === '1440p' || input.screenShareResolution === '4k' || input.screenShareResolution === 'original') {
    result.screenShareResolution = input.screenShareResolution;
  }
  if (input.uiScale === '80%' || input.uiScale === '90%' || input.uiScale === '100%') {
    result.uiScale = input.uiScale;
  }
  for (const key of ['microphoneId', 'cameraId', 'outputId'] as const) {
    if (typeof input[key] === 'string' && input[key].trim() && input[key].length <= 256) result[key] = input[key].trim();
  }
  return result;
}

export function readPreferences(storage: Pick<Storage, 'getItem'>): { preferences: MeetingPreferences; notice: string | null } {
  try {
    const raw = storage.getItem(PREFERENCES_KEY);
    if (!raw) return { preferences: { ...DEFAULT_PREFERENCES }, notice: null };
    const saved = JSON.parse(raw);
    if (saved?.version !== 1) throw new Error('Unsupported preferences');
    return { preferences: normalizePreferences(saved.preferences), notice: null };
  } catch {
    return { preferences: { ...DEFAULT_PREFERENCES }, notice: 'Preferensi sebelumnya tidak dapat dibaca. Pengaturan default digunakan.' };
  }
}

export function writePreferences(storage: Pick<Storage, 'setItem'>, value: MeetingPreferences) {
  const next = normalizePreferences(value);
  storage.setItem(PREFERENCES_KEY, JSON.stringify({ version: 1, preferences: next }));
  return next;
}

export function mediaChoices(preferences: MeetingPreferences, qwenDiarizationReady = false): JoinMediaChoices {
  return { microphoneEnabled: preferences.microphoneEnabled, cameraEnabled: preferences.cameraEnabled,
    microphoneId: preferences.microphoneId, cameraId: preferences.cameraId,
    sharedRoomMic: supportsSharedMicrophone(preferences.transcriptionModel, qwenDiarizationReady) && (preferences.sharedRoomMic ?? false),
    liveDiarization: preferences.liveDiarization ?? true,
    batchDiarization: preferences.transcriptionModel.startsWith('qwen3-asr-') || [MING_LIVE_MODEL,SEA_LIVE_MODEL].includes(preferences.transcriptionModel) ? false : preferences.batchDiarization ?? true };
}

export function supportsSharedMicrophone(model?: string, qwenDiarizationReady = false) {
  if (model === 'qwen3-asr-1.7b-live' || model === 'qwen3-asr-0.6b-gguf-q8') return false;
  if (model === MING_LIVE_MODEL) return false;
  if (model === SEA_LIVE_MODEL) return qwenDiarizationReady;
  return !model?.startsWith('qwen3-asr-') || qwenDiarizationReady;
}

export function qwenDiarizationForModel(model: string | undefined, health?: {qwenDiarizationReady?: boolean; qwenLiveDiarizationReady?: boolean; qwenGgufLiveDiarizationReady?: boolean; seaLiveDiarizationReady?: boolean} | null) {
  return Boolean(model === QWEN_GGUF_LIVE_MODEL ? health?.qwenGgufLiveDiarizationReady : model === SEA_LIVE_MODEL ? health?.seaLiveDiarizationReady : model === 'qwen3-asr-0.6b-live' ? health?.qwenLiveDiarizationReady : health?.qwenDiarizationReady);
}

export const QWEN_LIVE_DIARIZATION_NOTICE = 'Qwen Live + Nemotron: nama pembicara bisa diedit manual di transkrip. Sesi mikrofon dipertahankan hingga 45 detik saat mute atau koneksi terputus. Setelah sesi berakhir atau worker restart, label perlu diperiksa lagi. Suara bertumpuk tetap ditandai.';

export const QWEN_TRANSCRIPTION_NOTICE = 'Qwen masih eksperimental. Layanan diarization belum siap; transkrip memakai nama akun peserta.';
export const QWEN_GGUF_NOTICE = 'Qwen Q8 memproses audio per potongan di PC. Diarization belum tersedia; transkrip menggunakan nama akun peserta.';
export const QWEN_DIARIZATION_NOTICE = 'Qwen + Nemotron eksperimental: label pembicara berlaku per potongan audio, bukan nama orang atau identitas tetap sepanjang rapat. Suara bertumpuk belum dipisahkan. Batch pasca-rapat belum tersedia untuk Qwen.';

export function resolveTranscriptionPreferences(preferences: MeetingPreferences, configured: boolean, models: string[], defaultModel: string, defaultProvider: 'browser' | 'server') {
  if (defaultModel === 'qwen3-asr-1.7b-live') {
    return {provider:'server' as const, model:defaultModel, notice:configured ? null : 'Qwen 1.7B belum siap. Subtitle live belum tersedia.'};
  }
  const requested = preferences.transcriptionProvider === 'auto' ? defaultProvider : preferences.transcriptionProvider;
  const provider: 'browser' | 'server' = requested === 'server' && configured ? 'server' : 'browser';
  const model = models.includes(preferences.transcriptionModel) ? preferences.transcriptionModel
    : models.includes(defaultModel) ? defaultModel : models[0] || '';
  const notice = requested === 'server' && !configured
    ? 'Layanan Server belum tersedia. Rapat ini menggunakan transkripsi Browser.'
    : provider === 'server' && preferences.transcriptionModel && !models.includes(preferences.transcriptionModel)
      ? 'Model tersimpan belum tersedia. Rapat ini menggunakan model default yang tersedia.' : null;
  return { provider, model, notice };
}

export function transcriptionModelLabel(model: string) {
  if (model === 'qwen3-asr-1.7b-live') return 'Qwen3-ASR 1.7B · Live';
  if (model === QWEN_GGUF_LIVE_MODEL) return 'Qwen3-ASR 0.6B · Q8 + Nemotron (Lokal)';
  if (model === 'qwen3-asr-0.6b-gguf-q8') return 'Qwen3-ASR 0.6B · GGUF Q8 (Lokal, per potongan)';
  if (model === SEA_LIVE_MODEL) return 'SEA-ASR-ID · Live (Indonesia)';
  if (model === MING_LIVE_MODEL) return 'Ming ASR Tiny · Live (Inggris)';
  return model === 'qwen3-asr-0.6b-live' ? 'Qwen3-ASR 0.6B · Live + Diarization'
    : model === 'qwen3-asr-0.6b' ? 'Qwen3-ASR-0.6B · Eksperimental'
    : model === 'whisperlivekit-small' ? 'WhisperLiveKit · Small (Live)'
    : model === 'small-id' ? 'faster-whisper · Small Indonesian'
      : model === 'small' ? 'faster-whisper · Small' : model;
}

export function transcriptionModelShortTag(model?: string): string | null {
  if (model === 'qwen3-asr-1.7b-live') return 'Per mikrofon';
  if (!model) return null;
  if (model === 'small-id') return 'Ringan, rapat Indonesia';
  if (model === 'small') return 'Ringan, ID & Inggris';
  if (model === 'base') return 'Sangat ringan & cepat';
  if (model === 'whisperlivekit-small') return 'Teks langsung ID/EN';
  if (model === SEA_LIVE_MODEL) return 'Akurat logat Indonesia';
  if (model === 'qwen3-asr-0.6b-live') return 'Langsung + pisah suara';
  if (model === QWEN_GGUF_LIVE_MODEL) return 'Hemat + pisah suara';
  if (model === 'qwen3-asr-0.6b') return 'Istilah teknis ID/EN';
  if (model === 'qwen3-asr-0.6b-gguf-q8') return 'Ringan per kalimat';
  if (model === MING_LIVE_MODEL) return 'Ringan, rapat Inggris';
  return null;
}

export function transcriptionModelDescription(model?: string): string | null {
  if (model === 'qwen3-asr-1.7b-live') return 'Subtitle mengikuti akun peserta. Pemisahan pembicara tersedia saat mengunggah rekaman.';
  if (!model) return null;
  if (model === 'small-id') return 'Ringan, untuk rapat bahasa Indonesia.';
  if (model === 'small') return 'Ringan, untuk rapat bahasa Indonesia & Inggris.';
  if (model === 'base') return 'Sangat ringan & cepat untuk rapat biasa.';
  if (model === 'whisperlivekit-small') return 'Teks tampil langsung saat bicara (ID/EN).';
  if (model === SEA_LIVE_MODEL) return 'Akurat untuk logat Indonesia secara langsung.';
  if (model === 'qwen3-asr-0.6b-live') return 'Langsung + pisah pembicara di 1 mikrofon.';
  if (model === QWEN_GGUF_LIVE_MODEL) return 'Hemat RAM/VRAM + pisah suara ruang rapat.';
  if (model === 'qwen3-asr-0.6b') return 'Akurat untuk istilah teknis & dwibahasa.';
  if (model === 'qwen3-asr-0.6b-gguf-q8') return 'Versi ringan Qwen untuk transkrip per kalimat.';
  if (model === MING_LIVE_MODEL) return 'Ringan & cepat, khusus rapat Inggris.';
  return null;
}

export function isChromiumBrowser(): boolean {
  if (typeof window === 'undefined') return true;
  const nav = navigator as any;
  if (nav.userAgentData?.brands && Array.isArray(nav.userAgentData.brands)) {
    return nav.userAgentData.brands.some((b: { brand: string }) => /Chromium|Chrome|Edge/i.test(b.brand));
  }
  const isChrome = Boolean((window as any).chrome);
  const isFirefox = /Firefox|FxiOS/i.test(navigator.userAgent);
  const isSafari = /Safari/i.test(navigator.userAgent) && !/Chrome|Chromium|Edg/i.test(navigator.userAgent);
  if (isFirefox || isSafari) return false;
  return isChrome || Boolean((window as any).webkitSpeechRecognition);
}

export function getRecommendedProvider(_configured = false): 'browser' | 'server' {
  return 'browser';
}

export function uiScaleFactor(scale: UiScale = '80%'): number {
  if (scale === '100%') return 1;
  if (scale === '90%') return 0.9;
  return 0.8;
}

export function applyUiScale(scale: UiScale = '80%', doc: Pick<Document, 'documentElement'> | undefined = typeof document !== 'undefined' ? document : undefined) {
  const factor = uiScaleFactor(scale);
  doc?.documentElement?.style?.setProperty('--ui-user-scale', String(factor));
  return factor;
}

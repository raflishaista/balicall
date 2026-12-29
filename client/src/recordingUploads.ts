import { apiRequest, apiUpload, type UploadProgress } from './api';
import type { MeetingSummary } from './summaryHistory';

export type UploadStatus = 'queued' | 'processing' | 'done' | 'failed';

export interface RecordingTranscript {
  text: string;
  segments: { text: string; speaker: string; start: number; end: number }[];
  durationSeconds: number | null;
  sttModelUsed?: string;
  diarizerUsed?: string;
  diarizationStatus?: 'applied' | 'not_requested' | 'unavailable';
}

export interface RecordingUpload {
  id: string;
  title: string;
  originalFilename: string | null;
  fileSize: number | null;
  language: 'id' | 'en';
  llmModel: string | null;
  sttModel: string | null;
  status: UploadStatus;
  stage: string | null;
  error: string | null;
  durationSeconds: number | null;
  provider: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
  hasSummary: boolean;
  hasMedia?: boolean;
  transcriptionProgress?: { completed: number; total: number; etaSeconds: number | null } | null;
  transcript?: RecordingTranscript | null;
  summary?: MeetingSummary | null;
  diarizer: string | null;
}

// Harus sama dengan RECORDING_UPLOAD_MAX_MB di server/.env (bawaan 500).
export const MAX_UPLOAD_MB = 500;
const UPLOAD_TIMEOUT_MS = 15 * 60 * 1000;

export const isActive = (item: Pick<RecordingUpload, 'status'>) =>
  item.status === 'queued' || item.status === 'processing';

export const uploadMediaUrl = (id: string) => `/api/recording-uploads/${encodeURIComponent(id)}/media`;

export function statusLabel(item: Pick<RecordingUpload, 'status' | 'stage'>) {
  if (item.status === 'queued') return 'Dalam antrean';
  if (item.status === 'processing') {
    if (item.stage === 'summarizing') return 'Membuat ringkasan';
    if (item.stage === 'transcribing') return 'Mentranskripsi';
    if (item.stage === 'preprocessing') return 'Menyiapkan audio';
    return 'Memproses rekaman';
  }
  if (item.status === 'done') return 'Selesai';
  return 'Gagal';
}

export function formatSize(bytes: number | null) {
  if (bytes === null) return '-';
  return bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

export function formatDuration(seconds: number | null) {
  if (seconds === null || !Number.isFinite(seconds)) return '-';
  const total = Math.round(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h ? `${h}j ${m}m` : m ? `${m}m ${s}d` : `${s}d`;
}

export const listUploads = () =>
  apiRequest<{ success: boolean; uploads: RecordingUpload[] }>('/recording-uploads');

export const getUpload = (id: string, signal?: AbortSignal) =>
  apiRequest<{ success: boolean; upload: RecordingUpload }>(`/recording-uploads/${encodeURIComponent(id)}`, { signal }, 12000);

export const retryUpload = (id: string) =>
  apiRequest<{ success: boolean }>(`/recording-uploads/${encodeURIComponent(id)}/retry`, { method: 'POST' });

export const resummarizeUpload = (id: string, llmModel?: string) =>
  apiRequest<{ success: boolean }>(`/recording-uploads/${encodeURIComponent(id)}/summarize`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(llmModel ? { llmModel } : {}),
  });

export const getOptions = () =>
  apiRequest<{ success: boolean; llm: { default: string; models: string[] }; stt: { default: string; models: string[] };
    diarizer: { default: string; byModel: Record<string, string[]> } }>('/recording-uploads/options');

export function recordingModelOptions(options: Awaited<ReturnType<typeof getOptions>>) {
  const byModel = options.diarizer.byModel ?? {};
  const models = options.stt.models.filter(model => byModel[model]?.length);
  const defaultModel = models.includes(options.stt.default) ? options.stt.default : models[0] ?? '';
  return { byModel, models, defaultModel };
}

export const DiarizerLabels: Record<string, string> = {
  none: 'Tanpa pemisah pembicara',
  nemotron: 'Nemotron-3',
  pyannote: 'Pyannote',
  'pyannote-jswook': 'Pyannote JSWOOK · Maks. 60 detik',
};

export const SttLabels: Record<string, string> = {
  small: 'Whisper Small',
  'small-id': 'Whisper Small (Indonesia)',
  'whisper-turbo-id': 'Whisper Turbo ID (GPU)',
  base: 'Whisper Base',
  sea: 'SEA-ASR-ID (Indonesia)',
  'sea-kenlm': 'SEA-ASR-ID + KenLM (Indonesia)',
  'qwen3-asr-0.6b': 'Qwen3-ASR 0.6B',
  'qwen3-asr-1.7b': 'Qwen3-ASR 1.7B (GPU)',
  'qwen3-asr-0.6b-gguf-q8': 'Qwen3-ASR 0.6B GGUF Q8_0',
};

export function uploadRecording(file: File, title: string, language: 'id' | 'en', llmModel: string, sttModel: string, diarizer: string, onProgress: (progress: UploadProgress) => void) {
  const form = new FormData();
  form.append('title', title);
  form.append('language', language);
  if (llmModel) form.append('llmModel', llmModel);
  if (sttModel) form.append('sttModel', sttModel);
  if (diarizer) form.append('diarizer', diarizer);
  form.append('file', file); // field teks harus sebelum file
  return apiUpload<{ success: boolean; upload: RecordingUpload }>(
    '/recording-uploads', form, UPLOAD_TIMEOUT_MS, onProgress);
}

export const deleteUpload = (id: string) =>
  apiRequest<{ success: boolean }>(`/recording-uploads/${encodeURIComponent(id)}`, { method: 'DELETE' });

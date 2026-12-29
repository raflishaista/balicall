import { useEffect, useRef, useState } from 'react';
import { Mic, MicOff, Video, VideoOff } from 'lucide-react';
import { initials } from './presentation';
import { MicrophoneDiagnostic } from './MicrophoneDiagnostic';
import { TranscriptionModelOptions } from './TranscriptionModelOptions';
import { SEA_LIVE_MODEL, SEA_LIVE_NOTICE, MING_LIVE_MODEL, MING_LIVE_NOTICE, QWEN_GGUF_LIVE_MODEL, QWEN_GGUF_LIVE_NOTICE } from './modelSelection';
import { isChromiumBrowser, supportsSharedMicrophone, transcriptionModelDescription, QWEN_TRANSCRIPTION_NOTICE, QWEN_DIARIZATION_NOTICE, QWEN_LIVE_DIARIZATION_NOTICE, QWEN_GGUF_NOTICE } from './preferences';
import type { InputKind, usePreJoinMedia } from './usePreJoinMedia';

export function PreJoinPreview({ media, employeeName, blocked, mirror = true, onToggleSharedMic,
  onToggleLiveDiarization, onToggleBatchDiarization,
  transcriptionProvider, onChangeTranscriptionProvider,
  transcriptionModel, onChangeTranscriptionModel,
  sttConfigured, sttModels = [], qwenDiarizationReady = false,
  isCreateMeeting = false,
  qwenBatchConfigured = false,
  postMeetingBatch = false,
  onTogglePostMeetingBatch
}: {
  media: ReturnType<typeof usePreJoinMedia>; employeeName: string; blocked: boolean;
  mirror?: boolean;
  onToggleSharedMic?: (enabled: boolean) => void;
  onToggleLiveDiarization?: (enabled: boolean) => void;
  onToggleBatchDiarization?: (enabled: boolean) => void;
  transcriptionProvider?: 'auto' | 'browser' | 'server';
  onChangeTranscriptionProvider?: (provider: 'auto' | 'browser' | 'server') => void;
  transcriptionModel?: string;
  onChangeTranscriptionModel?: (model: string) => void;
  sttConfigured?: boolean;
  sttModels?: string[];
  qwenDiarizationReady?: boolean;
  isCreateMeeting?: boolean;
  qwenBatchConfigured?: boolean;
  postMeetingBatch?: boolean;
  onTogglePostMeetingBatch?: (enabled: boolean) => void;
}) {
  const video = useRef<HTMLVideoElement>(null);
  const [refreshStatus, setRefreshStatus] = useState<'idle' | 'busy' | 'done'>('idle');
  const refreshDevices = async () => {
    setRefreshStatus('busy');
    await media.refresh();
    setRefreshStatus('done');
  };
  const sharedMicSupported = supportsSharedMicrophone(transcriptionModel, qwenDiarizationReady)
    && (transcriptionModel !== 'qwen3-asr-0.6b' || transcriptionProvider === 'server');
  const isQwen = Boolean(transcriptionModel?.startsWith('qwen3-asr-'));
  useEffect(() => {
    const element = video.current;
    if (!element) return;
    element.srcObject = media.streams.videoinput;
    if (media.streams.videoinput) void element.play().catch(() => {});
    return () => { element.srcObject = null; };
  }, [media.streams.videoinput]);
  const field = (kind: InputKind, label: string, selected: string) => {
    const devices = media.devices.filter(device => device.kind === kind && device.deviceId && device.deviceId !== 'default');
    const missing = selected !== 'default' && !devices.some(device => device.deviceId === selected);
    return <label className="prejoin-device-field">{label}<select aria-label={label} value={selected} disabled={blocked} onChange={event => media.select(kind, event.target.value)}>
      <option value="default">Default — perangkat sistem</option>
      {missing && <option value={selected}>Pilihan tidak tersedia — pilih perangkat lain</option>}
      {devices.map((device, index) => <option key={device.deviceId} value={device.deviceId}>{device.label || `${label} ${index + 1} (izin belum diberikan)`}</option>)}
    </select></label>;
  };
  return <section className="prejoin-panel" aria-label="Pemeriksaan perangkat sebelum bergabung">
    <div className="prejoin-camera">
      <video ref={video} className={`prejoin-video${mirror ? '' : ' unmirrored'}`} muted playsInline autoPlay aria-label="Preview kamera kamu" hidden={!media.streams.videoinput} />
      {!media.streams.videoinput && <div className="prejoin-placeholder"><span className="preview-avatar">{initials(employeeName)}</span><strong>{employeeName || 'Nama kamu'}</strong><span>{media.pending.videoinput ? 'Menunggu izin kamera…' : 'Preview hanya terlihat oleh kamu'}</span></div>}
      <div className="prejoin-camera-label"><span>{employeeName || 'Kamu'} · Preview lokal</span><button type="button" disabled={blocked} onClick={() => media.pending.videoinput || media.streams.videoinput ? media.stopCamera() : media.capture('videoinput')}>{media.pending.videoinput ? 'Batalkan preview' : media.streams.videoinput ? 'Hentikan preview' : 'Preview kamera'}</button></div>
    </div>
    {media.errors.videoinput && <p className="prejoin-error" role="alert">{media.errors.videoinput}</p>}
    <div className="prejoin-toggles">
      <button type="button" disabled={blocked} aria-label="Mikrofon saat bergabung" aria-pressed={media.choices.microphoneEnabled} onClick={() => media.toggle('audioinput')}>{media.choices.microphoneEnabled ? <Mic size={18} /> : <MicOff size={18} />}<span>Mikrofon {media.choices.microphoneEnabled ? 'aktif' : 'nonaktif'}</span></button>
      <button type="button" disabled={blocked} aria-label="Kamera saat bergabung" aria-pressed={media.choices.cameraEnabled} onClick={() => media.toggle('videoinput')}>{media.choices.cameraEnabled ? <Video size={18} /> : <VideoOff size={18} />}<span>Kamera {media.choices.cameraEnabled ? 'aktif' : 'nonaktif'}</span></button>
    </div>
    <div className="prejoin-devices">{field('audioinput', 'Mikrofon sebelum bergabung', media.choices.microphoneId)}{field('videoinput', 'Kamera sebelum bergabung', media.choices.cameraId)}</div>
    <div className="prejoin-transcription-row">
      <label className="prejoin-device-field">
        Layanan transkripsi
        <select
          aria-label="Layanan transkripsi"
          value={transcriptionProvider || 'auto'}
          disabled={blocked}
          onChange={event => onChangeTranscriptionProvider?.(event.target.value as 'auto' | 'browser' | 'server')}
        >
          <option value="auto">
            Otomatis ({isChromiumBrowser() ? 'Browser · Chromium' : 'Server · Non-Chromium'})
          </option>
          <option value="browser">Browser (Web Speech API)</option>
          <option value="server" disabled={!sttConfigured}>
            Server{!sttConfigured ? ' · belum tersedia' : ''}
          </option>
        </select>
      </label>
      {Boolean(transcriptionProvider === 'server' || (transcriptionProvider === 'auto' && !isChromiumBrowser() && sttConfigured)) && sttModels.length > 0 && (
        <label className="prejoin-device-field">
          Model transkripsi
          <select
            aria-label="Model transkripsi"
            value={transcriptionModel || ''}
            disabled={blocked}
            onChange={event => onChangeTranscriptionModel?.(event.target.value)}
          >
            <TranscriptionModelOptions models={sttModels} />
          </select>
          {transcriptionModelDescription?.(transcriptionModel || sttModels[0]) && (
            <small className="transcription-model-guide">{transcriptionModelDescription(transcriptionModel || sttModels[0])}</small>
          )}
        </label>
      )}
    </div>
    <label className="prejoin-shared-mic-toggle">
      <input
        type="checkbox"
        checked={sharedMicSupported && (media.choices.sharedRoomMic ?? false)}
        disabled={blocked || !sharedMicSupported}
        onChange={event => {
          media.setSharedRoomMic?.(event.target.checked);
          onToggleSharedMic?.(event.target.checked);
        }}
      />
      <div>
        <strong>Mode Mikrofon Ruang Rapat (Diarization)</strong>
        <small>Opsi untuk mengidentifikasi dan memisahkan ucapan pembicara saat mikrofon digunakan bersama oleh beberapa orang dalam satu ruangan.</small>
      </div>
    </label>
    {!sharedMicSupported && transcriptionModel !== 'qwen3-asr-1.7b-live' && <p className="prejoin-error" role="status">{transcriptionModel === 'qwen3-asr-0.6b-gguf-q8' ? QWEN_GGUF_NOTICE : transcriptionModel === MING_LIVE_MODEL ? MING_LIVE_NOTICE : transcriptionModel === SEA_LIVE_MODEL ? SEA_LIVE_NOTICE : QWEN_TRANSCRIPTION_NOTICE}</p>}
    {isQwen && sharedMicSupported && <p role="status">{transcriptionModel === QWEN_GGUF_LIVE_MODEL ? QWEN_GGUF_LIVE_NOTICE : transcriptionModel === 'qwen3-asr-0.6b-live' ? QWEN_LIVE_DIARIZATION_NOTICE : QWEN_DIARIZATION_NOTICE}</p>}
    {Boolean(sharedMicSupported && media.choices.sharedRoomMic) && (
      <div style={{ paddingLeft: '28px', marginTop: '6px', marginBottom: '8px', display: 'flex', flexDirection: 'column', gap: '8px' }}>
        <label style={{ display: 'flex', alignItems: 'flex-start', gap: '8px', cursor: 'pointer', fontSize: '13px' }}>
          <input
            type="checkbox"
            checked={media.choices.liveDiarization ?? true}
            disabled={blocked}
            onChange={event => {
              media.setLiveDiarization?.(event.target.checked);
              onToggleLiveDiarization?.(event.target.checked);
            }}
          />
          <div>
            <strong>Diarisasi Langsung (Live / Normal)</strong>
            <p style={{ margin: '2px 0 0', color: '#9bb7d0', fontSize: '11px' }}>Label pembicara mengikuti teks final selama panggilan; label dapat menunggu giliran bicara selesai.</p>
          </div>
        </label>
        <label style={{ display: 'flex', alignItems: 'flex-start', gap: '8px', cursor: 'pointer', fontSize: '13px' }}>
          <input
            type="checkbox"
            checked={!isQwen && transcriptionModel !== SEA_LIVE_MODEL && (media.choices.batchDiarization ?? true)}
            disabled={blocked || isQwen || transcriptionModel === SEA_LIVE_MODEL}
            onChange={event => {
              media.setBatchDiarization?.(event.target.checked);
              onToggleBatchDiarization?.(event.target.checked);
            }}
          />
          <div>
            <strong>Diarisasi Batch Pasca-Rapat (Post-Meeting)</strong>
            <p style={{ margin: '2px 0 0', color: '#9bb7d0', fontSize: '11px' }}>Analisis rekaman lengkap di akhir rapat untuk notulen dengan identifikasi pembicara yang konsisten secara global.</p>
          </div>
        </label>
      </div>
    )}
    {isCreateMeeting && qwenBatchConfigured && (
      <label className={`prejoin-shared-mic-toggle prejoin-batch-toggle ${postMeetingBatch ? 'selected' : ''}`}>
        <input
          type="checkbox"
          checked={postMeetingBatch}
          disabled={blocked}
          onChange={event => onTogglePostMeetingBatch?.(event.target.checked)}
        />
        <div>
          <strong>Batch pasca-rapat · Qwen + Nemotron</strong>
          <small>
            Rekam audio seluruh peserta otomatis sejak awal (tanpa kamera). Setelah semua peserta keluar, Qwen + Nemotron memproses ulang transkrip, diarisasi, dan notulen dengan akurasi lebih tinggi.
          </small>
        </div>
      </label>
    )}
    {media.deviceError && <p className="prejoin-error" role="alert">{media.deviceError}</p>}
    <button type="button" className="prejoin-refresh" disabled={blocked || refreshStatus === 'busy'}
      aria-busy={refreshStatus === 'busy'} onClick={() => void refreshDevices()}>
      {refreshStatus === 'busy' ? 'Memperbarui perangkat…' : 'Perbarui daftar perangkat'}
    </button>
    <span role="status" className="prejoin-refresh-status">
      {refreshStatus === 'done' && !media.deviceError && (media.devices.length
        ? 'Daftar perangkat diperbarui.'
        : 'Tidak ada perangkat yang terdeteksi. Periksa sambungan dan izin browser.')}
    </span>
    <MicrophoneDiagnostic key={media.streams.audioinput?.id || 'no-input'} stream={media.streams.audioinput} pending={media.pending.audioinput} error={media.errors.audioinput} blocked={blocked} onStart={() => void media.capture('audioinput')} onStop={media.stopMicrophone} />
  </section>;
}

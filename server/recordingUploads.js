import multer from 'multer';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readFile, rename, rm, stat } from 'node:fs/promises';
import { dirname, extname, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { fetchJson, ServiceError, summarize } from './providers.js';
import { PYANNOTE_JSWOOK, QWEN_GGUF_MODEL, QWEN_STT_MODEL, SEA_BATCH_MODEL, SEA_KENLM_BATCH_MODEL, WHISPER_TURBO_ID_MODEL, QWEN_17B_BATCH_MODEL } from './config.js';

import { getPool } from './db.js';
import * as uploads from './recordingStore.js';

const seaModels = new Set([SEA_BATCH_MODEL, SEA_KENLM_BATCH_MODEL]);

const asyncRoute = handler => (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);

/** @type {Record<string, string>} */
export const DiarizerLabels = {
  none: 'Tanpa pemisah pembicara',
  nemotron: 'Nemotron-3',
  pyannote: 'Pyannote',
  [PYANNOTE_JSWOOK]: 'Pyannote JSWOOK',
};

const recordingMimeTypes = new Map([['.mp3', 'audio/mpeg'], ['.mp4', 'video/mp4'], ['.m4a', 'audio/mp4']]);
const recordingExtension = filename => extname(filename).toLowerCase();

async function matchesRecordingFormat(path, extension) {
  const handle = await open(path, 'r');
  try {
    const buffer = Buffer.alloc(12);
    const { bytesRead } = await handle.read(buffer, 0, 12, 0);
    if (extension === '.mp4' || extension === '.m4a') {
      return bytesRead >= 12 && buffer.toString('latin1', 4, 8) === 'ftyp';
    }
    if (extension !== '.mp3' || bytesRead < 4) return false;
    if (buffer.toString('latin1', 0, 3) === 'ID3') {
      if (bytesRead < 10 || buffer[3] < 2 || buffer[3] > 4) return false;
      const sizeBytes = buffer.subarray(6, 10);
      if (sizeBytes.some(byte => byte & 0x80)) return false;
      const tagSize = sizeBytes.reduce((size, byte) => size * 128 + byte, 0);
      const footerSize = buffer[3] === 4 && (buffer[5] & 0x10) ? 10 : 0;
      const frame = await handle.read(buffer, 0, 4, 10 + tagSize + footerSize);
      if (frame.bytesRead < 4) return false;
    }
    // MPEG audio sync, a valid version, Layer III, bitrate and sample rate.
    return buffer[0] === 0xff && (buffer[1] & 0xe0) === 0xe0
      && (buffer[1] & 0x18) !== 0x08 && (buffer[1] & 0x06) === 0x02
      && (buffer[2] & 0xf0) !== 0xf0 && (buffer[2] & 0x0c) !== 0x0c;
  } finally {
    await handle.close();
  }
}

async function appendRecording(form, path) {
  const extension = recordingExtension(path);
  const buffer = await readFile(path);
  form.append('file', new Blob([buffer], { type: recordingMimeTypes.get(extension) }), `recording${extension}`);
}

async function workerError(response) {
  const body = await response.json().catch(() => null);
  const detail = typeof body?.detail === 'string' ? body.detail : '';
  return new ServiceError(detail ? `Worker STT: ${detail}` : `Worker STT mengembalikan HTTP ${response.status}`, 502);
}

const execFileAsync = promisify(execFile);

async function defaultExtractAudio(sourcePath, outputPath) {
  await execFileAsync(
    'ffmpeg',
    [
      '-y', '-nostdin', '-v', 'error',
      '-i', sourcePath,
      '-vn', '-ac', '1', '-ar', '16000',
      '-c:a', 'libmp3lame', '-b:a', '64k',
      outputPath,
    ],
    { timeout: 120_000, windowsHide: true }
  );
  const info = await stat(outputPath);
  if (!info.isFile() || info.size <= 0) {
    throw new Error('Extracted audio file is empty');
  }
}

export function attachRecordingUploads(app, config, { fetchImpl = fetch, extractAudio = defaultExtractAudio, notify, storage } = {}) {
  async function recordingCapabilities() {
    const probe = async (base, key) => {
      if (!base) return null;
      try {
        return await fetchJson(new URL('/health', base).href,
          { headers: key ? { Authorization: `Bearer ${key}` } : {} }, 2000, fetchImpl);
      } catch { return null; }
    };
    const [whisper, qwen, q8, pyannote, sea, turboId, qwen17] = config.qwen17Only
      ? [null, null, null, null, null, null, await probe(config.recordingQwen17Url, config.recordingQwen17Key)]
      : await Promise.all([
      probe(config.recordingSttUrl, config.recordingSttKey),
      probe(config.qwenSttBaseUrl, config.qwenSttKey),
      probe(config.qwenQ8BatchUrl, config.qwenQ8BatchKey),
      probe(config.recordingPyannoteUrl, config.recordingPyannoteKey),
      probe(config.seaBatchSttUrl, config.seaBatchSttKey),
      probe(config.recordingTurboIdUrl, config.recordingTurboIdKey),
      probe(config.recordingQwen17Url, config.recordingQwen17Key),
    ]);
    const advertised = (worker, model) => {
      const entry = Array.isArray(worker?.recordingModels)
        ? worker.recordingModels.find(item => item?.model === model) : null;
      return Array.isArray(entry?.diarizers) ? entry.diarizers : [];
    };
    const byModel = new Map();
    for (const model of config.recordingSttModels) {
      // Older 1.7B workers expose Nemotron only through batchDiarization.
      if (config.qwen17Only) {
        if (model !== QWEN_17B_BATCH_MODEL || qwen17?.ready !== true || qwen17.model !== model) continue;
        const choices = advertised(qwen17, model);
        const supported = choices.includes('none') ? ['none'] : [];
        if (qwen17.batchDiarization === true ||
            (qwen17.batchDiarization === undefined && choices.includes('nemotron'))) supported.push('nemotron');
        if (supported.length) byModel.set(model, supported);
        continue;
      }
      let candidates;
      if (seaModels.has(model)) {
        candidates = sea?.ready === true ? advertised(sea, model).filter(name =>
          name === 'none' || (name === 'nemotron' && config.recordingDiarizers.includes(name))) : [];
      } else if (model === WHISPER_TURBO_ID_MODEL) {
        candidates = turboId?.model === model ? advertised(turboId, model).filter(name =>
          name === 'none' || (name === 'nemotron' && config.recordingDiarizers.includes(name))) : [];
      } else if (model === QWEN_GGUF_MODEL) {
        candidates = q8?.ready === true && q8.model === model && q8.batchDiarization === true ? ['nemotron'] : [];
      } else if (model === QWEN_STT_MODEL || model === QWEN_17B_BATCH_MODEL) {
        candidates = advertised(model === QWEN_17B_BATCH_MODEL ? qwen17 : qwen, model)
          .filter(name => name === 'none' || (name === 'nemotron' && config.recordingDiarizers.includes(name)));
      } else {
        candidates = advertised(whisper, model).filter(name => name !== PYANNOTE_JSWOOK);
        if (model === 'small' && advertised(pyannote, model).includes(PYANNOTE_JSWOOK)) {
          candidates.push(PYANNOTE_JSWOOK);
        }
        candidates = candidates.filter(name => config.recordingDiarizers.includes(name));
      }
      if (candidates.length) byModel.set(model, [...new Set(candidates)]);
    }
    return byModel;
  }

  // One job at a time: the STT worker serializes inference anyway.
  let tail = Promise.resolve();
  const enqueue = job => { tail = tail.then(job).catch(() => {}); };

  const describe = error => error instanceof ServiceError
    ? error.message
    : 'Pemrosesan gagal. Periksa log server.';
  async function notifyResult(item) {
    if (!notify || !item?.ownerId) return;
    const kind = item.status === 'done' ? 'recording_ready' : 'recording_failed';
    try {
      await notify(item.ownerId, { key: `${kind}:${item.id}:${new Date(item.updatedAt).toISOString()}`,
        kind, roomName: item.title, meetingId: item.id });
    } catch (error) {
      console.warn('[RECORDING] Could not notify recording owner:', error.message);
    }
  }
  const fail = (id, error) => {
    console.error('[RECORDING] Processing failed:', { id, message: error.message });
    return uploads.updateUpload(id, { status: 'failed', error: describe(error) }, ['processing'])
      .then(notifyResult)
      .catch(dbError => console.error('[RECORDING] Could not record failure:', dbError.message));
  };

  // ---- Upload handling -----------------------------------------------------
  const upload = multer({
    storage: multer.diskStorage({
      destination: (_req, _file, cb) => mkdir(config.recordingUploadDir, { recursive: true })
        .then(() => cb(null, config.recordingUploadDir), cb),
      filename: (_req, file, cb) => cb(null, `${randomUUID()}${recordingExtension(file.originalname)}`),
    }),
    limits: { fileSize: config.recordingUploadMaxMb * 1024 * 1024, files: 1, fields: 5 },
    fileFilter: (_req, file, cb) => recordingMimeTypes.has(recordingExtension(file.originalname))
      ? cb(null, true)
      : cb(new ServiceError('Hanya file MP3, MP4, dan M4A yang didukung.', 415)),
  });

  const receive = (req, res, next) => upload.single('file')(req, res, error => {
    if (!error) return next();
    if (error instanceof multer.MulterError) {
      const tooLarge = error.code === 'LIMIT_FILE_SIZE';
      error.status = tooLarge ? 413 : 400;
      error.message = tooLarge ? `Ukuran file melebihi batas ${config.recordingUploadMaxMb} MB.` : 'Upload tidak valid.';
    }
    next(error);
  });

  // Runs before multer so rejected requests never write a file to disk.
  function requireActor(req, res, next) {
    if (!config.authEnabled) { req.recordingActor = { id: null, name: null }; return next(); }
    const user = req.auth?.user;
    if (!user) return res.status(401).json({ error: 'Masuk terlebih dahulu.' });
    if (user.isGuest) return res.status(403).json({ error: 'Tamu tidak dapat menggunakan fitur rekaman.' });
    req.recordingActor = { id: user.employeeId, name: user.name };
    next();
  }

  async function findOwned(req, res) {
    const row = await uploads.getUploadRow(req.params.id);
    if (!row || (req.recordingActor.id && row.owner_id !== req.recordingActor.id)) {
      res.status(404).json({ error: 'Rekaman tidak ditemukan.' });
      return null;
    }
    return row;
  }

  async function stageMediaRemoval(filePath) {
    if (!filePath) return null;
    if (storage?.uploads) {
      return storage.uploads.stageMediaRemoval(filePath);
    }
    const directory = resolve(config.recordingUploadDir);
    const source = resolve(filePath);
    if (dirname(source) !== directory || !recordingMimeTypes.has(recordingExtension(source))) {
      throw new ServiceError('Lokasi berkas rekaman berada di luar penyimpanan unggahan.', 409);
    }
    const staged = resolve(directory, `.${randomUUID()}.deleted-upload`);
    try {
      if (!(await lstat(source)).isFile()) {
        throw new ServiceError('Berkas rekaman tidak valid untuk dihapus.', 409);
      }
      await rename(source, staged);
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
    return { restore: () => rename(staged, source), remove: () => rm(staged, { force: true }) };
  }

  const deleteRecording = (id, options) => uploads.deleteUpload(id, { ...options, stageMediaRemoval });
  const changedBeforeProcessing = { ok: false, status: 409, error: 'Status rekaman sudah berubah. Perbarui daftar dan coba lagi.' };

  // ---- Processing ----------------------------------------------------------
  function normalizeResult(result, row) {
    if (!result || typeof result.text !== 'string') throw new ServiceError('Worker mengembalikan hasil yang tidak valid.');
    const requestedDiarizer = row.diarizer || 'none';
    const sttModelUsed = result.sttModelUsed ?? (row.stt_model === QWEN_GGUF_MODEL ? result.model : undefined);
    const diarizerUsed = result.diarizerUsed ?? (row.stt_model === QWEN_GGUF_MODEL ? result.diarizer : undefined);
    if (sttModelUsed !== row.stt_model) throw new ServiceError('Worker tidak mengonfirmasi model transkripsi yang dipilih.', 502);
    if (diarizerUsed !== requestedDiarizer && diarizerUsed !== 'none') {
      throw new ServiceError('Worker tidak mengonfirmasi pemisah pembicara yang dipilih.', 502);
    }
    const diarizationStatus = diarizerUsed !== 'none' ? 'applied'
      : requestedDiarizer === 'none' ? 'not_requested' : 'unavailable';
    const segments = diarizerUsed !== 'none' && Array.isArray(result.segments)
      ? result.segments.map(segment => ({
          text: String(segment?.text ?? '').trim(),
          speaker: String(segment?.speaker ?? '').slice(0, 100),
          start: Number(segment?.start),
          end: Number(segment?.end),
        })).filter(segment => segment.text && segment.speaker && Number.isFinite(segment.start) && Number.isFinite(segment.end))
      : [];
    return { text: result.text.trim(), segments, durationSeconds: Number.isFinite(result.duration) ? result.duration : null,
      sttModelUsed, diarizerUsed, diarizationStatus };
  }

  async function prepareAudioForTranscription(filePath) {
    const extension = recordingExtension(filePath);
    if (extension !== '.mp4' && extension !== '.m4a') {
      return { path: filePath, cleanup: async () => {} };
    }
    const extractedPath = resolve(dirname(filePath), `.${randomUUID()}.audio.mp3`);
    try {
      await extractAudio(filePath, extractedPath);
      const [origInfo, audioInfo] = await Promise.all([
        stat(filePath).catch(() => null),
        stat(extractedPath).catch(() => null),
      ]);
      if (origInfo?.size && audioInfo?.size) {
        console.info('[RECORDING] Extracted MP3 before transcription:', {
          sourceFormat: extension,
          originalBytes: origInfo.size,
          audioBytes: audioInfo.size,
        });
      }
      return {
        path: extractedPath,
        cleanup: () => rm(extractedPath, { force: true }).catch(() => {}),
      };
    } catch {
      await rm(extractedPath, { force: true }).catch(() => {});
      if (extension === '.m4a') {
        throw new ServiceError('Audio M4A tidak dapat dikonversi. Pastikan file dapat diputar atau unggah versi MP3.', 422);
      }
      // Fallback safely to original MP4 if ffmpeg is unavailable or file is a test stub.
      return { path: filePath, cleanup: async () => {} };
    }
  }

  async function transcribeFile(row) {
    const source = storage?.uploads
      ? await storage.uploads.acquireLocalFile(row.file_path)
      : { path: row.file_path, cleanup: async () => {} };
    let media = null;
    try {
      media = await prepareAudioForTranscription(source.path);
      await uploads.updateUpload(row.id, { stage: 'transcribing' });
      if (row.diarizer === PYANNOTE_JSWOOK) {
        const form = new FormData();
        await appendRecording(form, media.path);
        form.append('language', row.language);
        const response = await fetchImpl(`${config.recordingPyannoteUrl.replace(/\/+$/, '')}/audio/transcriptions`, {
          method: 'POST', body: form, headers: { Authorization: `Bearer ${config.recordingPyannoteKey}` },
          signal: AbortSignal.timeout(5 * 60_000),
        }).catch(() => { throw new ServiceError('Worker Pyannote JSWOOK tidak dapat dijangkau.', 502); });
        if (!response.ok) throw await workerError(response);
        const result = await response.json().catch(() => null);
        return normalizeResult(result, row);
      }
      const isQwen = row.stt_model === QWEN_STT_MODEL;
      const isQ8 = row.stt_model === QWEN_GGUF_MODEL;
      const isSea = seaModels.has(row.stt_model);
      const isTurboId = row.stt_model === WHISPER_TURBO_ID_MODEL;
      const isQwen17 = row.stt_model === QWEN_17B_BATCH_MODEL;
    const endpoint = isQwen17 ? config.recordingQwen17Url : isTurboId ? config.recordingTurboIdUrl : isSea ? config.seaBatchSttUrl : isQ8 ? config.qwenQ8BatchUrl : isQwen ? config.qwenSttBaseUrl : config.recordingSttUrl;
      if (!endpoint) throw new ServiceError('Worker untuk model transkripsi ini belum dikonfigurasi.', 503);
      const base = endpoint.replace(/\/+$/, '');
      const sttKey = isQwen17 ? config.recordingQwen17Key : isTurboId ? config.recordingTurboIdKey : isSea ? config.seaBatchSttKey : isQ8 ? config.qwenQ8BatchKey : isQwen ? config.qwenSttKey : config.recordingSttKey;
      const headers = sttKey ? { Authorization: `Bearer ${sttKey}` } : {};
      const form = new FormData();
      // In-memory Blob avoids Node openAsBlob/BlobReader NotReadableError crashes during fetch.
      await appendRecording(form, media.path);
      form.append('model', row.stt_model || config.recordingSttModel);
      form.append('language', row.language);
      const diarizer = isQ8 ? 'nemotron' : row.diarizer;
      const useDiarizer = diarizer && diarizer !== 'none';
      form.append('diarize', String(Boolean(useDiarizer)));
      if (useDiarizer) form.append('diarizer', diarizer);
      const submitResponse = await fetchImpl(`${base}/audio/transcriptions/jobs`,
        { method: 'POST', headers, body: form, signal: AbortSignal.timeout(10 * 60 * 1000) })
        .catch(() => { throw new ServiceError('Worker STT tidak dapat dijangkau. Pastikan worker berjalan.', 502); });
      if (!submitResponse.ok) throw await workerError(submitResponse);
      const submitted = await submitResponse.json().catch(() => null);
      if (typeof submitted?.job_id !== 'string') throw new ServiceError('Worker tidak mengembalikan job_id.');
      await uploads.updateUpload(row.id, { workerJobId: submitted.job_id });

      const deadline = Date.now() + config.recordingMaxProcessMin * 60_000;
      let failures = 0;
      let lastCompleted = -1;
      for (;;) {
        if (Date.now() > deadline) throw new ServiceError('Pemrosesan rekaman melebihi batas waktu.', 504);
        await delay(config.recordingPollMs);
        let job;
        try {
          job = await fetchJson(`${base}/audio/transcriptions/jobs/${submitted.job_id}`, { headers }, 15000, fetchImpl);
          failures = 0;
        } catch (error) {
          if (/HTTP 404/.test(error.message)) throw new ServiceError('Worker kehilangan pekerjaan ini. Coba proses ulang rekaman.');
          if (!error.retryable || ++failures >= 5) throw error;
          continue;
        }
        if (job.status === 'failed') throw new ServiceError(job.error || 'Transkripsi gagal di worker.');
        if (job.status === 'done') {
          if (isQ8 && (job.result?.model !== QWEN_GGUF_MODEL || job.result?.diarizer !== 'nemotron' || job.result?.speaker_scope !== 'recording')) {
            throw new ServiceError('Worker tidak mengembalikan hasil Q8 + Nemotron yang valid.');
          }
          return normalizeResult(job.result, row);
        }
        const { completed, total, elapsedSeconds } = job.progress ?? {};
        if (Number.isSafeInteger(completed) && Number.isSafeInteger(total) && total > 0 &&
            completed > lastCompleted && completed >= 0 && completed <= total &&
            Number.isFinite(elapsedSeconds) && elapsedSeconds >= 0) {
          const remaining = elapsedSeconds / completed * (total - completed);
          const etaSeconds = completed >= 2 && completed < total && elapsedSeconds > 0 &&
            Number.isFinite(remaining) && remaining > 0 ? Math.ceil(remaining) : null;
          await uploads.updateUpload(row.id, { transcriptionProgress: { completed, total, etaSeconds } });
          lastCompleted = completed;
        }
      }
    } finally {
      if (media) await media.cleanup();
      await source.cleanup();
    }
  }

  async function summarizeTranscript(id, title, transcript, llmModel) {
    if (!transcript?.text) throw new ServiceError('Tidak ada ucapan yang terdeteksi pada rekaman ini.', 422);
    await uploads.updateUpload(id, { stage: 'summarizing' });
    const entry = { speakerName: 'Rekaman', text: transcript.text };
    if (transcript.segments?.length) entry.segments = transcript.segments;
    const meeting = { roomName: title, transcripts: [entry], participants: new Map() };
    const summary = {
      ...await summarize(meeting, { ...config, llmModel: llmModel || config.llmModel }, fetchImpl),
      generatedAt: new Date().toISOString(),
    };
    const updated = await uploads.updateUpload(id, {
      summary, provider: summary.provider, status: 'done', stage: null, error: null,
      completedAt: new Date().toISOString(),
    });
    await notifyResult(updated);
  }

  async function processUpload(id) {
    try {
      const row = await uploads.getUploadRow(id);
      if (!row) return;
      const claimed = await uploads.updateUpload(id, { status: 'processing', stage: 'preprocessing', error: null }, ['queued']);
      if (!claimed) return;
      const transcript = await transcribeFile(row);
      await uploads.updateUpload(id, { transcript, durationSeconds: transcript.durationSeconds });
      await summarizeTranscript(id, row.title, transcript, row.llm_model);
    } catch (error) {
      await fail(id, error);
    }
  }

  async function resummarize(id) {
    try {
      const row = await uploads.getUploadRow(id);
      if (!row) return;
      await summarizeTranscript(id, row.title, row.transcript, row.llm_model);
    } catch (error) {
      await fail(id, error);
    }
  }

  const startup = uploads.failInterrupted().catch(error => {
    console.warn('[RECORDING] Startup cleanup skipped:', error.message);
    return [];
  });
  void startup.then(async items => {
    for (const item of items) await notifyResult(item);
  });

  // ---- Routes --------------------------------------------------------------
  app.post('/api/recording-uploads', requireActor, receive, asyncRoute(async (req, res) => {
    const file = req.file;
    if (!file) return res.status(400).json({ error: 'File rekaman (field "file") wajib dikirim.' });
    const discard = () => rm(file.path, { force: true }).catch(() => {});
    try {
      const extension = recordingExtension(file.originalname);
      if (!await matchesRecordingFormat(file.path, extension)) {
        await discard();
        return res.status(415).json({ error: `Isi file tidak cocok dengan format ${extension.slice(1).toUpperCase()}.` });
      }
      const language = req.body?.language || 'id';
      if (!['id', 'en'].includes(language)) {
        await discard();
        return res.status(400).json({ error: 'Bahasa harus id atau en.' });
      }
      const llmModel = String(req.body?.llmModel || config.llmModel).trim();
      if (!config.recordingLlmModels.includes(llmModel)) {
        await discard();
        return res.status(400).json({ error: 'Model ringkasan tidak tersedia.' });
      }
      const capabilities = await recordingCapabilities();
      const sttModel = String(req.body?.sttModel || config.recordingSttModel || '').trim();
      if (seaModels.has(sttModel) && language !== 'id') {
        await discard();
        return res.status(400).json({ error: 'SEA-ASR-ID untuk unggahan hanya mendukung Bahasa Indonesia.' });
      }
      if (sttModel === WHISPER_TURBO_ID_MODEL && language !== 'id') {
        throw new ServiceError('Whisper Turbo ID mendukung Bahasa Indonesia.', 400);
      }
      const supportedDiarizers = capabilities.get(sttModel);
      if (!supportedDiarizers) {
        await discard();
        return res.status(capabilities.size ? 400 : 503).json({ error: 'Model transkripsi tidak tersedia.' });
      }
      const defaultDiarizer = config.qwen17Only && supportedDiarizers.includes('nemotron') ? 'nemotron'
        : supportedDiarizers.includes('none') ? 'none' : supportedDiarizers[0];
      const diarizer = String(req.body?.diarizer || defaultDiarizer).trim();
      if (!supportedDiarizers.includes(diarizer)) {
        await discard();
        return res.status(400).json({ error: 'Pemisah pembicara tidak tersedia untuk model transkripsi ini.' });
      }
      const title = String(req.body?.title || '').trim().slice(0, 255)
        || file.originalname.slice(0, -extension.length).slice(0, 255) || 'Rekaman';
      await startup;
      const uploadId = randomUUID();
      const stored = storage?.uploads
        ? await storage.uploads.storeUploadedFile(uploadId, file.path, extension)
        : { filePath: file.path, cleanupOnFailure: discard };
      try {
        const created = await uploads.createUpload({
          id: uploadId, ownerId: req.recordingActor.id, ownerName: req.recordingActor.name,
          title, originalFilename: file.originalname.slice(0, 255), filePath: stored.filePath,
          fileSize: file.size, llmModel, sttModel, language, diarizer,
        });
        enqueue(() => processUpload(created.id));
        res.status(202).json({ success: true, upload: created });
      } catch (dbErr) {
        await stored.cleanupOnFailure();
        throw dbErr;
      }
    } catch (error) {
      await discard();
      throw error;
    }
  }));

  app.get('/api/recording-uploads', requireActor, asyncRoute(async (req, res) => {
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), 100);
    res.json({ success: true, uploads: await uploads.listUploads(req.recordingActor.id, limit) });
  }));

  app.get('/api/recording-uploads/options', requireActor, asyncRoute(async (_req, res) => {
    const capabilities = await recordingCapabilities();
    const models = [...capabilities.keys()];
    const defaultModel = capabilities.has(config.recordingSttModel) ? config.recordingSttModel : models[0] || '';
    const defaultChoices = capabilities.get(defaultModel) || [];
    const preferred = config.recordingDiarization && defaultChoices.find(d => d !== 'none' && d !== PYANNOTE_JSWOOK);
    const defaultDiarizer = preferred || defaultChoices[0] || 'none';
    res.json({
      success: true,
      llm: { default: config.llmModel, models: config.recordingLlmModels },
      stt: { default: defaultModel, models },
      diarizer: { default: defaultDiarizer, options: [...new Set([...capabilities.values()].flat())],
        byModel: Object.fromEntries(capabilities) },
    });
  }));

  app.get('/api/recording-uploads/:id', requireActor, asyncRoute(async (req, res) => {
    const row = await findOwned(req, res);
    if (row) res.json({ success: true, upload: uploads.toApi(row, { detail: true }) });
  }));

  app.get('/api/recording-uploads/:id/media', requireActor, asyncRoute(async (req, res) => {
    const row = await findOwned(req, res);
    if (!row) return;
    if (storage?.uploads) {
      return storage.uploads.sendMedia(row, req, res);
    }
    if (!row.file_path) return res.status(404).json({ error: 'Berkas audio rekaman tidak ditemukan.' });
    const mime = recordingMimeTypes.get(recordingExtension(row.file_path));
    res.sendFile(resolve(row.file_path), mime ? { headers: { 'Content-Type': mime } } : {});
  }));

  app.post('/api/recording-uploads/:id/summarize', requireActor, asyncRoute(async (req, res) => {
    const row = await findOwned(req, res);
    if (!row) return;
    if (row.status === 'processing' || row.status === 'queued') return res.status(409).json({ error: 'Rekaman sedang diproses.' });
    if (!row.transcript?.text) return res.status(409).json({ error: 'Belum ada transkrip untuk diringkas.' });
    const llmModel = String(req.body?.llmModel || row.llm_model || config.llmModel).trim();
    if (!config.recordingLlmModels.includes(llmModel)) return res.status(400).json({ error: 'Model ringkasan tidak tersedia.' });
    const updated = await uploads.updateUpload(row.id, { status: 'processing', stage: 'summarizing', error: null, llmModel }, ['done', 'failed']);
    if (!updated) return res.status(changedBeforeProcessing.status).json({ error: changedBeforeProcessing.error });
    enqueue(() => resummarize(row.id));
    res.status(202).json({ success: true, upload: { ...updated, transcript: undefined, summary: undefined } });
  }));

  app.delete('/api/recording-uploads/:id', requireActor, asyncRoute(async (req, res) => {
    const outcome = await deleteRecording(req.params.id, { ownerId: req.recordingActor.id });
    if (!outcome.ok) return res.status(outcome.status).json({ error: outcome.error });
    res.json({ success: true, mediaCleanupPending: outcome.mediaCleanupPending });
  }));
  app.post('/api/recording-uploads/:id/retry', requireActor, asyncRoute(async (req, res) => {
    const row = await findOwned(req, res);
    if (!row) return;
    const outcome = await retryUpload(row.id);
    if (!outcome.ok) return res.status(outcome.status).json({ error: outcome.error });
    res.status(202).json({ success: true });
  }));

  async function retryUpload(id) {
    const row = await uploads.getUploadRow(id);
    if (!row) {
      return { ok: false, status: 404, error: 'Rekaman tidak ditemukan.' };
    }
    if (row.status === 'processing' || row.status === 'queued') {
      return { ok: false, status: 409, error: 'Pekerjaan sedang diproses atau dalam antrean.' };
    }
    if (row.status === 'done') {
      return { ok: false, status: 409, error: 'Pekerjaan sudah selesai diproses.' };
    }
    if (row.status !== 'failed') {
      return { ok: false, status: 400, error: 'Hanya pekerjaan dengan status gagal yang dapat dicoba ulang.' };
    }

    const pool = getPool();
    if (pool) {
      const { rows: countRows } = await pool.query(
        "SELECT COUNT(*)::int AS count FROM balicall_admin_audit WHERE target_id = $1 AND action = 'recording.retry'",
        [id],
      ).catch(() => ({ rows: [{ count: 0 }] }));
      if ((countRows[0]?.count ?? 0) >= 5) {
        return {
          ok: false,
          status: 422,
          error: 'Batas maksimum percobaan ulang (5 kali) telah tercapai untuk pekerjaan ini.',
          reason: 'max_retries_exceeded',
        };
      }
    }

    if (row.transcript?.text) {
      const updated = await uploads.updateUpload(row.id, {
        status: 'processing',
        stage: 'summarizing',
        error: null,
      }, ['failed']);
      if (!updated) return changedBeforeProcessing;
      enqueue(() => resummarize(row.id));
      return {
        ok: true,
        message: 'Pemrosesan ulang ringkasan berhasil dimasukkan ke antrean.',
        reason: 'retry_summarize',
        job: updated,
      };
    }

    if (row.file_path) {
      const updated = await uploads.updateUpload(row.id, {
        status: 'queued',
        stage: 'queued',
        error: null,
        workerJobId: null,
        transcriptionProgress: null,
      }, ['failed']);
      if (!updated) return changedBeforeProcessing;
      enqueue(() => processUpload(row.id));
      return {
        ok: true,
        message: 'Pemrosesan ulang transkripsi berhasil dimasukkan ke antrean.',
        reason: 'retry_transcribe',
        job: updated,
      };
    }

    return {
      ok: false,
      status: 422,
      error: 'File audio asli telah dibersihkan dan transkrip belum tersimpan. Rekaman harus diunggah ulang.',
    };
  }

  return { recordingCapabilities, retryUpload, deleteRecording };
}

export function classifyJobError(error) {
  if (!error) return null;
  const lower = String(error).toLowerCase();
  if (/timeout|melebihi batas waktu|timed out/.test(lower)) {
    return { code: 'timeout', label: 'Batas Waktu (Timeout)', severity: 'warning' };
  }
  if (/tidak dapat dijangkau|unreachable|econnrefused|502|503|belum dikonfigurasi/.test(lower)) {
    return { code: 'service_unavailable', label: 'Layanan Worker Offline', severity: 'error' };
  }
  if (/pemisah pembicara|diariz/.test(lower)) {
    return { code: 'diarization_failure', label: 'Kegagalan Diarisasi', severity: 'error' };
  }
  if (/format|ukuran file|tidak didukung|tidak cocok|hanya file|invalid/.test(lower)) {
    return { code: 'invalid_input', label: 'Berkas Tidak Valid', severity: 'warning' };
  }
  if (/penyimpanan|disk|storage|enospc|enoent/.test(lower)) {
    return { code: 'storage_failure', label: 'Kendala Penyimpanan', severity: 'error' };
  }
  if (/dimulai ulang|restart|interrupted/.test(lower)) {
    return { code: 'interrupted', label: 'Terganggu Restart Server', severity: 'warning' };
  }
  if (/transkrip|worker tidak mengonfirmasi|tidak ada ucapan|transcription/.test(lower)) {
    return { code: 'transcription_failure', label: 'Transkripsi Gagal', severity: 'error' };
  }
  return { code: 'unknown', label: 'Kesalahan Sistem Lainnya', severity: 'error' };
}

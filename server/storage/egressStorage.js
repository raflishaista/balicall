import { realpathSync, statSync } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import { basename, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { EncodedFileOutput, EncodedFileType, S3Upload } from 'livekit-server-sdk';
import { ServiceError } from '../providers.js';
import { saveMeetingRecording, getLatestMeetingRecording, listMeetingRecordings } from '../db.js';
import { fromMinioUri, toMinioUri } from './minioClient.js';

function contentTypeForExt(filename = '') {
  const ext = extname(filename).toLowerCase();
  if (ext === '.ogg') return 'audio/ogg';
  if (ext === '.mp3') return 'audio/mpeg';
  return 'video/mp4';
}

function cleanMeetingId(meetingId) {
  const cleanId = String(meetingId || '').replace(/^meeting-/, '');
  return /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(cleanId) ? cleanId : null;
}

export function createEgressStorage(config, { minio }) {
  function timestampSlug(date = new Date()) {
    return date.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  }

  function buildObjectKey(meetingId, livekitRoom, audioOnly) {
    const ext = audioOnly ? 'ogg' : 'mp4';
    if (audioOnly) {
      return `egress/${meetingId}/${livekitRoom}.${ext}`;
    }
    return `egress/${meetingId}/${livekitRoom}-${timestampSlug()}.${ext}`;
  }

  /**
   * Bangun parameter output untuk egressClient.startRoomCompositeEgress().
   * Jika MinIO aktif -> S3Upload (forcePathStyle: true). Jika tidak -> local /out.
   */
  async function buildEgressOutput(meeting, { audioOnly = false } = {}) {
    const ext = audioOnly ? 'ogg' : 'mp4';

    if (minio.enabled) {
      await minio.ensureBucket();
      const objectKey = buildObjectKey(meeting.id, meeting.livekitRoom, audioOnly);
      const file = new EncodedFileOutput({
        fileType: audioOnly ? EncodedFileType.OGG : EncodedFileType.MP4,
        filepath: objectKey,
        output: {
          case: 's3',
          value: new S3Upload({
            accessKey: config.minioAccessKey,
            secret: config.minioSecretKey,
            region: minio.region,
            endpoint: minio.egressEndpoint,
            bucket: minio.bucket,
            forcePathStyle: minio.forcePathStyle,
          }),
        },
      });

      console.info('[EGRESS] Menyiapkan output rekaman ke MinIO.', {
        meetingId: meeting.id,
        room: meeting.livekitRoom,
        bucket: minio.bucket,
        objectKey,
        endpoint: minio.egressEndpoint,
        audioOnly,
      });

      return {
        output: { file },
        storageProvider: 'minio',
        bucket: minio.bucket,
        objectKey,
        filepath: toMinioUri(objectKey),
      };
    }

    const filepath = `/out/${meeting.livekitRoom}.${ext}`;
    return {
      output: {
        file: {
          filepath,
          fileType: audioOnly ? 2 : 1,
        },
      },
      storageProvider: 'local',
      bucket: null,
      objectKey: null,
      filepath,
    };
  }

  /**
   * Catat metadata awal saat rekaman dimulai.
   */
  async function recordStarted(meeting, recording) {
    await saveMeetingRecording({
      egressId: recording.egressId,
      meetingId: meeting.id,
      roomName: meeting.roomName,
      livekitRoom: meeting.livekitRoom,
      storageProvider: recording.storageProvider || (minio.enabled ? 'minio' : 'local'),
      bucket: recording.bucket || (minio.enabled ? minio.bucket : null),
      objectKey: recording.objectKey || fromMinioUri(recording.filepath),
      audioOnly: Boolean(recording.audioOnly),
      status: 'active',
      startedAt: recording.startedAt,
    });
  }

  /**
   * Tangani webhook LiveKit untuk event egress_started / egress_updated / egress_ended.
   */
  async function handleEgressWebhook(event, store) {
    const info = event?.egressInfo;
    if (!info?.egressId) return null;

    const livekitRoom = info.roomName || '';
    const storeMeeting = [...store.meetings.values()].find(
      m => m.livekitRoom === livekitRoom || m.recording?.egressId === info.egressId
    ) || null;

    const meetingId = storeMeeting?.id || cleanMeetingId(livekitRoom);
    if (!meetingId) return null;

    const fileResult = info.fileResults?.[0] || info.file || null;
    const rawFilename = String(fileResult?.filename || '').replace(/^\/+/, '');
    const existingKey = storeMeeting?.recording?.objectKey || fromMinioUri(storeMeeting?.recording?.filepath);
    const objectKey = rawFilename && !rawFilename.startsWith('out/')
      ? rawFilename
      : existingKey || null;

    const storageProvider = storeMeeting?.recording?.storageProvider
      || (minio.enabled && objectKey ? 'minio' : 'local');
    const fileSize = fileResult?.size != null ? Number(fileResult.size) : null;
    // LiveKit FileInfo.duration menggunakan nanodetik
    const rawDuration = fileResult?.duration != null ? Number(fileResult.duration) : null;
    const durationSeconds = rawDuration && Number.isFinite(rawDuration) && rawDuration > 0
      ? Math.round((rawDuration / 1e9) * 100) / 100
      : null;

    const isEnded = event.event === 'egress_ended';
    const failed = Boolean(info.error) || [4, 5, 6].includes(Number(info.status));
    const status = isEnded ? (failed ? 'failed' : 'completed') : 'active';
    const endedAt = isEnded ? new Date().toISOString() : null;

    await saveMeetingRecording({
      egressId: info.egressId,
      meetingId,
      roomName: storeMeeting?.roomName || null,
      livekitRoom,
      storageProvider,
      bucket: storageProvider === 'minio' ? minio.bucket : null,
      objectKey,
      fileSize,
      durationSeconds,
      audioOnly: Boolean(storeMeeting?.recording?.audioOnly || rawFilename.endsWith('.ogg')),
      status,
      error: info.error || null,
      startedAt: storeMeeting?.recording?.startedAt || null,
      endedAt,
    });

    if (storeMeeting && isEnded) {
      store.transact(() => {
        const current = store.get(storeMeeting.id);
        if (!current) return;
        current.recording = {
          ...(current.recording || {}),
          egressId: info.egressId,
          status: failed ? 'failed' : 'completed',
          storageProvider,
          bucket: storageProvider === 'minio' ? minio.bucket : null,
          objectKey: objectKey || current.recording?.objectKey || null,
          filepath: storageProvider === 'minio' && objectKey
            ? toMinioUri(objectKey)
            : (current.recording?.filepath || null),
          fileSize: fileSize || current.recording?.fileSize || null,
          durationSeconds: durationSeconds || current.recording?.durationSeconds || null,
          stoppedAt: current.recording?.stoppedAt || endedAt,
        };
      });
    }

    console.info('[EGRESS] Webhook diproses.', {
      event: event.event,
      egressId: info.egressId,
      meetingId,
      status,
      storageProvider,
      objectKey,
      fileSize,
      durationSeconds,
      error: info.error || null,
    });

    return { meetingId, egressId: info.egressId, status, objectKey, fileSize };
  }

  function findLocalRecording(cleanId, storeMeeting) {
    const names = [...new Set(['mp4', 'ogg'].flatMap(ext => [`meeting-${cleanId}.${ext}`, `${cleanId}.${ext}`]))];
    const recordedName = storeMeeting?.recording?.filepath && !storeMeeting.recording.filepath.startsWith('minio://')
      ? basename(storeMeeting.recording.filepath)
      : null;
    if (recordedName && names.includes(recordedName)) names.unshift(recordedName);

    const roots = [...new Set([config.livekitRecordingsDir, config.qwenBatchRecordingsDir].filter(Boolean))];
    for (const root of roots) {
      let base;
      try { base = realpathSync(root); } catch { continue; }
      for (const name of names) {
        try {
          const filePath = realpathSync(join(base, name));
          const rel = relative(base, filePath);
          if (!rel || rel.startsWith('..') || isAbsolute(rel)) continue;
          const stats = statSync(filePath);
          if (stats.isFile() && stats.size > 0) {
            return {
              hasRecording: true,
              provider: 'local',
              filePath,
              fileName: basename(filePath),
              fileSize: stats.size,
              contentType: contentTypeForExt(filePath),
            };
          }
        } catch {
          // File belum ada atau sedang ditulis oleh Egress
        }
      }
    }
    return { hasRecording: false };
  }

  /**
   * Cari info rekaman rapat (urutan: DB -> MinIO HeadObject -> fallback disk lokal).
   */
  async function getRecordingInfo(meetingId, storeMeeting = null) {
    const cleanId = cleanMeetingId(meetingId);
    if (!cleanId) return { hasRecording: false };

    // 1. Cek metadata di PostgreSQL terlebih dahulu
    const dbRecord = await getLatestMeetingRecording(cleanId);
    if (dbRecord?.storageProvider === 'minio' && dbRecord.objectKey && minio.enabled) {
      try {
        const meta = await minio.headObject(dbRecord.objectKey);
        if (meta && meta.size > 0) {
          return {
            hasRecording: true,
            provider: 'minio',
            bucket: meta.bucket,
            objectKey: meta.key,
            fileName: basename(meta.key),
            fileSize: meta.size,
            contentType: contentTypeForExt(meta.key),
            durationSeconds: dbRecord.durationSeconds,
          };
        }
      } catch (err) {
        console.warn('[EGRESS] Gagal cek objek MinIO dari metadata DB:', {
          meetingId: cleanId,
          objectKey: dbRecord.objectKey,
          message: err.message,
        });
      }
    }

    // 2. Jika MinIO aktif, cek kandidat object key langsung (antisipasi webhook terlambat / tanpa DB)
    if (minio.enabled) {
      const candidates = [
        storeMeeting?.recording?.objectKey,
        fromMinioUri(storeMeeting?.recording?.filepath),
        `egress/${cleanId}/meeting-${cleanId}.mp4`,
        `egress/${cleanId}/meeting-${cleanId}.ogg`,
      ].filter(Boolean);

      for (const key of new Set(candidates)) {
        try {
          const meta = await minio.headObject(key);
          if (meta && meta.size > 0) {
            return {
              hasRecording: true,
              provider: 'minio',
              bucket: meta.bucket,
              objectKey: meta.key,
              fileName: basename(meta.key),
              fileSize: meta.size,
              contentType: contentTypeForExt(meta.key),
            };
          }
        } catch {
          // Lanjut cek kandidat berikutnya
        }
      }
    }

    // 3. Fallback ke disk lokal (kompatibel dengan rekaman lama)
    return findLocalRecording(cleanId, storeMeeting);
  }

  /**
   * Kirim file rekaman rapat ke Express response .
   */
  async function sendDownload(meetingId, storeMeeting, req, res) {
    const requestedEgressId = typeof req.query?.egressId === 'string' ? req.query.egressId.trim() : '';
    let rec = null;
    if (requestedEgressId && minio.enabled) {
      const all = await listMeetingRecordings(cleanMeetingId(meetingId));
      const matched = all.find(item => item.egressId === requestedEgressId);
      if (matched?.storageProvider === 'minio' && matched.objectKey) {
        rec = {
          hasRecording: true,
          provider: 'minio',
          bucket: matched.bucket || minio.bucket,
          objectKey: matched.objectKey,
          fileName: basename(matched.objectKey),
          fileSize: matched.fileSize,
          contentType: contentTypeForExt(matched.objectKey),
        };
      }
    }
    if (!rec) {
      rec = await getRecordingInfo(meetingId, storeMeeting);
    }
  
    if (!rec.hasRecording) {
      return res.status(404).json({ error: 'Berkas rekaman tidak ditemukan untuk rapat ini.' });
    }

    const downloadFileName = rec.fileName || `meeting-${meetingId}.mp4`;
    if (rec.provider === 'minio' && rec.objectKey) {
      return minio.streamToResponse(rec.objectKey, req, res, {
        contentType: rec.contentType,
        filename: downloadFileName,
        inline: false,
      });
    }

    return res.download(rec.filePath, downloadFileName, err => {
      if (err && !res.headersSent) {
        console.warn('[RECORDING] Download error:', err.message);
        res.status(500).json({ error: 'Gagal mengunduh berkas rekaman.' });
      }
    });
  }

  /**
   * Validasi apakah file rekaman sudah siap untuk diproses oleh postMeetingBatch.js.
   */
  async function verifyBatchSource(meeting) {
    const ext = meeting.recording?.audioOnly ? 'ogg' : 'mp4';
    const maxBytes = config.recordingUploadMaxMb * 1024 * 1024;
    const minioKey = meeting.recording?.objectKey
      || fromMinioUri(meeting.recording?.filepath)
      || (minio.enabled ? buildObjectKey(meeting.id, meeting.livekitRoom, Boolean(meeting.recording?.audioOnly)) : null);

    if (minio.enabled && minioKey) {
      const meta = await minio.headObject(minioKey);
      if (meta && meta.size > 0) {
        if (meta.size > maxBytes) {
          throw new ServiceError('Ukuran rekaman tidak valid untuk batch.', 413);
        }
        return { provider: 'minio', objectKey: minioKey, size: meta.size, ext };
      }
    }

    if (!config.qwenBatchRecordingsDir) {
      throw new ServiceError('Berkas rekaman Egress belum ditemukan di penyimpanan.', 409);
    }

    const base = await realpath(resolve(config.qwenBatchRecordingsDir));
    const file = await realpath(resolve(base, `${meeting.livekitRoom}.${ext}`));
    const rel = relative(base, file);
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
      throw new ServiceError('Lokasi rekaman tidak diizinkan.', 400);
    }
    const info = await stat(file);
    if (!info.isFile() || !info.size || info.size > maxBytes) {
      throw new ServiceError('Ukuran rekaman tidak valid untuk batch.', 413);
    }
    return { provider: 'local', filePath: file, size: info.size, ext };
  }

  /**
   * Ambil path file lokal untuk postMeetingBatch.js 
   */
  async function acquireForBatch(meeting) {
    const source = await verifyBatchSource(meeting);
    if (source.provider === 'minio') {
      const tempDir = join(tmpdir(), 'balicall-egress-batch');
      return minio.downloadToTemp(source.objectKey, tempDir, `.${source.ext}`);
    }
    return {
      path: source.filePath,
      size: source.size,
      cleanup: async () => {},
    };
  }

  return {
    buildObjectKey,
    buildEgressOutput,
    recordStarted,
    handleEgressWebhook,
    getRecordingInfo,
    listRecordings: meetingId => listMeetingRecordings(cleanMeetingId(meetingId)),
    sendDownload,
    verifyBatchSource,
    acquireForBatch,
  };
}
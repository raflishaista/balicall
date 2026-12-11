import { lstat, rename, rm } from 'node:fs/promises';
import { dirname, extname, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ServiceError } from '../providers.js';
import { fromMinioUri, isMinioUri, toMinioUri } from './minioClient.js';

const MIME_BY_EXT = new Map([
  ['.mp3', 'audio/mpeg'],
  ['.mp4', 'video/mp4'],
]);

function extensionOf(value = '') {
  return extname(String(value || '')).toLowerCase();
}

export function createUploadStorage(config, { minio }) {
  function buildObjectKey(uploadId, extension) {
    const safeExt = extension.startsWith('.') ? extension.toLowerCase() : `.${extension.toLowerCase()}`;
    return `uploads/${uploadId}${safeExt}`;
  }

  /**
   * Simpan file hasil upload multer ke MinIO (jika aktif) lalu bersihkan file lokal sementara.
   * Jika MinIO tidak aktif, biarkan tetap menggunakan localPath seperti biasa.
   */
  async function storeUploadedFile(uploadId, localPath, extension) {
    if (!minio.enabled) {
      return {
        provider: 'local',
        filePath: localPath,
        cleanupOnFailure: () => rm(localPath, { force: true }).catch(() => {}),
      };
    }

    const key = buildObjectKey(uploadId, extension);
    const contentType = MIME_BY_EXT.get(extension.toLowerCase()) || 'application/octet-stream';
    await minio.putFile(key, localPath, contentType);
    await rm(localPath, { force: true }).catch(() => {});

    return {
      provider: 'minio',
      key,
      filePath: toMinioUri(key),
      cleanupOnFailure: () => minio.deleteObject(key).catch(() => {}),
    };
  }

  /**
   * Siapkan path lokal untuk proses ffmpeg/STT worker.
   * Jika tersimpan di MinIO -> unduh ke temp lokal & kembalikan fungsi cleanup().
   */
  async function acquireLocalFile(storedPath) {
    if (!storedPath) {
      throw new ServiceError('Berkas rekaman tidak ditemukan.', 404);
    }

    if (isMinioUri(storedPath)) {
      const key = fromMinioUri(storedPath);
      if (!key) throw new ServiceError('Lokasi berkas MinIO tidak valid.', 400);
      const ext = extensionOf(key) || '.mp4';
      const tempDir = join(tmpdir(), 'balicall-upload-worker');
      return minio.downloadToTemp(key, tempDir, ext);
    }

    return {
      path: storedPath,
      cleanup: async () => {},
    };
  }

  /**
   * Kirim media untuk playback di browser/mobile (mendukung HTTP Range 206).
   */
  async function sendMedia(row, req, res) {
    if (!row?.file_path) {
      return res.status(404).json({ error: 'Berkas audio rekaman tidak ditemukan.' });
    }

    if (isMinioUri(row.file_path)) {
      const key = fromMinioUri(row.file_path);
      if (!key) return res.status(404).json({ error: 'Berkas audio rekaman tidak ditemukan.' });
      const contentType = MIME_BY_EXT.get(extensionOf(key)) || 'application/octet-stream';
      return minio.streamToResponse(key, req, res, {
        contentType,
        filename: row.original_filename || undefined,
        inline: true,
      });
    }

    return res.sendFile(resolve(row.file_path));
  }

  /**
   * Hapus file langsung (dipakai saat pemrosesan gagal).
   */
  async function removeStoredMedia(storedPath) {
    if (!storedPath) return;
    if (isMinioUri(storedPath)) {
      const key = fromMinioUri(storedPath);
      if (key) await minio.deleteObject(key);
      return;
    }
    await rm(storedPath, { force: true });
  }

  /**
   * Penghapusan aman terintegrasi transaksi DB (recordingStore.deleteUpload).
   * Untuk MinIO, objek hanya dihapus setelah transaksi DB berhasil COMMIT.
   */
  async function stageMediaRemoval(storedPath) {
    if (!storedPath) return null;

    if (isMinioUri(storedPath)) {
      const key = fromMinioUri(storedPath);
      if (!key) return null;
      return {
        restore: async () => {},
        remove: () => minio.deleteObject(key),
      };
    }

    const directory = resolve(config.recordingUploadDir);
    const source = resolve(storedPath);
    if (dirname(source) !== directory || !MIME_BY_EXT.has(extensionOf(source))) {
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
    return {
      restore: () => rename(staged, source),
      remove: () => rm(staged, { force: true }),
    };
  }

  return {
    buildObjectKey,
    storeUploadedFile,
    acquireLocalFile,
    sendMedia,
    removeStoredMedia,
    stageMediaRemoval,
  };
}
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import {
  S3Client,
  HeadBucketCommand,
  CreateBucketCommand,
  PutObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  DeleteObjectCommand,
} from '@aws-sdk/client-s3';

export const MINIO_URI_PREFIX = 'minio://';

export function isMinioUri(value) {
  return typeof value === 'string' && value.startsWith(MINIO_URI_PREFIX);
}

export function toMinioUri(key) {
  const cleanKey = String(key || '').replace(/^\/+/, '');
  return `${MINIO_URI_PREFIX}${cleanKey}`;
}

export function fromMinioUri(uri) {
  if (!isMinioUri(uri)) return null;
  return uri.slice(MINIO_URI_PREFIX.length).replace(/^\/+/, '') || null;
}

export function isNotFoundError(error) {
  return Boolean(
    error?.name === 'NotFound' ||
    error?.name === 'NoSuchKey' ||
    error?.name === 'NoSuchBucket' ||
    error?.Code === 'NoSuchKey' ||
    error?.Code === 'NotFound' ||
    error?.$metadata?.httpStatusCode === 404
  );
}

function isInvalidRangeError(error) {
  return Boolean(
    error?.name === 'InvalidRange' ||
    error?.Code === 'InvalidRange' ||
    error?.$metadata?.httpStatusCode === 416
  );
}

function sanitizeFilename(name, fallback = 'recording') {
  const cleaned = String(name || fallback)
    .replace(/[\r\n"\\/]/g, '_')
    .trim();
  return cleaned || fallback;
}

export function createMinioClient(config, { s3Client } = {}) {
  const enabled = Boolean(config.minioEndpoint);
  const bucket = config.minioBucket || 'recordings';
  const region = config.minioRegion || 'us-east-1';
  const forcePathStyle = config.minioForcePathStyle !== false;

  const client = s3Client || (enabled
    ? new S3Client({
        endpoint: config.minioEndpoint,
        region,
        forcePathStyle,
        credentials: {
          accessKeyId: config.minioAccessKey,
          secretAccessKey: config.minioSecretKey,
        },
      })
    : null);

  let bucketReadyPromise = null;

  async function ensureBucket() {
    if (!enabled || !client) return false;
    if (bucketReadyPromise) return bucketReadyPromise;

    bucketReadyPromise = (async () => {
      try {
        await client.send(new HeadBucketCommand({ Bucket: bucket }));
        return true;
      } catch (error) {
        if (!isNotFoundError(error)) {
          bucketReadyPromise = null;
          throw error;
        }
        await client.send(new CreateBucketCommand({ Bucket: bucket }));
        console.info('[STORAGE] Bucket MinIO dibuat.', { bucket, endpoint: config.minioEndpoint });
        return true;
      }
    })().catch(error => {
      bucketReadyPromise = null;
      throw error;
    });

    return bucketReadyPromise;
  }

  async function headObject(key) {
    if (!enabled || !client) return null;
    try {
      const response = await client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
      return {
        exists: true,
        key,
        bucket,
        size: Number(response.ContentLength || 0),
        contentType: response.ContentType || 'application/octet-stream',
        etag: response.ETag || null,
        lastModified: response.LastModified ? response.LastModified.toISOString() : null,
      };
    } catch (error) {
      if (isNotFoundError(error)) return null;
      throw error;
    }
  }

  async function putFile(key, localPath, contentType = 'application/octet-stream') {
    if (!enabled || !client) {
      throw new Error('MinIO belum dikonfigurasi.');
    }
    const startedAt = Date.now();
    await ensureBucket();
    const info = await stat(localPath);

    await client.send(new PutObjectCommand({
      Bucket: bucket,
      Key: key,
      Body: createReadStream(localPath),
      ContentLength: info.size,
      ContentType: contentType,
    }));

    console.info('[STORAGE] File berhasil diunggah ke MinIO.', {
      bucket,
      key,
      sizeBytes: info.size,
      durationMs: Date.now() - startedAt,
    });

    return {
      bucket,
      key,
      uri: toMinioUri(key),
      size: info.size,
      contentType,
    };
  }

  async function downloadToTemp(key, tempDir, extension = '.bin') {
    if (!enabled || !client) {
      throw new Error('MinIO belum dikonfigurasi.');
    }
    const startedAt = Date.now();
    await mkdir(tempDir, { recursive: true });
    const safeExt = extension.startsWith('.') ? extension : `.${extension}`;
    const destPath = join(tempDir, `.minio-${randomUUID()}${safeExt}`);

    try {
      const response = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
      if (!response.Body) {
        throw new Error('Objek MinIO kosong.');
      }
      await pipeline(response.Body, createWriteStream(destPath));
      const info = await stat(destPath);
      console.info('[STORAGE] File diunduh sementara dari MinIO.', {
        bucket,
        key,
        sizeBytes: info.size,
        durationMs: Date.now() - startedAt,
      });
      return {
        path: destPath,
        size: info.size,
        cleanup: () => rm(destPath, { force: true }).catch(() => {}),
      };
    } catch (error) {
      await rm(destPath, { force: true }).catch(() => {});
      throw error;
    }
  }

  async function deleteObject(key) {
    if (!enabled || !client) return false;
    try {
      await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
      console.info('[STORAGE] Objek dihapus dari MinIO.', { bucket, key });
      return true;
    } catch (error) {
      if (isNotFoundError(error)) return false;
      throw error;
    }
  }

  /**
   * Stream objek dari MinIO langsung ke Express response (mendukung HTTP Range 206 untuk seek audio/video).
   */
  async function streamToResponse(key, req, res, { contentType, filename, inline = true } = {}) {
    if (!enabled || !client) {
      return res.status(503).json({ error: 'Layanan penyimpanan MinIO belum aktif.' });
    }
    const range = typeof req.headers?.range === 'string' ? req.headers.range : undefined;

    try {
      const response = await client.send(new GetObjectCommand({
        Bucket: bucket,
        Key: key,
        ...(range ? { Range: range } : {}),
      }));

      const resolvedType = contentType || response.ContentType || 'application/octet-stream';
      res.setHeader('Content-Type', resolvedType);
      res.setHeader('Accept-Ranges', 'bytes');

      if (response.ContentLength !== undefined) {
        res.setHeader('Content-Length', String(response.ContentLength));
      }
      if (response.ContentRange) {
        res.setHeader('Content-Range', response.ContentRange);
      }
      if (filename) {
        const disposition = inline ? 'inline' : 'attachment';
        res.setHeader('Content-Disposition', `${disposition}; filename="${sanitizeFilename(filename)}"`);
      }

      res.status(range && response.ContentRange ? 206 : 200);

      const bodyStream = response.Body;
      if (!bodyStream) {
        return res.end();
      }

      res.on('close', () => {
        if (!res.writableEnded) bodyStream.destroy?.();
      });

      bodyStream.on('error', err => {
        console.warn('[STORAGE] Stream error saat mengirim objek MinIO:', {
          bucket,
          key,
          message: err.message,
        });
        if (!res.headersSent) {
          res.status(502).json({ error: 'Gagal mengalirkan berkas dari penyimpanan.' });
        } else {
          res.end();
        }
      });

      bodyStream.pipe(res);
    } catch (error) {
      if (isNotFoundError(error)) {
        return res.status(404).json({ error: 'Berkas tidak ditemukan di penyimpanan.' });
      }
      if (isInvalidRangeError(error)) {
        return res.status(416).end();
      }
      console.error('[STORAGE] Gagal mengambil objek dari MinIO:', {
        bucket,
        key,
        message: error.message,
      });
      if (!res.headersSent) {
        return res.status(502).json({ error: 'Gagal mengakses penyimpanan berkas.' });
      }
    }
  }

  async function healthCheck() {
    if (!enabled) {
      return { enabled: false, provider: 'local', ready: true, bucket: null };
    }
    try {
      await ensureBucket();
      return {
        enabled: true,
        provider: 'minio',
        ready: true,
        bucket,
        endpoint: config.minioEndpoint,
      };
    } catch (error) {
      return {
        enabled: true,
        provider: 'minio',
        ready: false,
        bucket,
        endpoint: config.minioEndpoint,
        error: error.message,
      };
    }
  }

  return {
    enabled,
    provider: enabled ? 'minio' : 'local',
    bucket,
    region,
    endpoint: config.minioEndpoint || '',
    egressEndpoint: config.minioEgressEndpoint || '',
    forcePathStyle,
    ensureBucket,
    headObject,
    putFile,
    downloadToTemp,
    deleteObject,
    streamToResponse,
    healthCheck,
  };
}
import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { loadConfig } from '../config.js';
import { MeetingStore } from '../meetingStore.js';
import { createStorage, isMinioUri } from '../storage/index.js';

function createFakeS3() {
  const buckets = new Set();
  const objects = new Map();

  async function readBody(body) {
    if (Buffer.isBuffer(body)) return body;
    if (typeof body === 'string') return Buffer.from(body);
    const chunks = [];
    for await (const chunk of body) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    return Buffer.concat(chunks);
  }

  return {
    buckets,
    objects,
    async send(command) {
      const name = command.constructor.name;
      const input = command.input || {};
      const key = `${input.Bucket}/${input.Key}`;

      if (name === 'HeadBucketCommand') {
        if (!buckets.has(input.Bucket)) {
          throw Object.assign(new Error('NotFound'), { name: 'NotFound', $metadata: { httpStatusCode: 404 } });
        }
        return {};
      }
      if (name === 'CreateBucketCommand') {
        buckets.add(input.Bucket);
        return {};
      }
      if (name === 'PutObjectCommand') {
        if (!buckets.has(input.Bucket)) {
          throw Object.assign(new Error('NoSuchBucket'), { name: 'NoSuchBucket', $metadata: { httpStatusCode: 404 } });
        }
        const data = await readBody(input.Body);
        objects.set(key, {
          data,
          contentType: input.ContentType || 'application/octet-stream',
          lastModified: new Date(),
        });
        return { ETag: '"fake-etag"' };
      }
      if (name === 'HeadObjectCommand') {
        const entry = objects.get(key);
        if (!entry) {
          throw Object.assign(new Error('NotFound'), { name: 'NotFound', $metadata: { httpStatusCode: 404 } });
        }
        return {
          ContentLength: entry.data.length,
          ContentType: entry.contentType,
          ETag: '"fake-etag"',
          LastModified: entry.lastModified,
        };
      }
      if (name === 'GetObjectCommand') {
        const entry = objects.get(key);
        if (!entry) {
          throw Object.assign(new Error('NoSuchKey'), { name: 'NoSuchKey', $metadata: { httpStatusCode: 404 } });
        }
        let slice = entry.data;
        let contentRange;
        if (input.Range) {
          const match = /^bytes=(\d+)-(\d*)$/.exec(input.Range);
          if (!match) {
            throw Object.assign(new Error('InvalidRange'), { name: 'InvalidRange', $metadata: { httpStatusCode: 416 } });
          }
          const start = Number(match[1]);
          const end = match[2] ? Math.min(Number(match[2]), entry.data.length - 1) : entry.data.length - 1;
          if (start > end || start >= entry.data.length) {
            throw Object.assign(new Error('InvalidRange'), { name: 'InvalidRange', $metadata: { httpStatusCode: 416 } });
          }
          slice = entry.data.subarray(start, end + 1);
          contentRange = `bytes ${start}-${end}/${entry.data.length}`;
        }
        return {
          Body: Readable.from([slice]),
          ContentLength: slice.length,
          ContentType: entry.contentType,
          ...(contentRange ? { ContentRange: contentRange } : {}),
        };
      }
      if (name === 'DeleteObjectCommand') {
        objects.delete(key);
        return {};
      }
      throw new Error(`Unsupported fake S3 command: ${name}`);
    },
  };
}

function minioConfig(extra = {}) {
  return loadConfig({
    MINIO_ENDPOINT: 'http://127.0.0.1:9000',
    MINIO_EGRESS_ENDPOINT: 'http://minio:9000',
    MINIO_ACCESS_KEY: 'test-access',
    MINIO_SECRET_KEY: 'test-secret',
    MINIO_BUCKET: 'recordings',
    ...extra,
  });
}

test('storage falls back to local mode when MINIO_ENDPOINT is empty', async () => {
  const config = loadConfig({});
  const storage = createStorage(config);
  assert.equal(storage.enabled, false);
  assert.equal(storage.provider, 'local');

  const health = await storage.healthCheck();
  assert.equal(health.provider, 'local');
  assert.equal(health.ready, true);

  const built = await storage.egress.buildEgressOutput(
    { id: 'abc-1', livekitRoom: 'meeting-abc-1' },
    { audioOnly: false }
  );
  assert.equal(built.storageProvider, 'local');
  assert.equal(built.filepath, '/out/meeting-abc-1.mp4');
  assert.equal(built.output.file.fileType, 1);
});

test('egressStorage builds S3Upload with forcePathStyle, handles webhook, downloads, and prepares batch temp file', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'balicall-storage-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const fakeS3 = createFakeS3();
  const config = minioConfig({ MEETING_DATA_FILE: join(dir, 'meetings.json') });
  const storage = createStorage(config, { s3Client: fakeS3 });
  const store = new MeetingStore(config.dataFile);
  const session = store.join('Sprint Review', { employeeId: 'host-1', employeeName: 'Host', department: 'IT' });
  const meeting = store.get(session.id);

  // 1. buildEgressOutput auto-creates bucket and returns S3Upload config
  const built = await storage.egress.buildEgressOutput(meeting, { audioOnly: false });
  assert.equal(fakeS3.buckets.has('recordings'), true);
  assert.equal(built.storageProvider, 'minio');
  assert.equal(built.bucket, 'recordings');
  assert.match(built.objectKey, new RegExp(`^egress/${meeting.id}/${meeting.livekitRoom}-\\d{8}T\\d{6}Z\\.mp4$`));
  assert.equal(built.output.file.output.case, 's3');
  assert.equal(built.output.file.output.value.endpoint, 'http://minio:9000');
  assert.equal(built.output.file.output.value.forcePathStyle, true);

  store.transact(() => {
    meeting.recording = {
      egressId: 'EG-minio-1',
      audioOnly: false,
      status: 'active',
      startedAt: new Date().toISOString(),
      filepath: built.filepath,
      storageProvider: built.storageProvider,
      bucket: built.bucket,
      objectKey: built.objectKey,
    };
  });

  // 2. Simulate Egress uploading the MP4 to MinIO
  const mp4Content = Buffer.from('0123456789fake-mp4-stream-payload');
  fakeS3.objects.set(`recordings/${built.objectKey}`, {
    data: mp4Content,
    contentType: 'video/mp4',
    lastModified: new Date(),
  });

  // 3. Simulate LiveKit egress_ended webhook
  const webhookResult = await storage.egress.handleEgressWebhook({
    event: 'egress_ended',
    egressInfo: {
      egressId: 'EG-minio-1',
      roomName: meeting.livekitRoom,
      status: 3,
      fileResults: [{
        filename: built.objectKey,
        size: mp4Content.length,
        duration: 12_500_000_000, // 12.5 seconds in nanoseconds
      }],
    },
  }, store);

  assert.equal(webhookResult.status, 'completed');
  assert.equal(webhookResult.fileSize, mp4Content.length);
  assert.equal(store.get(meeting.id).recording.durationSeconds, 12.5);

  // 4. getRecordingInfo finds the recording in MinIO
  const info = await storage.egress.getRecordingInfo(meeting.id, store.get(meeting.id));
  assert.equal(info.hasRecording, true);
  assert.equal(info.provider, 'minio');
  assert.equal(info.fileSize, mp4Content.length);

  // 5. acquireForBatch downloads to temp file and cleans up afterward
  const batchMedia = await storage.egress.acquireForBatch(store.get(meeting.id));
  assert.equal(existsSync(batchMedia.path), true);
  assert.deepEqual(readFileSync(batchMedia.path), mp4Content);
  await batchMedia.cleanup();
  assert.equal(existsSync(batchMedia.path), false);
});

test('uploadStorage uploads to MinIO, streams HTTP 206 Range, and deletes cleanly on commit', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'balicall-upload-storage-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const fakeS3 = createFakeS3();
  const config = minioConfig({ RECORDING_UPLOAD_DIR: dir });
  const storage = createStorage(config, { s3Client: fakeS3 });

  const localUpload = join(dir, 'sample.mp3');
  const payload = Buffer.from('ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789');
  writeFileSync(localUpload, payload);

  // 1. Store uploaded file -> moves to MinIO and deletes local temp
  const stored = await storage.uploads.storeUploadedFile('upload-123', localUpload, '.mp3');
  assert.equal(stored.provider, 'minio');
  assert.equal(isMinioUri(stored.filePath), true);
  assert.equal(stored.filePath, 'minio://uploads/upload-123.mp3');
  assert.equal(existsSync(localUpload), false);

  // 2. Test HTTP Range streaming (206 Partial Content) through Express
  const app = express();
  app.get('/media', async (req, res) => {
    await storage.uploads.sendMedia(
      { file_path: stored.filePath, original_filename: 'rapat.mp3' },
      req,
      res
    );
  });
  const server = await new Promise(resolve => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  t.after(() => server.close());
  const { port } = server.address();

  const partial = await fetch(`http://127.0.0.1:${port}/media`, {
    headers: { Range: 'bytes=0-9' },
  });
  assert.equal(partial.status, 206);
  assert.equal(partial.headers.get('content-range'), `bytes 0-9/${payload.length}`);
  assert.equal(await partial.text(), 'ABCDEFGHIJ');

  // 3. Staged deletion: object stays in MinIO until remove() is called after DB COMMIT
  const staged = await storage.uploads.stageMediaRemoval(stored.filePath);
  assert.equal(fakeS3.objects.has('recordings/uploads/upload-123.mp3'), true);
  await staged.remove();
  assert.equal(fakeS3.objects.has('recordings/uploads/upload-123.mp3'), false);
});
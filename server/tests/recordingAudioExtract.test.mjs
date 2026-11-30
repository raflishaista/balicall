import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import express from 'express';
import { PGlite } from '@electric-sql/pglite';
import pg from 'pg';

process.env.DATABASE_URL = '';
const database = new PGlite();
const query = (sql, params) => params?.length ? database.query(sql, params)
  : database.exec(sql).then(results => results.at(-1));
const original = Object.getOwnPropertyDescriptor(pg, 'Pool');
Object.defineProperty(pg, 'Pool', { configurable: true, value: class {
  on() {}
  query(sql, params) { return query(sql, params); }
  async connect() { return { query, release() {} }; }
} });
const { initDb } = await import('../db.js');
const { attachRecordingUploads } = await import('../recordingUploads.js');
const { loadConfig } = await import('../config.js');
Object.defineProperty(pg, 'Pool', original);

test('MP4 uploads extract audio-only MP3 before worker submission and clean up temp files', async t => {
  t.after(() => database.close());
  assert.equal(await initDb('postgresql://synthetic/in-memory'), true);

  const dir = mkdtempSync(join(tmpdir(), 'balicall-audio-extract-'));
  const uploadDir = join(dir, 'uploads');
  const forwarded = [];
  let shouldExtractFail = false;

  const config = {
    ...loadConfig({
      AUTH_ENABLED: 'false',
      LLM_PROVIDER: 'demo',
      RECORDING_STT_URL: 'http://synthetic-worker/v1',
      RECORDING_STT_MODEL: 'small',
      RECORDING_STT_MODELS: 'small',
      RECORDING_DIARIZERS: 'none',
    }),
    recordingUploadDir: uploadDir,
    recordingPollMs: 1,
  };

  const app = express();
  app.use(express.json());
  attachRecordingUploads(app, config, {
    extractAudio: async (_src, dest) => {
      if (shouldExtractFail) throw new Error('ffmpeg unavailable');
      writeFileSync(dest, Buffer.from([0xff, 0xfb, 0x90, 0x64]));
    },
    fetchImpl: async (url, options) => {
      if (url === 'http://synthetic-worker/health') {
        return Response.json({ recordingModels: [{ model: 'small', diarizers: ['none'] }] });
      }
      if (url.endsWith('/audio/transcriptions/jobs')) {
        const file = options.body.get('file');
        forwarded.push({ name: file.name, type: file.type });
        return Response.json({ job_id: 'extract-job' });
      }
      assert.ok(url.endsWith('/audio/transcriptions/jobs/extract-job'));
      return Response.json({
        status: 'done',
        result: { text: 'Halo audio only', duration: 3, sttModelUsed: 'small', diarizerUsed: 'none', segments: [] },
      });
    },
  });

  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}/api/recording-uploads`;
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  });

  async function uploadAndWait(title) {
    const form = new FormData();
    form.append('title', title);
    form.append('language', 'id');
    form.append('sttModel', 'small');
    form.append('diarizer', 'none');
    form.append('file', new Blob([Buffer.from('0000ftypSynthetic MP4 video+audio')]), `${title}.mp4`);
    const res = await fetch(base, { method: 'POST', body: form });
    assert.equal(res.status, 202);
    const { upload } = await res.json();
    for (let i = 0; i < 100; i++) {
      const current = (await (await fetch(`${base}/${upload.id}`)).json()).upload;
      if (['done', 'failed'].includes(current.status)) return current;
      await delay(15);
    }
    throw new Error('Upload timed out');
  }

  // 1. Extraction succeeds -> worker receives audio-only recording.mp3, temp file is cleaned up
  const extractedJob = await uploadAndWait('With Extractor');
  assert.equal(extractedJob.status, 'done');
  assert.equal(forwarded[0].name, 'recording.mp3');
  assert.equal(forwarded[0].type, 'audio/mpeg');
  const filesAfter1 = readdirSync(uploadDir);
  assert.equal(filesAfter1.some(f => f.endsWith('.audio.mp3')), false);
  assert.equal(filesAfter1.filter(f => f.endsWith('.mp4')).length, 1);

  // 2. Extraction fails -> falls back safely to recording.mp4
  shouldExtractFail = true;
  const fallbackJob = await uploadAndWait('Fallback MP4');
  assert.equal(fallbackJob.status, 'done');
  assert.equal(forwarded[1].name, 'recording.mp4');
  assert.equal(forwarded[1].type, 'video/mp4');
  assert.equal(readdirSync(uploadDir).some(f => f.endsWith('.audio.mp3')), false);
});

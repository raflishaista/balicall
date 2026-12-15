#!/usr/bin/env node
/**
 * BaliCall Enterprise & Active GPU AI Benchmark Suite (Paket B + Paket C)
 * - Inventory & Binding Check (All AI workers)
 * - Paket B1: Active GPU AI Stress & CUDA OOM Probe (1 -> 2 -> 4 concurrent + mixed collision)
 * - Paket B2: Combined Production Peak (5 Rooms + 5 Egress Recordings + Active GPU AI simultaneously)
 * - Paket C1: Nginx HTTPS Proxy Load Test (HTTP 206 Range 5->40 streams + /api/health concurrency)
 * - Paket C2: Automated Enterprise Production-Readiness Audit
 */

import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile, writeFile, unlink } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import os from 'node:os';
import dotenv from 'dotenv';
import pg from 'pg';
import { S3Client, PutObjectCommand, ListObjectsV2Command, DeleteObjectsCommand } from '@aws-sdk/client-s3';

const execFileAsync = promisify(execFile);
const __dir = dirname(fileURLToPath(import.meta.url));
const SERVER_DIR = join(__dir, '..');
const REPO_DIR = join(SERVER_DIR, '..');
const outArg = process.argv.find((a) => a.startsWith('--out='))?.split('=')[1];
const onlyArg = process.argv.find((a) => a.startsWith('--only='))?.split('=')[1];
const onlySet = onlyArg ? new Set(onlyArg.split(',').map((s) => s.trim().toLowerCase())) : null;
const shouldRun = (k) => !onlySet || onlySet.has(k);
const B2_ROOMS = Number(process.argv.find((a) => a.startsWith('--rooms='))?.split('=')[1] || 5);
const SOAK_MINUTES = Number(process.argv.find((a) => a.startsWith('--minutes='))?.split('=')[1] || 15);
const OUT_PATH = join(__dir, outArg || 'benchmark-results-pc-ai-gpu.json');

dotenv.config({ path: join(SERVER_DIR, '.env') });

const API_DIRECT = `http://127.0.0.1:${process.env.PORT || 3001}`;
const API_HTTPS = process.env.BENCH_HTTPS_BASE || 'https://10.0.11.59';
const DOCKER_NETWORK = process.env.BENCH_DOCKER_NETWORK || 'livekit_livekit';
const LK_DOCKER_URL = process.env.BENCH_LK_DOCKER_URL || 'http://livekit:7880';

async function loadQwen17Key() {
  const keyFile = process.env.RECORDING_QWEN_17B_KEY_FILE;
  if (keyFile && existsSync(keyFile)) {
    const k = (await readFile(keyFile, 'utf8')).trim();
    if (k) return k;
  }
  return process.env.RECORDING_QWEN_17B_API_KEY || process.env.QWEN_STT_API_KEY || '';
}

async function sampleDiskIo() {
  const r = await sh('iostat', ['-dxm', '1', '2'], 6000);
  if (!r.ok || !r.stdout) return null;
  const blocks = r.stdout.split(/\n(?=Device)/);
  const lines = (blocks[blocks.length - 1] || '').split('\n').map((l) => l.trim()).filter(Boolean);
  const hdr = lines[0]?.split(/\s+/) || [];
  const iRead = hdr.findIndex((h) => /rMB\/s/i.test(h));
  const iWrite = hdr.findIndex((h) => /wMB\/s/i.test(h));
  const iUtil = hdr.findIndex((h) => /%util/i.test(h));
  let peakUtil = 0, readMBs = 0, writeMBs = 0;
  for (const line of lines.slice(1)) {
    const cols = line.split(/\s+/);
    if (!/^(nvme|sd|vd|md)/i.test(cols[0])) continue;
    if (iRead >= 0) readMBs += parseFloat(cols[iRead]) || 0;
    if (iWrite >= 0) writeMBs += parseFloat(cols[iWrite]) || 0;
    if (iUtil >= 0) peakUtil = Math.max(peakUtil, parseFloat(cols[iUtil]) || 0);
  }
  return { readMBs: round(readMBs, 2), writeMBs: round(writeMBs, 2), peakUtilPct: round(peakUtil, 1) };
}
const LK_API_KEY = process.env.LIVEKIT_API_KEY || 'devkey';
const LK_API_SECRET = process.env.LIVEKIT_API_SECRET || 'secret';
const LK_CLI_IMAGE = 'livekit/livekit-cli:latest';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const round = (n, d = 2) => (Number.isFinite(n) ? Number(n.toFixed(d)) : null);
const percentile = (arr, p) => {
  if (!arr.length) return null;
  const s = [...arr].sort((a, b) => a - b);
  return round(s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)], 1);
};

async function sh(cmd, args, timeout = 15000) {
  try {
    const { stdout, stderr } = await execFileAsync(cmd, args, { timeout, maxBuffer: 10 * 1024 * 1024 });
    return { ok: true, stdout: stdout.trim(), stderr: stderr.trim() };
  } catch (e) {
    return { ok: false, stdout: (e.stdout || '').trim(), stderr: (e.stderr || e.message || '').trim() };
  }
}

async function sampleGpu() {
  const r = await sh('nvidia-smi', [
    '--query-gpu=utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw',
    '--format=csv,noheader,nounits',
  ], 5000);
  if (!r.ok || !r.stdout) return null;
  const [util, used, total, temp, power] = r.stdout.split('\n')[0].split(',').map((v) => parseFloat(v.trim()));
  return {
    utilPct: util,
    vramUsedMiB: used,
    vramTotalMiB: total,
    vramFreeMiB: round(total - used, 0),
    vramPct: round((used / total) * 100, 1),
    tempC: temp,
    powerW: power,
  };
}

function startGpuMonitor(intervalMs = 300) {
  const samples = [];
  let active = true;
  const timer = (async () => {
    while (active) {
      const s = await sampleGpu();
      if (s) samples.push(s);
      await sleep(intervalMs);
    }
  })();
  return {
    async stop() {
      active = false;
      await timer;
      if (!samples.length) return null;
      return {
        samples: samples.length,
        avgUtilPct: round(samples.reduce((a, b) => a + b.utilPct, 0) / samples.length, 1),
        peakUtilPct: Math.max(...samples.map((s) => s.utilPct)),
        baseVramMiB: samples[0].vramUsedMiB,
        peakVramMiB: Math.max(...samples.map((s) => s.vramUsedMiB)),
        vramTotalMiB: samples[0].vramTotalMiB,
        minFreeVramMiB: Math.min(...samples.map((s) => s.vramFreeMiB)),
        peakTempC: Math.max(...samples.map((s) => s.tempC)),
        peakPowerW: Math.max(...samples.map((s) => s.powerW)),
      };
    },
  };
}

async function sampleDockerStats(names) {
  const r = await sh('docker', ['stats', '--no-stream', '--format', '{{.Name}}|{{.CPUPerc}}|{{.MemUsage}}', ...names], 8000);
  const out = {};
  if (!r.ok) return out;
  for (const line of r.stdout.split('\n').filter(Boolean)) {
    const [name, cpu, mem] = line.split('|');
    out[name] = { cpuPct: parseFloat(cpu) || 0, memRaw: mem?.split('/')[0]?.trim() || '' };
  }
  return out;
}

async function sampleProcessRss(pattern) {
  const r = await sh('bash', ['-lc', `ps -eo pcpu,rss,cmd | grep -iE "${pattern}" | grep -v grep`], 5000);
  if (!r.ok || !r.stdout) return { count: 0, cpuPct: 0, rssMiB: 0 };
  let cpu = 0, rssKb = 0, count = 0;
  for (const line of r.stdout.split('\n').filter(Boolean)) {
    const parts = line.trim().split(/\s+/);
    cpu += parseFloat(parts[0]) || 0;
    rssKb += parseInt(parts[1], 10) || 0;
    count++;
  }
  return { count, cpuPct: round(cpu, 1), rssMiB: round(rssKb / 1024, 1) };
}

// ============================================================================
// STEP 1: WORKER HEALTH & BINDING AUDIT
// ============================================================================
async function auditWorkers() {
  console.log('\n=== 1. AI WORKER HEALTH & BINDING AUDIT ===');
  const qwen17Key = await loadQwen17Key();
  const targets = [
    { name: 'whisper_8001_gpu', url: 'http://127.0.0.1:8001/health', key: process.env.STT_API_KEY },
    { name: 'whisper_live_8003_cpu', url: 'http://127.0.0.1:8003/health' },
    { name: 'qwen_0.6b_8006_gpu', url: 'http://10.0.11.59:8006/health', key: process.env.QWEN_STT_API_KEY },
    { name: 'nemotron_8007_gpu', url: 'http://10.0.11.59:8007/health', key: process.env.QWEN_STT_API_KEY },
    { name: 'qwen_live_8008_gpu', url: 'http://127.0.0.1:8008/health' },
    { name: 'nemotron_live_8009_gpu', url: 'http://127.0.0.1:8009/health' },
    { name: 'sea_live_8010_gpu', url: 'http://127.0.0.1:8010/health' },
    { name: 'qwen_gguf_live_8013_cpu', url: 'http://127.0.0.1:8013/health' },
    { name: 'qwen_gguf_rt_8016_cpu', url: 'http://127.0.0.1:8016/health' },
    { name: 'qwen_q8_batch_8017_cpu', url: 'http://127.0.0.1:8017/health', key: process.env.QWEN_Q8_BATCH_KEY },
    { name: 'qwen_1.7b_8022_loopback', url: 'http://127.0.0.1:8022/health', key: qwen17Key },
    { name: 'qwen_1.7b_8022_lan_ip', url: 'http://10.0.11.59:8022/health', key: qwen17Key },
  ];
  const res = {};
  for (const t of targets) {
    const t0 = performance.now();
    try {
      const r = await fetch(t.url, {
        headers: t.key ? { Authorization: `Bearer ${t.key}` } : {},
        signal: AbortSignal.timeout(3000),
      });
      const text = await r.text();
      let body = null;
      try { body = JSON.parse(text); } catch { body = text.slice(0, 120); }
      res[t.name] = { reachable: true, status: r.status, ms: round(performance.now() - t0, 1), body };
      console.log(`  [OK]   ${t.name.padEnd(26)} HTTP ${r.status} (${res[t.name].ms}ms) ${typeof body === 'object' ? JSON.stringify(body).slice(0, 100) : body}`);
    } catch (e) {
      res[t.name] = { reachable: false, error: e.cause?.code || e.message };
      console.log(`  [FAIL] ${t.name.padEnd(26)} ${res[t.name].error}`);
    }
  }
  return res;
}

// ============================================================================
// STEP 2: PAKET B1 — ACTIVE GPU AI STRESS & CUDA OOM PROBE
// ============================================================================
async function generateTestAudio() {
  const wavPath = '/tmp/balicall_bench_30s.wav';
  const realSrc = process.env.BENCH_AUDIO_FILE || '/home/jds3/balicall/models/.runners/pc59-gpu-models.ieLj4O/qc.wav';
  if (existsSync(realSrc)) {
    console.log(`[AUDIO] Using REAL speech source: ${realSrc} (looped/trimmed to 30s 16kHz mono)`);
    const r = await sh('ffmpeg', ['-y', '-stream_loop', '-1', '-i', realSrc, '-t', '30', '-ac', '1', '-ar', '16000', wavPath], 30000);
    if (!r.ok) throw new Error(`ffmpeg real-speech failed: ${r.stderr}`);
    return { wavPath, source: realSrc, buffer: await readFile(wavPath), durationSec: 30 };
  }
  console.log('[AUDIO] Fallback synthetic tone (no real speech file found)');
  const r = await sh('ffmpeg', [
    '-y', '-f', 'lavfi', '-i', 'sine=frequency=320:sample_rate=16000:duration=30',
    '-af', 'tremolo=f=2.5:d=0.85', '-ac', '1', '-ar', '16000', wavPath,
  ], 30000);
  if (!r.ok) throw new Error(`ffmpeg failed: ${r.stderr}`);
  return { wavPath, source: 'synthetic', buffer: await readFile(wavPath), durationSec: 30 };
}

async function sendTranscribe({ url, key, model, audioBuf, extra = {}, timeoutMs = 120000 }) {
  const form = new FormData();
  form.append('file', new Blob([audioBuf], { type: 'audio/wav' }), 'bench_30s.wav');
  form.append('model', model);
  form.append('language', 'id');
  form.append('response_format', 'json');
  for (const [k, v] of Object.entries(extra)) form.append(k, String(v));

  const t0 = performance.now();
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: key ? { Authorization: `Bearer ${key}` } : {},
      body: form,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const ms = round(performance.now() - t0, 1);
    const raw = await res.text();
    const oom = /out of memory|cuda.*oom|cublas|cuda error/i.test(raw);
    return { ok: res.ok, status: res.status, ms, oom, snippet: res.ok ? raw.slice(0, 100) : raw.slice(0, 220) };
  } catch (e) {
    return { ok: false, status: 0, ms: round(performance.now() - t0, 1), oom: false, snippet: e.cause?.code || e.message };
  }
}

async function runPaketB1(audio) {
  console.log('\n=== 2. PAKET B1: ACTIVE GPU AI STRESS & CUDA OOM PROBE (30s REAL SPEECH) ===');
  const qwen17Key = await loadQwen17Key();
  const workers = [
    {
      name: 'whisper_small_8001_gpu',
      url: 'http://127.0.0.1:8001/v1/audio/transcriptions',
      key: process.env.STT_API_KEY || '',
      model: 'small',
      concurrencies: [1, 2, 4],
    },
    {
      name: 'whisper_diarize_nemotron_8001_8007_gpu',
      url: 'http://127.0.0.1:8001/v1/audio/transcriptions',
      key: process.env.STT_API_KEY || '',
      model: 'small',
      extra: { diarize: 'true', diarizer: 'nemotron' },
      concurrencies: [1, 2],
    },
    {
      name: 'qwen_0.6b_8006_gpu',
      url: 'http://10.0.11.59:8006/v1/audio/transcriptions',
      key: process.env.QWEN_STT_API_KEY || '',
      model: 'qwen3-asr-0.6b',
      concurrencies: [1, 2, 4],
    },
    {
      name: 'qwen_1.7b_8022_gpu',
      url: 'http://127.0.0.1:8022/v1/audio/transcriptions',
      key: qwen17Key,
      model: 'qwen3-asr-1.7b',
      concurrencies: [1, 2, 4],
    },
  ];

  const out = {};
  for (const w of workers) {
    out[w.name] = [];
    for (const conc of w.concurrencies) {
      const mon = startGpuMonitor(250);
      const t0 = performance.now();
      const reqs = await Promise.all(
        Array.from({ length: conc }, () => sendTranscribe({
          url: w.url, key: w.key, model: w.model, audioBuf: audio.buffer, extra: w.extra || {},
        }))
      );
      const wallMs = round(performance.now() - t0, 1);
      const gpu = await mon.stop();
      const okReqs = reqs.filter((r) => r.ok);
      const lat = okReqs.map((r) => r.ms);
      const avgMs = lat.length ? round(lat.reduce((a, b) => a + b, 0) / lat.length, 1) : null;
      const rtf = avgMs ? round((avgMs / 1000) / audio.durationSec, 3) : null;
      const oomDetected = reqs.some((r) => r.oom);
      const errors = reqs.filter((r) => !r.ok).map((r) => `HTTP ${r.status}: ${r.snippet}`);

      const sampleText = okReqs[0]?.snippet || '';
      const row = { conc, ok: okReqs.length, total: conc, oomDetected, wallMs, avgMs, p95Ms: percentile(lat, 95), rtf, gpu, sampleText, errors: errors.slice(0, 3) };
      out[w.name].push(row);
      console.log(`  [${w.name}] conc=${conc}: ok=${row.ok}/${conc}, wall=${wallMs}ms, avg=${avgMs}ms, RTF=${rtf}x, GPU_Peak=${gpu?.peakUtilPct}%, VRAM_Peak=${gpu?.peakVramMiB}/${gpu?.vramTotalMiB}MiB (freeMin=${gpu?.minFreeVramMiB}MiB), OOM=${oomDetected} | sample=${sampleText.slice(0, 60)}${errors.length ? ' ERR=' + errors[0] : ''}`);
      if (oomDetected || okReqs.length === 0) break;
      await sleep(1500);
    }
  }

  // Mixed Collision: fire all 3 GPU models (+ Nemotron via Whisper) simultaneously
  console.log('\n  [MIXED COLLISION] Firing Whisper+Nemotron(8001+8007) + Qwen0.6B(8006) + Qwen1.7B(8022) SIMULTANEOUSLY...');
  const monMix = startGpuMonitor(250);
  const tMix = performance.now();
  const [rW, rQ06, rQ17] = await Promise.all([
    sendTranscribe({ url: 'http://127.0.0.1:8001/v1/audio/transcriptions', key: process.env.STT_API_KEY || '', model: 'small', audioBuf: audio.buffer, extra: { diarize: 'true', diarizer: 'nemotron' } }),
    sendTranscribe({ url: 'http://10.0.11.59:8006/v1/audio/transcriptions', key: process.env.QWEN_STT_API_KEY || '', model: 'qwen3-asr-0.6b', audioBuf: audio.buffer }),
    sendTranscribe({ url: 'http://127.0.0.1:8022/v1/audio/transcriptions', key: qwen17Key, model: 'qwen3-asr-1.7b', audioBuf: audio.buffer }),
  ]);

  const mixWallMs = round(performance.now() - tMix, 1);
  const mixGpu = await monMix.stop();
  out.mixed_all_gpu_simultaneous = {
    wallMs: mixWallMs,
    oomDetected: rW.oom || rQ06.oom || rQ17.oom,
    gpu: mixGpu,
    whisper: rW,
    qwen06_nemotron: rQ06,
    qwen17: rQ17,
  };
  console.log(`  [MIXED] wall=${mixWallMs}ms, Whisper=${rW.ok?'OK':'FAIL'}(${rW.ms}ms), Qwen0.6B+Nemo=${rQ06.ok?'OK':'FAIL'}(${rQ06.ms}ms), Qwen1.7B=${rQ17.ok?'OK':'FAIL'}(${rQ17.ms}ms), GPU_Peak=${mixGpu?.peakUtilPct}%, VRAM_Peak=${mixGpu?.peakVramMiB}MiB (freeMin=${mixGpu?.minFreeVramMiB}MiB), OOM=${out.mixed_all_gpu_simultaneous.oomDetected}`);
  return out;
}

// ============================================================================
// STEP 3: PAKET B2 — COMBINED PRODUCTION PEAK (5 ROOMS + 5 REC + ACTIVE GPU AI)
// ============================================================================
async function apiJson(base, path, { method = 'GET', body, token, timeoutMs = 25000 } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const r = await fetch(`${base}${path}`, {
    method, headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });
  return { ok: r.ok, status: r.status, data: await r.json().catch(() => null) };
}

async function runPaketB2(audio) {
  const rooms = B2_ROOMS;
  const qwen17Key = await loadQwen17Key();
  console.log(`\n=== 3. PAKET B2: COMBINED PRODUCTION PEAK (${rooms} Rooms + ${rooms} Egress Rec + Active GPU AI) ===`);
  const sinceIso = new Date().toISOString();
  const meetings = [];
  const lkProcs = [];
  const egressIds = [];

  for (let i = 1; i <= rooms; i++) {
    const mRes = await apiJson(API_DIRECT, '/api/token', {
      method: 'POST',
      body: { roomName: `bench-peak-r${i}-${Date.now().toString(36)}`, employeeId: `BT-PK${i}`, employeeName: `Peak Host ${i}`, department: 'Benchmark' },
    });
    if (!mRes.ok) throw new Error(`Create meeting ${i} failed: HTTP ${mRes.status}`);
    const m = { meetingId: mRes.data.meetingId, livekitRoom: mRes.data.livekitRoom || `meeting-${mRes.data.meetingId}`, token: mRes.data.token };
    meetings.push(m);

    const cname = `lk-peak-r${i}-${Date.now().toString(36)}`;
    const child = spawn('docker', [
      'run', '--rm', '--name', cname, '--network', DOCKER_NETWORK, LK_CLI_IMAGE,
      'load-test', '--url', LK_DOCKER_URL, '--api-key', LK_API_KEY, '--api-secret', LK_API_SECRET,
      '--room', m.livekitRoom, '--video-publishers', '2', '--subscribers', '3',
      '--video-resolution', 'medium', '--layout', '3x3', '--duration', '90s',
    ]);
    lkProcs.push({ cname, child });
  }

  console.log(`  [B2] Waiting 8s for ${rooms * 5} participants (${rooms * 2} cam + ${rooms * 3} sub) to stabilize...`);
  await sleep(8000);

  for (const m of meetings) {
    const s = await apiJson(API_DIRECT, `/api/meetings/${m.meetingId}/recording/start`, { method: 'POST', token: m.token, body: {} });
    const eid = s.data?.recording?.egressId || s.data?.egressId;
    if (s.ok && eid) egressIds.push({ meeting: m, egressId: eid });
    else console.log(`  [B2] Start recording failed for ${m.meetingId}: HTTP ${s.status} ${JSON.stringify(s.data)}`);
    await sleep(1000);
  }
  console.log(`  [B2] Active Egress recordings started: ${egressIds.length}/${rooms}. Launching 2 waves of GPU AI jobs while recording...`);

  const egListRes = await sh('bash', ['-lc', "docker ps --format '{{.Names}}' | grep -i egress"], 5000);
  const egNames = egListRes.stdout ? egListRes.stdout.split('\n').filter(Boolean) : ['balicall-egress'];

  const gpuMon = startGpuMonitor(300);
  const dockerPeak = { lkCpu: 0, egCpuTotal: 0, egContainers: egNames.length };
  let diskPeak = { readMBs: 0, writeMBs: 0, peakUtilPct: 0 };
  let sampleActive = true;
  const dockerSampler = (async () => {
    while (sampleActive) {
      const ds = await sampleDockerStats(['balicall-livekit', ...egNames]);
      if (ds['balicall-livekit']?.cpuPct > dockerPeak.lkCpu) dockerPeak.lkCpu = ds['balicall-livekit'].cpuPct;
      const egSum = egNames.reduce((acc, n) => acc + (ds[n]?.cpuPct || 0), 0);
      if (egSum > dockerPeak.egCpuTotal) dockerPeak.egCpuTotal = egSum;
      const dio = await sampleDiskIo();
      if (dio) {
        diskPeak.readMBs = Math.max(diskPeak.readMBs, dio.readMBs);
        diskPeak.writeMBs = Math.max(diskPeak.writeMBs, dio.writeMBs);
        diskPeak.peakUtilPct = Math.max(diskPeak.peakUtilPct, dio.peakUtilPct);
      }
      await sleep(1500);
    }
  })();

  const aiWaves = [];
  for (let w = 1; w <= 2; w++) {
    const tw = performance.now();
    const [rW, rQ06, rQ17] = await Promise.all([
      sendTranscribe({ url: 'http://127.0.0.1:8001/v1/audio/transcriptions', key: process.env.STT_API_KEY || '', model: 'small', audioBuf: audio.buffer }),
      sendTranscribe({ url: 'http://10.0.11.59:8006/v1/audio/transcriptions', key: process.env.QWEN_STT_API_KEY || '', model: 'qwen3-asr-0.6b', audioBuf: audio.buffer }),
      sendTranscribe({ url: 'http://127.0.0.1:8022/v1/audio/transcriptions', key: qwen17Key, model: 'qwen3-asr-1.7b', audioBuf: audio.buffer }),
    ]);
    aiWaves.push({ wave: w, wallMs: round(performance.now() - tw, 1), whisperNemoOk: rW.ok, whisperNemoMs: rW.ms, qwen06Ok: rQ06.ok, qwen06Ms: rQ06.ms, qwen17Ok: rQ17.ok, qwen17Ms: rQ17.ms, oom: rW.oom || rQ06.oom || rQ17.oom });
    console.log(`  [B2] AI Wave ${w}: wall=${aiWaves[w-1].wallMs}ms | Whisper+Nemo=${rW.ok?'OK':'FAIL'}(${rW.ms}ms) | Qwen0.6B=${rQ06.ok?'OK':'FAIL'}(${rQ06.ms}ms) | Qwen1.7B=${rQ17.ok?'OK':'FAIL'}(${rQ17.ms}ms)`);
    await sleep(2000);
  }

  sampleActive = false;
  await dockerSampler;
  const gpu = await gpuMon.stop();

  let readyCount = 0;
  for (const item of egressIds) {
    const st = await apiJson(API_DIRECT, `/api/meetings/${item.meeting.meetingId}/recording/stop`, { method: 'POST', token: item.meeting.token, body: {} });
    if (st.ok) readyCount++;
  }
  await Promise.all(lkProcs.map((p) => sh('docker', ['rm', '-f', p.cname], 8000)));
  await Promise.all(meetings.map((m) => apiJson(API_DIRECT, `/api/meetings/${m.meetingId}/leave`, { method: 'POST', token: m.token, body: { endMeeting: true } }).catch(() => {})));
  await sleep(4000);

  let totalDropped = 0;
  for (const egName of egNames) {
    const logs = await sh('docker', ['logs', '--since', sinceIso, egName], 10000);
    for (const line of `${logs.stdout}\n${logs.stderr}`.split(/\r?\n/)) {
      if (!egressIds.some((e) => line.includes(e.egressId))) continue;
      const j = line.indexOf('{');
      if (j === -1) continue;
      try {
        const o = JSON.parse(line.slice(j));
        if (o.videoBuffersDropped) totalDropped += Number(o.videoBuffersDropped);
      } catch {}
    }
  }

  const hostCpuPct = round(((dockerPeak.lkCpu + dockerPeak.egCpuTotal) / (os.cpus().length * 100)) * 100, 1);
  const res = {
    rooms,
    participants: rooms * 5,
    egressContainers: egNames.length,
    recordingsStarted: egressIds.length,
    recordingsStoppedOk: readyCount,
    totalVideoBuffersDropped: totalDropped,
    livekitPeakCpuPct: round(dockerPeak.lkCpu, 1),
    egressPeakCpuTotalPct: round(dockerPeak.egCpuTotal, 1),
    estCoreHostCpuPct: hostCpuPct,
    diskPeak,
    gpu,
    aiWaves,
    createdMeetingIds: meetings.map((m) => m.meetingId),
  };
  console.log(`  [B2 SUMMARY] Rec=${egressIds.length}/${rooms} (${egNames.length} Egress), Dropped=${totalDropped}, LK_CPU=${res.livekitPeakCpuPct}%, EG_CPU=${res.egressPeakCpuTotalPct}% (~${hostCpuPct}% PC), DiskW=${diskPeak.writeMBs}MB/s (${diskPeak.peakUtilPct}%util), GPU_Peak=${gpu?.peakUtilPct}%, VRAM_Peak=${gpu?.peakVramMiB}MiB`);
  return res;
}

// ============================================================================
// STEP 4: PAKET C1 — NGINX HTTPS PROXY LOAD TEST (https://10.0.11.59)
// ============================================================================
async function runRangeTest(baseUrl, meetingId, conc) {
  const chunkBytes = 8 * 1024 * 1024;
  const t0 = performance.now();
  const reqs = await Promise.all(Array.from({ length: conc }, async (_, idx) => {
    const start = (idx % 4) * chunkBytes;
    const end = start + chunkBytes - 1;
    const rs = performance.now();
    try {
      const r = await fetch(`${baseUrl}/api/meetings/${meetingId}/recording/download`, {
        headers: { Range: `bytes=${start}-${end}` },
        signal: AbortSignal.timeout(60000),
      });
      const ttfbMs = round(performance.now() - rs, 1);
      const buf = await r.arrayBuffer();
      return { ok: r.status === 206 && buf.byteLength === chunkBytes, status: r.status, ttfbMs, totalMs: round(performance.now() - rs, 1), bytes: buf.byteLength };
    } catch (e) {
      return { ok: false, status: 0, ttfbMs: null, totalMs: round(performance.now() - rs, 1), bytes: 0, error: e.cause?.code || e.message };
    }
  }));
  const wallSec = (performance.now() - t0) / 1000;
  const okReqs = reqs.filter((r) => r.ok);
  const totalMiB = okReqs.reduce((a, b) => a + b.bytes, 0) / (1024 * 1024);
  return {
    conc,
    ok: okReqs.length,
    total: conc,
    wallSec: round(wallSec, 2),
    throughputMiBs: round(totalMiB / wallSec, 1),
    ttfbP95Ms: percentile(okReqs.map((r) => r.ttfbMs), 95),
    totalP95Ms: percentile(okReqs.map((r) => r.totalMs), 95),
    sampleError: reqs.find((r) => !r.ok)?.error || null,
  };
}

async function runPaketC1() {
  console.log('\n=== 4. PAKET C1: NGINX HTTPS PROXY LOAD TEST (https://10.0.11.59) ===');
  const s3 = new S3Client({
    endpoint: process.env.MINIO_ENDPOINT || 'http://127.0.0.1:9000',
    region: process.env.MINIO_REGION || 'us-east-1',
    forcePathStyle: true,
    credentials: { accessKeyId: process.env.MINIO_ACCESS_KEY, secretAccessKey: process.env.MINIO_SECRET_KEY },
  });
  const bucket = process.env.MINIO_BUCKET || 'recordings';
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });

  const mRes = await apiJson(API_DIRECT, '/api/token', {
    method: 'POST',
    body: { roomName: `bench-https-${Date.now().toString(36)}`, employeeId: 'BT-HTTPS', employeeName: 'HTTPS Bench', department: 'Benchmark' },
  });
  const meetingId = mRes.data.meetingId;
  const objectKey = `egress/${meetingId}/bench-https-32mb.mp4`;
  const sizeBytes = 32 * 1024 * 1024;
  const payload = Buffer.alloc(sizeBytes, 0x42);
  Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32]).copy(payload, 0);

  await s3.send(new PutObjectCommand({ Bucket: bucket, Key: objectKey, Body: payload, ContentType: 'video/mp4' }));
  await pool.query(`INSERT INTO balicall_meetings (id, room_name, status) VALUES ($1, $2, 'active') ON CONFLICT (id) DO NOTHING`, [meetingId, mRes.data.roomName]);
  await pool.query(
    `INSERT INTO balicall_meeting_recordings (egress_id, meeting_id, room_name, livekit_room, storage_provider, bucket, object_key, file_size, status, ended_at)
     VALUES ($1, $2, $3, $4, 'minio', $5, $6, $7, 'completed', NOW())`,
    [`EG_HTTPS_${Date.now().toString(36)}`, meetingId, mRes.data.roomName, mRes.data.livekitRoom, bucket, objectKey, sizeBytes]
  );

  const httpsSteps = [];
  for (const conc of [5, 10, 20, 40]) {
    const r = await runRangeTest(API_HTTPS, meetingId, conc);
    const nginxProc = await sampleProcessRss('nginx: worker');
    httpsSteps.push({ ...r, nginxProc });
    console.log(`  [HTTPS 206] conc=${conc}: ok=${r.ok}/${conc}, ${r.throughputMiBs} MiB/s, TTFB_p95=${r.ttfbP95Ms}ms, Total_p95=${r.totalP95Ms}ms, Nginx_RSS=${nginxProc.rssMiB}MiB${r.sampleError ? ' ERR=' + r.sampleError : ''}`);
    await sleep(1000);
  }

  const direct40 = await runRangeTest(API_DIRECT, meetingId, 40);
  console.log(`  [DIRECT 127.0.0.1:3001] conc=40: ok=${direct40.ok}/40, ${direct40.throughputMiBs} MiB/s, Total_p95=${direct40.totalP95Ms}ms`);

  const healthBench = [];
  for (const conc of [50, 100]) {
    const t0 = performance.now();
    const reqs = await Promise.all(Array.from({ length: conc }, async () => {
      const s = performance.now();
      try {
        const r = await fetch(`${API_HTTPS}/api/health`, { signal: AbortSignal.timeout(15000) });
        await r.text();
        return { ok: r.ok, ms: round(performance.now() - s, 1) };
      } catch {
        return { ok: false, ms: round(performance.now() - s, 1) };
      }
    }));
    const wallMs = round(performance.now() - t0, 1);
    const okReqs = reqs.filter((r) => r.ok);
    const entry = { conc, ok: okReqs.length, wallMs, rps: round(okReqs.length / (wallMs / 1000), 1), p95Ms: percentile(okReqs.map((r) => r.ms), 95) };
    healthBench.push(entry);
    console.log(`  [HTTPS /api/health] conc=${conc}: ok=${entry.ok}/${conc}, RPS=${entry.rps}, p95=${entry.p95Ms}ms`);
  }

  await pool.query(`DELETE FROM balicall_meeting_recordings WHERE meeting_id = $1`, [meetingId]);
  await pool.query(`DELETE FROM balicall_meetings WHERE id = $1`, [meetingId]);
  await pool.end();
  await s3.send(new DeleteObjectsCommand({ Bucket: bucket, Delete: { Objects: [{ Key: objectKey }] } })).catch(() => {});

  const https40 = httpsSteps.find((s) => s.conc === 40);
  const overheadPct = (direct40.throughputMiBs && https40?.throughputMiBs)
    ? round(((direct40.throughputMiBs - https40.throughputMiBs) / direct40.throughputMiBs) * 100, 1)
    : null;
  return { httpsRangeSteps: httpsSteps, direct40Baseline: direct40, httpsProxyOverheadPct: overheadPct, httpsHealthConcurrency: healthBench };
}

// ============================================================================
// STEP 5: PAKET C2 — AUTOMATED ENTERPRISE PRODUCTION-READINESS AUDIT
// ============================================================================
async function runPaketC2(workerAudit) {
  console.log('\n=== 5. PAKET C2: ENTERPRISE PRODUCTION-READINESS AUDIT ===');
  const checks = [];

  const viteProc = await sampleProcessRss('vite');
  checks.push({
    area: 'Runtime & Process Manager',
    status: viteProc.count > 0 ? 'FAIL' : 'PASS',
    finding: viteProc.count > 0
      ? `Berjalan dalam mode DEV (Vite aktif, ${viteProc.rssMiB} MiB RAM) di tmux — tidak auto-restart saat reboot.`
      : 'Berjalan dalam mode production.',
    action: 'Gunakan npm run build + npm run start:prod via systemd/PM2; layani frontend static langsung dari Nginx.',
  });

  const isDevKey = LK_API_KEY === 'devkey' || LK_API_SECRET === 'secret';
  checks.push({
    area: 'LiveKit Credentials',
    status: isDevKey ? 'FAIL' : 'PASS',
    finding: isDevKey ? `LIVEKIT_API_KEY masih '${LK_API_KEY}' (diblokir otomatis oleh config.js saat NODE_ENV=production).` : 'Production key aktif.',
    action: 'Generate key+secret acak 32+ byte di livekit.yaml, docker-compose.yml, dan server/.env.',
  });

  const ssl = await sh('openssl', ['x509', '-in', '/etc/nginx/ssl/balicall.crt', '-noout', '-issuer', '-subject', '-enddate']);
  const selfSigned = ssl.ok && ssl.stdout.includes('issuer=') && ssl.stdout.split('\n')[0].replace('issuer=', '') === ssl.stdout.split('\n')[1]?.replace('subject=', '');
  checks.push({
    area: 'TLS / SSL Certificate',
    status: !ssl.ok ? 'FAIL' : selfSigned ? 'WARN' : 'PASS',
    finding: ssl.ok ? `${selfSigned ? 'Self-signed certificate' : 'CA-signed certificate'} (${ssl.stdout.replace(/\n/g, ' | ')})` : 'Sertifikat tidak ditemukan.',
    action: 'Gunakan domain internal (mis. balicall.balitower.co.id) dengan sertifikat CA Perusahaan / Let\'s Encrypt.',
  });

  const ufw = await sh('bash', ['-lc', 'ufw status 2>/dev/null || echo "ufw_not_available_or_no_sudo"']);
  const openPorts = await sh('bash', ['-lc', 'ss -tlnH | awk \'{print $4}\' | grep -E "(:3001|:5187|:8001|:8003|:8006|:8007|:8008|:8010|:9000|:9001)$" | sort -u']);
  const exposedList = openPorts.stdout ? openPorts.stdout.split('\n') : [];
  const hasWildcardExposed = exposedList.some((p) => p.startsWith('0.0.0.0:') || p.startsWith('*:') || p.startsWith('[::]:'));
  checks.push({
    area: 'Firewall & Internal Port Exposure',
    status: hasWildcardExposed ? 'FAIL' : 'PASS',
    finding: `UFW: ${ufw.stdout.split('\n')[0]} | Exposed sockets: ${exposedList.join(', ')}`,
    action: 'Aktifkan UFW (buka hanya 80, 443, 7443, 7881/tcp, 7882/udp atau 50000-60000/udp); bind port internal (3001, 8001-8022, 9000-9001) ke 127.0.0.1.',
  });

  const gpu = await sampleGpu();
  const vramStatus = !gpu ? 'WARN' : gpu.vramPct > 85 ? 'FAIL' : gpu.vramPct > 75 ? 'WARN' : 'PASS';
  checks.push({
    area: 'GPU VRAM Headroom (RTX 4060 Ti 16GB)',
    status: vramStatus,
    finding: gpu ? `Standby VRAM ${gpu.vramUsedMiB}/${gpu.vramTotalMiB} MiB (${gpu.vramPct}%, free ${gpu.vramFreeMiB} MiB)` : 'GPU tidak terdeteksi',
    action: 'Standar enterprise <= 70-75% VRAM. Hapus model duplikat/eksperimental atau pecah beban ke 2 PC GPU.',
  });

  const q17LanFail = workerAudit['qwen_1.7b_8022_loopback']?.reachable && !workerAudit['qwen_1.7b_8022_lan_ip']?.reachable;
  checks.push({
    area: 'AI Worker URL Binding (Port 8022)',
    status: q17LanFail ? 'WARN' : 'PASS',
    finding: q17LanFail
      ? 'Qwen 1.7B (8022) hanya listen di 127.0.0.1 tetapi server/.env menunjuk ke 10.0.11.59:8022 (ECONNREFUSED).'
      : 'Binding port 8022 konsisten.',
    action: 'Ubah RECORDING_QWEN_17B_URL di server/.env ke http://127.0.0.1:8022/v1 atau jalankan uvicorn dengan --host 0.0.0.0.',
  });

  const lkYaml = await readFile(join(REPO_DIR, 'infrastructure/livekit/livekit.yaml'), 'utf8').catch(() => '');
  const usesSingleUdp = /udp_port:\s*7882/.test(lkYaml);
  checks.push({
    area: 'LiveKit UDP Scaling Architecture',
    status: usesSingleUdp ? 'WARN' : 'PASS',
    finding: usesSingleUdp ? 'Menggunakan single-port udp_port: 7882 (aman s.d. ~100 room / 500 peserta).' : 'Multi-port UDP range aktif.',
    action: 'Untuk skala >100 room di VM Linux production, gunakan network_mode: host + port_range_start: 50000 / port_range_end: 60000.',
  });

  const healthBackup = await sh('bash', ['-lc', 'crontab -l 2>/dev/null | grep -iE "pg_dump|backup|minio" || echo "none"']);
  checks.push({
    area: 'Backup & Storage Retention Policy',
    status: healthBackup.stdout === 'none' ? 'WARN' : 'PASS',
    finding: healthBackup.stdout === 'none' ? 'Belum ada cron backup PostgreSQL (pg_dump) maupun lifecycle retention MinIO.' : healthBackup.stdout,
    action: 'Tambahkan cron harian pg_dump + retensi MinIO (mis. auto-archive/expire 90 hari, estimasi ~360 GB/bulan untuk 10 rapat/hari).',
  });

  for (const c of checks) {
    console.log(`  [${c.status.padEnd(4)}] ${c.area}: ${c.finding}`);
  }
  const summary = {
    pass: checks.filter((c) => c.status === 'PASS').length,
    warn: checks.filter((c) => c.status === 'WARN').length,
    fail: checks.filter((c) => c.status === 'FAIL').length,
  };
  return { summary, checks };
}

// ============================================================================
// MAIN
// ============================================================================
// ============================================================================
// STEP 6: LAYER 2 — FULL ALL-FEATURES REALISTIC PEAK (ALL SUBSYSTEMS AT ONCE)
// ============================================================================
async function runLayer2AllFeatures(audio) {
  const rooms = B2_ROOMS;
  const qwen17Key = await loadQwen17Key();
  console.log(`\n=== 6. LAYER 2: FULL ALL-FEATURES PEAK (${rooms} Rooms/${rooms * 5}p + ${rooms} Egress Rec + 3 GPU AI + 20 HTTPS Playback + 50 HTTPS API) ===`);

  const s3 = new S3Client({
    endpoint: process.env.MINIO_ENDPOINT || 'http://127.0.0.1:9000',
    region: process.env.MINIO_REGION || 'us-east-1',
    forcePathStyle: true,
    credentials: { accessKeyId: process.env.MINIO_ACCESS_KEY, secretAccessKey: process.env.MINIO_SECRET_KEY },
  });
  const bucket = process.env.MINIO_BUCKET || 'recordings';
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });

  // Seed 32 MiB MP4 in MinIO for concurrent HTTPS playback during recording + AI peak
  const pbRes = await apiJson(API_DIRECT, '/api/token', {
    method: 'POST',
    body: { roomName: `bench-l2-pb-${Date.now().toString(36)}`, employeeId: 'BT-L2PB', employeeName: 'Layer2 Playback', department: 'Benchmark' },
  });
  const pbMeetingId = pbRes.data.meetingId;
  const pbKey = `egress/${pbMeetingId}/bench-l2-32mb.mp4`;
  const sizeBytes = 32 * 1024 * 1024;
  const payload = Buffer.alloc(sizeBytes, 0x42);
  Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32]).copy(payload, 0);
  await s3.send(new PutObjectCommand({ Bucket: bucket, Key: pbKey, Body: payload, ContentType: 'video/mp4' }));
  await pool.query(`INSERT INTO balicall_meetings (id, room_name, status) VALUES ($1, $2, 'active') ON CONFLICT (id) DO NOTHING`, [pbMeetingId, pbRes.data.roomName]);
  await pool.query(
    `INSERT INTO balicall_meeting_recordings (egress_id, meeting_id, room_name, livekit_room, storage_provider, bucket, object_key, file_size, status, ended_at)
     VALUES ($1, $2, $3, $4, 'minio', $5, $6, $7, 'completed', NOW())`,
    [`EG_L2PB_${Date.now().toString(36)}`, pbMeetingId, pbRes.data.roomName, pbRes.data.livekitRoom, bucket, pbKey, sizeBytes]
  );

  const sinceIso = new Date().toISOString();
  const meetings = [];
  const lkProcs = [];
  const egressIds = [];

  for (let i = 1; i <= rooms; i++) {
    const mRes = await apiJson(API_DIRECT, '/api/token', {
      method: 'POST',
      body: { roomName: `bench-l2-r${i}-${Date.now().toString(36)}`, employeeId: `BT-L2-${i}`, employeeName: `L2 Host ${i}`, department: 'Benchmark' },
    });
    if (!mRes.ok) throw new Error(`Create meeting ${i} failed: HTTP ${mRes.status}`);
    const m = { meetingId: mRes.data.meetingId, livekitRoom: mRes.data.livekitRoom || `meeting-${mRes.data.meetingId}`, token: mRes.data.token };
    meetings.push(m);

    const cname = `lk-l2-r${i}-${Date.now().toString(36)}`;
    const child = spawn('docker', [
      'run', '--rm', '--name', cname, '--network', DOCKER_NETWORK, LK_CLI_IMAGE,
      'load-test', '--url', LK_DOCKER_URL, '--api-key', LK_API_KEY, '--api-secret', LK_API_SECRET,
      '--room', m.livekitRoom, '--video-publishers', '2', '--subscribers', '3',
      '--video-resolution', 'medium', '--layout', '3x3', '--duration', '95s',
    ]);
    lkProcs.push({ cname, child });
  }

  console.log(`  [L2] Waiting 8s for ${rooms * 5} participants (${rooms * 2} cam + ${rooms * 3} sub) to stabilize...`);
  await sleep(8000);

  for (const m of meetings) {
    const s = await apiJson(API_DIRECT, `/api/meetings/${m.meetingId}/recording/start`, { method: 'POST', token: m.token, body: {} });
    const eid = s.data?.recording?.egressId || s.data?.egressId;
    if (s.ok && eid) egressIds.push({ meeting: m, egressId: eid });
    else console.log(`  [L2] Start recording failed for ${m.meetingId}: HTTP ${s.status}`);
    await sleep(900);
  }
  console.log(`  [L2] Active Egress recordings started: ${egressIds.length}/${rooms}. Firing 2 FULL ALL-FEATURES waves...`);

  const egListRes = await sh('bash', ['-lc', "docker ps --format '{{.Names}}' | grep -i egress"], 5000);
  const egNames = egListRes.stdout ? egListRes.stdout.split('\n').filter(Boolean) : ['balicall-egress'];

  const gpuMon = startGpuMonitor(300);
  const dockerPeak = { lkCpu: 0, egCpuTotal: 0, minioCpu: 0, nodeRssMiB: 0 };
  let diskPeak = { readMBs: 0, writeMBs: 0, peakUtilPct: 0 };
  let sampleActive = true;
  const sampler = (async () => {
    while (sampleActive) {
      const ds = await sampleDockerStats(['balicall-livekit', 'balicall-minio', ...egNames]);
      if (ds['balicall-livekit']?.cpuPct > dockerPeak.lkCpu) dockerPeak.lkCpu = ds['balicall-livekit'].cpuPct;
      if (ds['balicall-minio']?.cpuPct > dockerPeak.minioCpu) dockerPeak.minioCpu = ds['balicall-minio'].cpuPct;
      const egSum = egNames.reduce((acc, n) => acc + (ds[n]?.cpuPct || 0), 0);
      if (egSum > dockerPeak.egCpuTotal) dockerPeak.egCpuTotal = egSum;
      const nodeProc = await sampleProcessRss('node server/index\\.js|node index\\.js');
      if (nodeProc.rssMiB > dockerPeak.nodeRssMiB) dockerPeak.nodeRssMiB = nodeProc.rssMiB;
      const dio = await sampleDiskIo();
      if (dio) {
        diskPeak.readMBs = Math.max(diskPeak.readMBs, dio.readMBs);
        diskPeak.writeMBs = Math.max(diskPeak.writeMBs, dio.writeMBs);
        diskPeak.peakUtilPct = Math.max(diskPeak.peakUtilPct, dio.peakUtilPct);
      }
      await sleep(1500);
    }
  })();

  const waves = [];
  for (let w = 1; w <= 2; w++) {
    const tw = performance.now();
    const [rW, rQ06, rQ17, pbRes20, apiRes50] = await Promise.all([
      sendTranscribe({ url: 'http://127.0.0.1:8001/v1/audio/transcriptions', key: process.env.STT_API_KEY || '', model: 'small', audioBuf: audio.buffer }),
      sendTranscribe({ url: 'http://10.0.11.59:8006/v1/audio/transcriptions', key: process.env.QWEN_STT_API_KEY || '', model: 'qwen3-asr-0.6b', audioBuf: audio.buffer }),
      sendTranscribe({ url: 'http://127.0.0.1:8022/v1/audio/transcriptions', key: qwen17Key, model: 'qwen3-asr-1.7b', audioBuf: audio.buffer }),
      runRangeTest(API_HTTPS, pbMeetingId, 20),
      Promise.all(Array.from({ length: 50 }, async () => {
        const s = performance.now();
        try {
          const r = await fetch(`${API_HTTPS}/api/health`, { signal: AbortSignal.timeout(15000) });
          await r.text();
          return { ok: r.ok, ms: round(performance.now() - s, 1) };
        } catch {
          return { ok: false, ms: round(performance.now() - s, 1) };
        }
      })),
    ]);
    const apiOk = apiRes50.filter((x) => x.ok).length;
    const apiP95 = percentile(apiRes50.filter((x) => x.ok).map((x) => x.ms), 95);
    const waveObj = {
      wave: w,
      wallMs: round(performance.now() - tw, 1),
      ai: { whisperOk: rW.ok, whisperMs: rW.ms, qwen06Ok: rQ06.ok, qwen06Ms: rQ06.ms, qwen17Ok: rQ17.ok, qwen17Ms: rQ17.ms, oom: rW.oom || rQ06.oom || rQ17.oom },
      httpsPlayback20: { ok: pbRes20.ok, total: 20, throughputMiBs: pbRes20.throughputMiBs, p95Ms: pbRes20.totalP95Ms },
      httpsApi50: { ok: apiOk, total: 50, p95Ms: apiP95 },
    };
    waves.push(waveObj);
    console.log(`  [L2 Wave ${w}] wall=${waveObj.wallMs}ms | AI: W=${rW.ok?'OK':'FAIL'}(${rW.ms}ms) Q0.6=${rQ06.ok?'OK':'FAIL'}(${rQ06.ms}ms) Q1.7=${rQ17.ok?'OK':'FAIL'}(${rQ17.ms}ms) | HTTPS20=${pbRes20.ok}/20 (${pbRes20.throughputMiBs} MiB/s, p95=${pbRes20.totalP95Ms}ms) | API50=${apiOk}/50 (p95=${apiP95}ms)`);
    await sleep(2500);
  }

  sampleActive = false;
  await sampler;
  const gpu = await gpuMon.stop();

  let stoppedOk = 0;
  for (const item of egressIds) {
    const st = await apiJson(API_DIRECT, `/api/meetings/${item.meeting.meetingId}/recording/stop`, { method: 'POST', token: item.meeting.token, body: {} });
    if (st.ok) stoppedOk++;
  }
  await Promise.all(lkProcs.map((p) => sh('docker', ['rm', '-f', p.cname], 8000)));
  await Promise.all(meetings.map((m) => apiJson(API_DIRECT, `/api/meetings/${m.meetingId}/leave`, { method: 'POST', token: m.token, body: { endMeeting: true } }).catch(() => {})));
  await sleep(4000);

  let totalDropped = 0;
  for (const egName of egNames) {
    const logs = await sh('docker', ['logs', '--since', sinceIso, egName], 10000);
    for (const line of `${logs.stdout}\n${logs.stderr}`.split(/\r?\n/)) {
      if (!egressIds.some((e) => line.includes(e.egressId))) continue;
      const j = line.indexOf('{');
      if (j === -1) continue;
      try {
        const o = JSON.parse(line.slice(j));
        if (o.videoBuffersDropped) totalDropped += Number(o.videoBuffersDropped);
      } catch {}
    }
  }

  // Cleanup playback seed
  await pool.query(`DELETE FROM balicall_meeting_recordings WHERE meeting_id = $1`, [pbMeetingId]).catch(() => {});
  await pool.query(`DELETE FROM balicall_meetings WHERE id = $1`, [pbMeetingId]).catch(() => {});
  await pool.end();
  await s3.send(new DeleteObjectsCommand({ Bucket: bucket, Delete: { Objects: [{ Key: pbKey }] } })).catch(() => {});

  const estCoreHostCpuPct = round(((dockerPeak.lkCpu + dockerPeak.egCpuTotal + dockerPeak.minioCpu) / (os.cpus().length * 100)) * 100, 1);
  const res = {
    rooms,
    participants: rooms * 5,
    egressContainers: egNames.length,
    recordingsStarted: egressIds.length,
    recordingsStoppedOk: stoppedOk,
    totalVideoBuffersDropped: totalDropped,
    livekitPeakCpuPct: round(dockerPeak.lkCpu, 1),
    egressPeakCpuTotalPct: round(dockerPeak.egCpuTotal, 1),
    minioPeakCpuPct: round(dockerPeak.minioCpu, 1),
    nodePeakRssMiB: dockerPeak.nodeRssMiB,
    estCoreHostCpuPct,
    diskPeak,
    gpu,
    waves,
    createdMeetingIds: meetings.map((m) => m.meetingId),
  };
  console.log(`  [L2 SUMMARY] Rec=${egressIds.length}/${rooms} (${egNames.length} Eg), Dropped=${totalDropped}, LK=${res.livekitPeakCpuPct}%, EG=${res.egressPeakCpuTotalPct}% (~${estCoreHostCpuPct}% PC), NodeRSS=${res.nodePeakRssMiB}MiB, DiskR/W=${diskPeak.readMBs}/${diskPeak.writeMBs}MB/s (${diskPeak.peakUtilPct}%util), GPU=${gpu?.peakUtilPct}% (VRAM=${gpu?.peakVramMiB}MiB, ${gpu?.peakTempC}C)`);
  return res;
}

function parseMemMiB(raw) {
  const m = String(raw || '').trim().match(/^([\d.]+)\s*([A-Za-z]+)/);
  if (!m) return 0;
  const v = parseFloat(m[1]);
  const u = m[2].toLowerCase();
  if (u.startsWith('g')) return v * 1024;
  if (u.startsWith('k')) return v / 1024;
  return v;
}

// ============================================================================
// STEP 7: LAYER 3 — SOAK / ENDURANCE TEST (MEMORY LEAK & THERMAL STABILITY)
// ============================================================================
async function runLayer3Soak(audio) {
  const rooms = B2_ROOMS;
  const minutes = SOAK_MINUTES;
  const qwen17Key = await loadQwen17Key();
  console.log(`\n=== 7. LAYER 3: SOAK / ENDURANCE TEST (${rooms} Rooms/${rooms * 5}p + ${rooms} Rec + Periodic AI GPU & HTTPS x ${minutes} Minutes) ===`);

  const s3 = new S3Client({
    endpoint: process.env.MINIO_ENDPOINT || 'http://127.0.0.1:9000',
    region: process.env.MINIO_REGION || 'us-east-1',
    forcePathStyle: true,
    credentials: { accessKeyId: process.env.MINIO_ACCESS_KEY, secretAccessKey: process.env.MINIO_SECRET_KEY },
  });
  const bucket = process.env.MINIO_BUCKET || 'recordings';
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });

  const pbRes = await apiJson(API_DIRECT, '/api/token', {
    method: 'POST',
    body: { roomName: `bench-l3-pb-${Date.now().toString(36)}`, employeeId: 'BT-L3PB', employeeName: 'Layer3 Playback', department: 'Benchmark' },
  });
  const pbMeetingId = pbRes.data.meetingId;
  const pbKey = `egress/${pbMeetingId}/bench-l3-32mb.mp4`;
  const sizeBytes = 32 * 1024 * 1024;
  const payload = Buffer.alloc(sizeBytes, 0x42);
  Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32]).copy(payload, 0);
  await s3.send(new PutObjectCommand({ Bucket: bucket, Key: pbKey, Body: payload, ContentType: 'video/mp4' }));
  await pool.query(`INSERT INTO balicall_meetings (id, room_name, status) VALUES ($1, $2, 'active') ON CONFLICT (id) DO NOTHING`, [pbMeetingId, pbRes.data.roomName]);
  await pool.query(
    `INSERT INTO balicall_meeting_recordings (egress_id, meeting_id, room_name, livekit_room, storage_provider, bucket, object_key, file_size, status, ended_at)
     VALUES ($1, $2, $3, $4, 'minio', $5, $6, $7, 'completed', NOW())`,
    [`EG_L3PB_${Date.now().toString(36)}`, pbMeetingId, pbRes.data.roomName, pbRes.data.livekitRoom, bucket, pbKey, sizeBytes]
  );

  const sinceIso = new Date().toISOString();
  const meetings = [];
  const lkProcs = [];
  const egressIds = [];
  const lkDurSec = minutes * 60 + 90;

  for (let i = 1; i <= rooms; i++) {
    const mRes = await apiJson(API_DIRECT, '/api/token', {
      method: 'POST',
      body: { roomName: `bench-l3-r${i}-${Date.now().toString(36)}`, employeeId: `BT-L3-${i}`, employeeName: `L3 Host ${i}`, department: 'Benchmark' },
    });
    if (!mRes.ok) throw new Error(`Create meeting ${i} failed: HTTP ${mRes.status}`);
    const m = { meetingId: mRes.data.meetingId, livekitRoom: mRes.data.livekitRoom || `meeting-${mRes.data.meetingId}`, token: mRes.data.token };
    meetings.push(m);

    const cname = `lk-l3-r${i}-${Date.now().toString(36)}`;
    const child = spawn('docker', [
      'run', '--rm', '--name', cname, '--network', DOCKER_NETWORK, LK_CLI_IMAGE,
      'load-test', '--url', LK_DOCKER_URL, '--api-key', LK_API_KEY, '--api-secret', LK_API_SECRET,
      '--room', m.livekitRoom, '--video-publishers', '2', '--subscribers', '3',
      '--video-resolution', 'medium', '--layout', '3x3', '--duration', `${lkDurSec}s`,
    ]);
    lkProcs.push({ cname, child });
  }

  console.log(`  [L3] Waiting 8s for ${rooms * 5} participants to stabilize...`);
  await sleep(8000);

  for (const m of meetings) {
    const s = await apiJson(API_DIRECT, `/api/meetings/${m.meetingId}/recording/start`, { method: 'POST', token: m.token, body: {} });
    const eid = s.data?.recording?.egressId || s.data?.egressId;
    if (s.ok && eid) egressIds.push({ meeting: m, egressId: eid });
    else console.log(`  [L3] Start recording failed for ${m.meetingId}: HTTP ${s.status}`);
    await sleep(900);
  }
  console.log(`  [L3] Active Egress recordings started: ${egressIds.length}/${rooms}. Running ${minutes}-minute endurance loop...`);

  const egListRes = await sh('bash', ['-lc', "docker ps --format '{{.Names}}' | grep -i egress"], 5000);
  const egNames = egListRes.stdout ? egListRes.stdout.split('\n').filter(Boolean) : ['balicall-egress'];

  const timeline = [];
  let aiOkTotal = 0, aiReqTotal = 0, oomCount = 0;
  let httpsOkTotal = 0, httpsReqTotal = 0;

  for (let min = 1; min <= minutes; min++) {
    const cycleStart = performance.now();
    const [rW, rQ06, rQ17, pb10] = await Promise.all([
      sendTranscribe({ url: 'http://127.0.0.1:8001/v1/audio/transcriptions', key: process.env.STT_API_KEY || '', model: 'small', audioBuf: audio.buffer }),
      sendTranscribe({ url: 'http://10.0.11.59:8006/v1/audio/transcriptions', key: process.env.QWEN_STT_API_KEY || '', model: 'qwen3-asr-0.6b', audioBuf: audio.buffer }),
      sendTranscribe({ url: 'http://127.0.0.1:8022/v1/audio/transcriptions', key: qwen17Key, model: 'qwen3-asr-1.7b', audioBuf: audio.buffer }),
      runRangeTest(API_HTTPS, pbMeetingId, 10),
    ]);
    aiReqTotal += 3;
    aiOkTotal += (rW.ok ? 1 : 0) + (rQ06.ok ? 1 : 0) + (rQ17.ok ? 1 : 0);
    if (rW.oom || rQ06.oom || rQ17.oom) oomCount++;
    httpsReqTotal += 10;
    httpsOkTotal += pb10.ok;

    const [ds, gpu, nodeProc, dio] = await Promise.all([
      sampleDockerStats(['balicall-livekit', ...egNames]),
      sampleGpu(),
      sampleProcessRss('node server/index\\.js|node index\\.js'),
      sampleDiskIo(),
    ]);
    const lkCpu = round(ds['balicall-livekit']?.cpuPct || 0, 1);
    const egCpu = round(egNames.reduce((a, n) => a + (ds[n]?.cpuPct || 0), 0), 1);
    const egMemMiB = round(egNames.reduce((a, n) => a + parseMemMiB(ds[n]?.memRaw), 0), 1);
    const hostMemUsedPct = round(((os.totalmem() - os.freemem()) / os.totalmem()) * 100, 1);

    const snap = {
      minute: min,
      lkCpuPct: lkCpu,
      egCpuPct: egCpu,
      egMemMiB,
      nodeRssMiB: nodeProc.rssMiB,
      hostMemUsedPct,
      gpuUtilPct: gpu?.utilPct ?? null,
      gpuVramMiB: gpu?.vramUsedMiB ?? null,
      gpuTempC: gpu?.tempC ?? null,
      gpuPowerW: gpu?.powerW ?? null,
      diskWriteMBs: dio?.writeMBs ?? null,
      diskUtilPct: dio?.peakUtilPct ?? null,
      aiOk: (rW.ok ? 1 : 0) + (rQ06.ok ? 1 : 0) + (rQ17.ok ? 1 : 0),
      aiMs: { w: rW.ms, q06: rQ06.ms, q17: rQ17.ms },
      https10Ok: pb10.ok,
      https10MiBs: pb10.throughputMiBs,
    };
    timeline.push(snap);
    console.log(`  [L3 Min ${String(min).padStart(2, '0')}/${minutes}] LK=${lkCpu}% | EG=${egCpu}% (${egMemMiB}MiB) | Node=${snap.nodeRssMiB}MiB | HostRAM=${hostMemUsedPct}% | GPU=${snap.gpuUtilPct}% VRAM=${snap.gpuVramMiB}MiB ${snap.gpuTempC}C | DiskW=${snap.diskWriteMBs}MB/s (${snap.diskUtilPct}%) | AI=${snap.aiOk}/3 | HTTPS=${snap.https10Ok}/10 (${snap.https10MiBs}MiB/s)`);

    if (min < minutes) {
      const elapsed = performance.now() - cycleStart;
      const waitMs = Math.max(2000, 60000 - elapsed);
      await sleep(waitMs);
    }
  }

  let stoppedOk = 0;
  for (const item of egressIds) {
    const st = await apiJson(API_DIRECT, `/api/meetings/${item.meeting.meetingId}/recording/stop`, { method: 'POST', token: item.meeting.token, body: {} });
    if (st.ok) stoppedOk++;
  }
  await Promise.all(lkProcs.map((p) => sh('docker', ['rm', '-f', p.cname], 8000)));
  await Promise.all(meetings.map((m) => apiJson(API_DIRECT, `/api/meetings/${m.meetingId}/leave`, { method: 'POST', token: m.token, body: { endMeeting: true } }).catch(() => {})));
  await sleep(5000);

  let totalDropped = 0;
  for (const egName of egNames) {
    const logs = await sh('docker', ['logs', '--since', sinceIso, egName], 15000);
    for (const line of `${logs.stdout}\n${logs.stderr}`.split(/\r?\n/)) {
      if (!egressIds.some((e) => line.includes(e.egressId))) continue;
      const j = line.indexOf('{');
      if (j === -1) continue;
      try {
        const o = JSON.parse(line.slice(j));
        if (o.videoBuffersDropped) totalDropped += Number(o.videoBuffersDropped);
      } catch {}
    }
  }

  await pool.query(`DELETE FROM balicall_meeting_recordings WHERE meeting_id = $1`, [pbMeetingId]).catch(() => {});
  await pool.query(`DELETE FROM balicall_meetings WHERE id = $1`, [pbMeetingId]).catch(() => {});
  await pool.end();
  await s3.send(new DeleteObjectsCommand({ Bucket: bucket, Delete: { Objects: [{ Key: pbKey }] } })).catch(() => {});

  const first = timeline[0] || {};
  const last = timeline[timeline.length - 1] || {};
  const temps = timeline.map((t) => t.gpuTempC).filter((v) => Number.isFinite(v));
  const summary = {
    rooms,
    participants: rooms * 5,
    minutes,
    recordingsStarted: egressIds.length,
    recordingsStoppedOk: stoppedOk,
    totalVideoBuffersDropped: totalDropped,
    aiSuccess: `${aiOkTotal}/${aiReqTotal}`,
    oomCount,
    httpsSuccess: `${httpsOkTotal}/${httpsReqTotal}`,
    egressMemStartToEndMiB: `${first.egMemMiB} -> ${last.egMemMiB} (delta ${round((last.egMemMiB || 0) - (first.egMemMiB || 0), 1)} MiB)`,
    nodeRssStartToEndMiB: `${first.nodeRssMiB} -> ${last.nodeRssMiB} (delta ${round((last.nodeRssMiB || 0) - (first.nodeRssMiB || 0), 1)} MiB)`,
    vramStartToEndMiB: `${first.gpuVramMiB} -> ${last.gpuVramMiB} (delta ${round((last.gpuVramMiB || 0) - (first.gpuVramMiB || 0), 1)} MiB)`,
    gpuTempMinMaxC: temps.length ? `${Math.min(...temps)}C -> ${Math.max(...temps)}C` : null,
  };
  console.log('\n  [L3 SOAK SUMMARY]', JSON.stringify(summary, null, 2));
  return { summary, timeline, createdMeetingIds: meetings.map((m) => m.meetingId) };
}

// ============================================================================
// MAIN
// ============================================================================
async function main() {
  const report = {
    timestamp: new Date().toISOString(),
    host: { hostname: os.hostname(), cpus: os.cpus().length, totalRamGiB: round(os.totalmem() / 1024 ** 3, 1), gpuBaseline: await sampleGpu() },
  };
  const audio = await generateTestAudio();
  try {
    if (shouldRun('audit') || shouldRun('c2')) report.workerAudit = await auditWorkers();
    if (shouldRun('b1')) report.paketB1_activeGpuStress = await runPaketB1(audio);
    if (shouldRun('b2')) report.paketB2_combinedPeak = await runPaketB2(audio);
    if (shouldRun('c1')) report.paketC1_nginxHttps = await runPaketC1();
    if (shouldRun('c2')) report.paketC2_enterpriseAudit = await runPaketC2(report.workerAudit || {});
    if (shouldRun('layer2')) report.layer2_allFeaturesPeak = await runLayer2AllFeatures(audio);
    if (shouldRun('layer3')) report.layer3_soakEndurance = await runLayer3Soak(audio);

    const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
    const ids = [
      ...(report.paketB2_combinedPeak?.createdMeetingIds || []),
      ...(report.layer2_allFeaturesPeak?.createdMeetingIds || []),
      ...(report.layer3_soakEndurance?.createdMeetingIds || []),
    ];
    if (ids.length) {
      await pool.query(`DELETE FROM balicall_meeting_recordings WHERE meeting_id = ANY($1)`, [ids]).catch(() => {});
      await pool.query(`DELETE FROM balicall_meetings WHERE id = ANY($1)`, [ids]).catch(() => {});
    }
    await pool.end();
    const s3 = new S3Client({
      endpoint: process.env.MINIO_ENDPOINT || 'http://127.0.0.1:9000',
      region: process.env.MINIO_REGION || 'us-east-1',
      forcePathStyle: true,
      credentials: { accessKeyId: process.env.MINIO_ACCESS_KEY, secretAccessKey: process.env.MINIO_SECRET_KEY },
    });
    const bucket = process.env.MINIO_BUCKET || 'recordings';
    for (const id of ids) {
      const list = await s3.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: `egress/${id}/` })).catch(() => ({}));
      if (list.Contents?.length) {
        await s3.send(new DeleteObjectsCommand({ Bucket: bucket, Delete: { Objects: list.Contents.map((o) => ({ Key: o.Key })) } })).catch(() => {});
      }
    }
  } finally {
    await unlink(audio.wavPath).catch(() => {});
  }

  await writeFile(OUT_PATH, JSON.stringify(report, null, 2));
  console.log(`\n✅ DONE! Full report saved to: ${OUT_PATH}`);
}

main().catch((err) => {
  console.error('❌ Benchmark error:', err);
  process.exit(1);
});
#!/usr/bin/env node
/**
 * BaliCall Full-Stack Benchmark Suite (Min Spec & Max Capacity)
 *
 * Scenarios:
 *   0  - Idle Baseline (Minimum Spec)
 *   1a - Single Room Realistic (4 video publishers + ramping subscribers)
 *   1b - Single Room Heavy All-Cam + 1 Active Egress Recording
 *   2a - Concurrent Egress Recordings (Default LiveKit CPU guard)
 *   2b - Concurrent Egress Recordings (Physical Hardware Limit / relaxed guard)
 *   3a - Multi-Meeting Concurrent Rooms (5 participants/room, no recording)
 *   3b - Multi-Meeting Mixed Peak (5 active rooms, ramping concurrent recordings)
 *   4  - Concurrent MinIO Proxy Streaming (HTTP 206 Range via Node backend)
 *   cleanup - Clean up all benchmark rooms from Postgres and objects from MinIO
 *
 * Usage:
 *   node server/scripts/benchmark-stack.mjs --scenario=0
 *   node server/scripts/benchmark-stack.mjs --scenario=1a
 *   node server/scripts/benchmark-stack.mjs --scenario=cleanup
 */

import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import os from 'node:os';
import dotenv from 'dotenv';
import pg from 'pg';
import { S3Client, ListObjectsV2Command, DeleteObjectsCommand, PutObjectCommand, HeadObjectCommand } from '@aws-sdk/client-s3';

const execFileAsync = promisify(execFile);
const __dir = dirname(fileURLToPath(import.meta.url));
const SERVER_DIR = join(__dir, '..');
const outArg = process.argv.find((a) => a.startsWith('--out='))?.split('=')[1];
const RESULTS_PATH = outArg ? join(__dir, outArg) : join(__dir, 'benchmark-results.json');
const CPU_SATURATION_PCT = Math.round(os.cpus().length * 80); // 80% of total logical threads

dotenv.config({ path: join(SERVER_DIR, '.env') });

const API_BASE = process.env.BENCH_API_BASE || `http://127.0.0.1:${process.env.PORT || 3001}`;
const DOCKER_NETWORK = process.env.BENCH_DOCKER_NETWORK || 'livekit_livekit';
const LK_DOCKER_URL = process.env.BENCH_LK_DOCKER_URL || 'http://livekit:7880';
const LK_API_KEY = process.env.LIVEKIT_API_KEY || 'devkey';
const LK_API_SECRET = process.env.LIVEKIT_API_SECRET || 'c35dce5eb68185c1ba3b140ab408da916a75c0d297f42c96cbbe5aa362f7b082';
const LK_CLI_IMAGE = process.env.BENCH_LK_CLI_IMAGE || 'livekit/livekit-cli:latest';

const CORE_CONTAINERS = ['balicall-livekit', 'balicall-egress', 'balicall-minio', 'balicall-redis'];
const AI_CONTAINERS = ['balicall2-qwen-1', 'balicall2-whisper-1', 'balicall2-nemotron-1'];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const round = (n, d = 2) => (Number.isFinite(n) ? Number(n.toFixed(d)) : null);

function parseMemToMiB(str) {
  if (!str) return 0;
  const m = String(str).trim().match(/^([\d.]+)\s*([A-Za-z]+)/);
  if (!m) return 0;
  const val = parseFloat(m[1]);
  const unit = m[2].toLowerCase();
  if (unit === 'b') return val / (1024 * 1024);
  if (unit === 'kib' || unit === 'kb') return val / 1024;
  if (unit === 'mib' || unit === 'mb') return val;
  if (unit === 'gib' || unit === 'gb') return val * 1024;
  return val;
}

function parsePct(str) {
  const n = parseFloat(String(str || '0').replace('%', '').trim());
  return Number.isFinite(n) ? n : 0;
}

async function loadResults() {
  if (!existsSync(RESULTS_PATH)) {
    return { generatedAt: new Date().toISOString(), host: {}, scenarios: {}, createdMeetings: [] };
  }
  try {
    return JSON.parse(await readFile(RESULTS_PATH, 'utf8'));
  } catch {
    return { generatedAt: new Date().toISOString(), host: {}, scenarios: {}, createdMeetings: [] };
  }
}

async function saveResults(data) {
  data.updatedAt = new Date().toISOString();
  await writeFile(RESULTS_PATH, JSON.stringify(data, null, 2) + '\n', 'utf8');
}

async function getDockerInfo() {
  const { stdout } = await execFileAsync('docker', ['info', '--format', '{{json .}}'], { timeout: 15000 });
  const info = JSON.parse(stdout);
  return {
    cpus: info.NCPU,
    memTotalMiB: round(info.MemTotal / (1024 * 1024), 1),
    memTotalGiB: round(info.MemTotal / (1024 * 1024 * 1024), 2),
    dockerVersion: info.ServerVersion,
    os: info.OperatingSystem,
  };
}

async function sampleDockerStats() {
  try {
    const { stdout } = await execFileAsync('docker', ['stats', '--no-stream', '--format', '{{json .}}'], { timeout: 15000 });
    const lines = stdout.trim().split(/\r?\n/).filter(Boolean);
    const map = {};
    for (const line of lines) {
      try {
        const row = JSON.parse(line);
        const memParts = String(row.MemUsage || '').split('/');
        map[row.Name] = {
          cpuPct: parsePct(row.CPUPerc),
          memMiB: round(parseMemToMiB(memParts[0]), 1),
          memLimitMiB: round(parseMemToMiB(memParts[1]), 1),
          memPct: parsePct(row.MemPerc),
          netIO: row.NetIO,
          pids: Number(row.PIDs) || 0,
        };
      } catch { /* ignore malformed line */ }
    }
    return map;
  } catch {
    return {};
  }
}

async function sampleHostProcesses() {
  const totalMemMiB = os.totalmem() / (1024 * 1024);
  const freeMemMiB = os.freemem() / (1024 * 1024);
  const hostMemUsedPct = round(((totalMemMiB - freeMemMiB) / totalMemMiB) * 100, 1);

  let nodeRssMiB = null;
  let postgresRssMiB = null;
  let gpuMemUsedMiB = null;
  let gpuUtilPct = null;
  let hostCpuPct = null;

  if (process.platform === 'win32') {
    try {
      const cmd = `$p = Get-Process node,postgres -ErrorAction SilentlyContinue | Group-Object Name | ForEach-Object { [PSCustomObject]@{ Name=$_.Name; MemMiB=[math]::Round(($_.Group | Measure-Object WorkingSet64 -Sum).Sum/1MB,1); Count=$_.Count } }; $p | ConvertTo-Json -Compress`;
      const { stdout } = await execFileAsync('powershell', ['-NoProfile', '-Command', cmd], { timeout: 8000 });
      if (stdout.trim()) {
        const parsed = JSON.parse(stdout.trim());
        const arr = Array.isArray(parsed) ? parsed : [parsed];
        for (const item of arr) {
          if (item.Name === 'node') nodeRssMiB = item.MemMiB;
          if (item.Name === 'postgres') postgresRssMiB = item.MemMiB;
        }
      }
    } catch { /* ignore */ }
  } else if (process.platform === 'linux') {
    try {
      const { stdout } = await execFileAsync('ps', ['-eo', 'comm=,rss='], { timeout: 5000 });
      let nodeKb = 0;
      let pgKb = 0;
      for (const line of stdout.split(/\r?\n/)) {
        const m = line.trim().match(/^(\S+)\s+(\d+)$/);
        if (!m) continue;
        if (m[1] === 'node') nodeKb += Number(m[2]);
        if (m[1] === 'postgres') pgKb += Number(m[2]);
      }
      if (nodeKb > 0) nodeRssMiB = round(nodeKb / 1024, 1);
      if (pgKb > 0) postgresRssMiB = round(pgKb / 1024, 1);
    } catch { /* ignore */ }
    try {
      const { stdout } = await execFileAsync(
        'nvidia-smi',
        ['--query-gpu=memory.used,utilization.gpu', '--format=csv,noheader,nounits'],
        { timeout: 5000 }
      );
      const firstLine = stdout.trim().split(/\r?\n/)[0];
      if (firstLine) {
        const [memStr, utilStr] = firstLine.split(',').map((v) => v.trim());
        if (Number.isFinite(Number(memStr))) gpuMemUsedMiB = Number(memStr);
        if (Number.isFinite(Number(utilStr))) gpuUtilPct = Number(utilStr);
      }
    } catch { /* no nvidia GPU */ }
  }

  return {
    hostMemUsedMiB: round(totalMemMiB - freeMemMiB, 1),
    hostMemFreeMiB: round(freeMemMiB, 1),
    hostMemUsedPct,
    nodeRssMiB,
    postgresRssMiB,
    gpuMemUsedMiB,
    gpuUtilPct,
    hostCpuPct,
  };
}



class ResourceMonitor {
  constructor(intervalMs = 3000) {
    this.intervalMs = intervalMs;
    this.samples = [];
    this.running = false;
    this.timer = null;
  }

  start() {
    this.running = true;
    const tick = async () => {
      if (!this.running) return;
      const [docker, host] = await Promise.all([sampleDockerStats(), sampleHostProcesses()]);
      if (!this.running) return;
      this.samples.push({ ts: new Date().toISOString(), docker, host });
      if (this.running) this.timer = setTimeout(tick, this.intervalMs);
    };
    void tick();
  }

  async stop() {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    // Take one final sample if none collected yet
    if (this.samples.length === 0) {
      const [docker, host] = await Promise.all([sampleDockerStats(), sampleHostProcesses()]);
      this.samples.push({ ts: new Date().toISOString(), docker, host });
    }
    return this.summarize();
  }

  summarize() {
    const byContainer = {};
    let maxCoreCpu = 0;
    let avgCoreCpuSum = 0;
    let maxCoreMem = 0;
    let avgCoreMemSum = 0;
    let maxDockerTotalMem = 0;
    let dockerMemLimitMiB = 0;
    let maxLoadgenCpu = 0;
    let maxLoadgenMem = 0;
    let maxNodeRss = 0;
    let avgNodeRssSum = 0;
    let nodeRssCount = 0;
    let maxPostgresRss = 0;
    let maxHostMemPct = 0;
    let maxGpuMemMiB = null;
    let maxGpuUtilPct = null;

    for (const s of this.samples) {
      let coreCpu = 0;
      let coreMem = 0;
      let dockerTotalMem = 0;
      let loadgenCpu = 0;
      let loadgenMem = 0;

      for (const [name, stat] of Object.entries(s.docker)) {
        if (stat.memLimitMiB > dockerMemLimitMiB) dockerMemLimitMiB = stat.memLimitMiB;
        dockerTotalMem += stat.memMiB;

        if (name.startsWith('lk-bench-')) {
          loadgenCpu += stat.cpuPct;
          loadgenMem += stat.memMiB;
          continue;
        }
        if (CORE_CONTAINERS.includes(name) || name.includes('egress')) {
          coreCpu += stat.cpuPct;
          coreMem += stat.memMiB;
        }
        if (!byContainer[name]) {
          byContainer[name] = { cpuSum: 0, cpuPeak: 0, memSum: 0, memPeak: 0, count: 0 };
        }
        const c = byContainer[name];
        c.cpuSum += stat.cpuPct;
        if (stat.cpuPct > c.cpuPeak) c.cpuPeak = stat.cpuPct;
        c.memSum += stat.memMiB;
        if (stat.memMiB > c.memPeak) c.memPeak = stat.memMiB;
        c.count += 1;
      }

      avgCoreCpuSum += coreCpu;
      if (coreCpu > maxCoreCpu) maxCoreCpu = coreCpu;
      avgCoreMemSum += coreMem;
      if (coreMem > maxCoreMem) maxCoreMem = coreMem;
      if (dockerTotalMem > maxDockerTotalMem) maxDockerTotalMem = dockerTotalMem;
      if (loadgenCpu > maxLoadgenCpu) maxLoadgenCpu = loadgenCpu;
      if (loadgenMem > maxLoadgenMem) maxLoadgenMem = loadgenMem;

      if (s.host.nodeRssMiB != null) {
        avgNodeRssSum += s.host.nodeRssMiB;
        nodeRssCount += 1;
        if (s.host.nodeRssMiB > maxNodeRss) maxNodeRss = s.host.nodeRssMiB;
      }
      if (s.host.postgresRssMiB != null && s.host.postgresRssMiB > maxPostgresRss) {
        maxPostgresRss = s.host.postgresRssMiB;
      }
      if (s.host.hostMemUsedPct > maxHostMemPct) maxHostMemPct = s.host.hostMemUsedPct;
      if (s.host.gpuMemUsedMiB != null && (maxGpuMemMiB == null || s.host.gpuMemUsedMiB > maxGpuMemMiB)) {
        maxGpuMemMiB = s.host.gpuMemUsedMiB;
      }
      if (s.host.gpuUtilPct != null && (maxGpuUtilPct == null || s.host.gpuUtilPct > maxGpuUtilPct)) {
        maxGpuUtilPct = s.host.gpuUtilPct;
      }
    }

    const n = Math.max(1, this.samples.length);
    const containers = {};
    for (const [name, c] of Object.entries(byContainer)) {
      containers[name] = {
        avgCpuPct: round(c.cpuSum / c.count, 1),
        peakCpuPct: round(c.cpuPeak, 1),
        avgMemMiB: round(c.memSum / c.count, 1),
        peakMemMiB: round(c.memPeak, 1),
      };
    }

    return {
      sampleCount: this.samples.length,
      coreStack: {
        avgCpuPct: round(avgCoreCpuSum / n, 1),
        peakCpuPct: round(maxCoreCpu, 1),
        avgMemMiB: round(avgCoreMemSum / n, 1),
        peakMemMiB: round(maxCoreMem, 1),
      },
      dockerVm: {
        peakTotalMemMiB: round(maxDockerTotalMem, 1),
        limitMemMiB: round(dockerMemLimitMiB, 1),
        peakMemPct: dockerMemLimitMiB > 0 ? round((maxDockerTotalMem / dockerMemLimitMiB) * 100, 1) : null,
      },
      loadgen: {
        peakCpuPct: round(maxLoadgenCpu, 1),
        peakMemMiB: round(maxLoadgenMem, 1),
      },
      host: {
        avgNodeRssMiB: nodeRssCount ? round(avgNodeRssSum / nodeRssCount, 1) : null,
        peakNodeRssMiB: maxNodeRss || null,
        peakPostgresRssMiB: maxPostgresRss || null,
        peakHostMemPct: maxHostMemPct,
        peakGpuMemUsedMiB: maxGpuMemMiB,
        peakGpuUtilPct: maxGpuUtilPct,
      },
      containers,
    };
  }
}

async function apiJson(path, { method = 'GET', token, body, timeoutMs = 15000 } = {}) {
  const t0 = performance.now();
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${API_BASE}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const latencyMs = round(performance.now() - t0, 1);
  const data = await res.json().catch(() => null);
  return { ok: res.ok, status: res.status, data, latencyMs };
}

async function createBenchMeeting(roomName, hostIndex = 1) {
  const res = await apiJson('/api/token', {
    method: 'POST',
    body: {
      roomName,
      employeeId: `BT-BNCH${hostIndex}`,
      employeeName: `Bench Host ${hostIndex}`,
      department: 'Benchmark',
    },
  });
  if (!res.ok || !res.data?.meetingId) {
    throw new Error(`Failed to create meeting ${roomName}: HTTP ${res.status} ${JSON.stringify(res.data)}`);
  }
  return {
    meetingId: res.data.meetingId,
    roomName: res.data.roomName || roomName,
    livekitRoom: res.data.livekitRoom || `meeting-${res.data.meetingId}`,
    token: res.data.token,
    latencyMs: res.latencyMs,
  };
}

async function endBenchMeeting(meeting) {
  try {
    await apiJson(`/api/meetings/${meeting.meetingId}/leave`, {
      method: 'POST',
      token: meeting.token,
      body: { endMeeting: true },
      timeoutMs: 10000,
    });
  } catch { /* ignore */ }
}

function parseLkOutput(output) {
  const clean = output.replace(/\u001b\[[0-9;]*m/g, '');
  const connectFailures = (clean.match(/could not connect/gi) || []).length;
  const pubErrors = (clean.match(/failed to publish|error publishing|failed to connect/gi) || []).length;

  // Match Subscriber summaries Total row:
  // │ Total │ 6/6 │ 950.9kbps (317.0kbps avg) │ 0 (0%) │ 0 │
  const totalMatch = clean.match(/Total\s*│\s*(\d+)\/(\d+)\s*│\s*([^│]+)│\s*(\d+)\s*\(([\d.]+)%\)\s*│\s*(\d+)/);
  let tracksReceived = null;
  let tracksExpected = null;
  let totalBitrate = null;
  let pktLossCount = 0;
  let pktLossPct = 0;
  let subErrors = 0;

  if (totalMatch) {
    tracksReceived = Number(totalMatch[1]);
    tracksExpected = Number(totalMatch[2]);
    totalBitrate = totalMatch[3].trim();
    pktLossCount = Number(totalMatch[4]);
    pktLossPct = parseFloat(totalMatch[5]);
    subErrors = Number(totalMatch[6]);
  }
  return {
    connectFailures,
    pubErrors,
    tracksReceived,
    tracksExpected,
    totalBitrate,
    pktLossCount,
    pktLossPct,
    subErrors,
  };
}

function spawnLkLoadTest({
  name,
  room,
  videoPublishers = 0,
  audioPublishers = 0,
  subscribers = 0,
  videoResolution = 'medium',
  layout = '3x3',
  duration = '25s',
  numPerSecond = 8,
  noSimulcast = false,
}) {
  const containerName = `lk-bench-${name}-${Date.now().toString(36)}`;
  const args = [
    'run', '--rm',
    '--name', containerName,
    '--network', DOCKER_NETWORK,
    LK_CLI_IMAGE,
    'load-test',
    '--url', LK_DOCKER_URL,
    '--api-key', LK_API_KEY,
    '--api-secret', LK_API_SECRET,
    '--room', room,
    '--video-publishers', String(videoPublishers),
    '--audio-publishers', String(audioPublishers),
    '--subscribers', String(subscribers),
    '--video-resolution', videoResolution,
    '--layout', layout,
    '--num-per-second', String(numPerSecond),
    '--duration', duration,
  ];
  if (noSimulcast) args.push('--no-simulcast');

  const child = spawn('docker', args, { windowsHide: true });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (d) => { stdout += d.toString(); });
  child.stderr.on('data', (d) => { stderr += d.toString(); });

  const done = new Promise((resolve) => {
    child.on('close', (code) => {
      resolve({
        code,
        containerName,
        stdout,
        stderr,
        parsed: parseLkOutput(stdout + '\n' + stderr),
      });
    });
  });

  const kill = async () => {
    try {
      await execFileAsync('docker', ['rm', '-f', containerName], { timeout: 10000 });
    } catch { /* ignore */ }
    try { child.kill(); } catch { /* ignore */ }
  };

  return { containerName, child, done, kill };
}

function sumEgressStats(containers) {
  let cpu = 0;
  let mem = 0;
  for (const [name, c] of Object.entries(containers || {})) {
    if (name.includes('egress')) {
      cpu += c.peakCpuPct || 0;
      mem += c.peakMemMiB || 0;
    }
  }
  return { peakCpuPct: round(cpu, 1), peakMemMiB: round(mem, 1) };
}

async function getEgressLogMetrics(sinceIso, egressIds) {
  try {
    const ps = await execFileAsync('docker', ['ps', '--format', '{{.Names}}'], { timeout: 8000 });
    const egNames = ps.stdout.split(/\r?\n/).map((s) => s.trim()).filter((n) => n.includes('egress'));
    const targets = egNames.length ? egNames : ['balicall-egress'];
    let combined = '';
    for (const cname of targets) {
      const { stdout, stderr } = await execFileAsync('docker', ['logs', '--since', sinceIso, cname], {
        timeout: 15000,
        maxBuffer: 10 * 1024 * 1024,
      });
      combined += `${stdout}\n${stderr}\n`;
    }
    const lines = combined.split(/\r?\n/);
    const result = {};
    for (const id of egressIds) {
      result[id] = { status: 'UNKNOWN', avgCPU: null, maxCPU: null, maxMemoryMB: null, videoBuffersDropped: 0, error: null, durationSec: null };
    }
    for (const line of lines) {
      for (const id of egressIds) {
        if (!line.includes(id)) continue;
        if (line.includes('egress_complete')) result[id].status = 'EGRESS_COMPLETE';
        if (line.includes('egress_failed')) result[id].status = 'EGRESS_FAILED';
        if (line.includes('egress_aborted')) result[id].status = 'EGRESS_ABORTED';
        const jsonStart = line.indexOf('{');
        if (jsonStart === -1) continue;
        try {
          const obj = JSON.parse(line.slice(jsonStart));
          if (obj.egressID !== id && !line.includes(`"${id}"`)) continue;
          if (obj.avgCPU !== undefined) result[id].avgCPU = round(Number(obj.avgCPU), 3);
          if (obj.maxCPU !== undefined) result[id].maxCPU = round(Number(obj.maxCPU), 3);
          if (obj.maxMemory !== undefined) result[id].maxMemoryMB = round(Number(obj.maxMemory) / (1024 * 1024), 1);
          if (obj.videoBuffersDropped !== undefined) result[id].videoBuffersDropped = Number(obj.videoBuffersDropped);
          if (obj.status) result[id].status = obj.status;
          if (obj.error) result[id].error = obj.error;
          if (obj.duration !== undefined) result[id].durationSec = round(Number(obj.duration), 2);
        } catch { /* ignore */ }
      }
    }
    return result;
  } catch (err) {
    return { _logError: err.message };
  }
}

async function waitForRecordingReady(meetingId, timeoutMs = 45000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const res = await apiJson(`/api/meetings/${meetingId}/recording`, { timeoutMs: 8000 });
    if (res.ok && res.data?.hasRecording && res.data?.recordingSize > 0) {
      return {
        ready: true,
        waitMs: Date.now() - t0,
        recordingSize: res.data.recordingSize,
        fileName: res.data.fileName,
        storageProvider: res.data.storageProvider,
      };
    }
    await sleep(1000);
  }
  return { ready: false, waitMs: Date.now() - t0, recordingSize: 0 };
}

async function killStrayLkContainers() {
  try {
    const { stdout } = await execFileAsync('docker', ['ps', '-aq', '--filter', 'name=lk-bench-'], { timeout: 10000 });
    const ids = stdout.trim().split(/\r?\n/).filter(Boolean);
    if (ids.length) {
      await execFileAsync('docker', ['rm', '-f', ...ids], { timeout: 15000 });
    }
  } catch { /* ignore */ }
}

// ============================================================================
// SCENARIO 0: IDLE BASELINE (Minimum Spec)
// ============================================================================
async function runScenario0(results) {
  console.log('\n=== SCENARIO 0: IDLE BASELINE (Minimum Spec, 30s) ===');
  await killStrayLkContainers();
  const dockerInfo = await getDockerInfo();
  const health = await apiJson('/api/health');

  results.host = {
    platform: os.platform(),
    release: os.release(),
    cpuModel: os.cpus()[0]?.model,
    logicalCpus: os.cpus().length,
    totalRamGiB: round(os.totalmem() / (1024 ** 3), 2),
    docker: dockerInfo,
  };

  const monitor = new ResourceMonitor(3000);
  monitor.start();
  await sleep(30000);
  const stats = await monitor.stop();

  const summary = {
    durationSec: 30,
    healthLatencyMs: health.latencyMs,
    healthOk: health.ok && health.data?.livekitStatus === 'reachable' && health.data?.storage?.ready === true,
    stats,
  };
  results.scenarios['0_idle_baseline'] = summary;
  await saveResults(results);
  console.log('Scenario 0 result:', JSON.stringify({
    coreStack: stats.coreStack,
    dockerVm: stats.dockerVm,
    host: stats.host,
    containers: stats.containers,
  }, null, 2));
}

// ============================================================================
// SCENARIO 1A: SINGLE ROOM REALISTIC (4 Video Pubs + Ramping Subscribers)
// ============================================================================
async function runScenario1A(results) {
  console.log('\n=== SCENARIO 1A: SINGLE ROOM REALISTIC (4 Video Pubs + Subscribers) ===');
  await killStrayLkContainers();
  const stepResults = [];
  let stopReason = 'completed_all_steps';

  for (let totalParticipants = 250; ; totalParticipants += 50) {
    const videoPubs = Math.min(4, totalParticipants);
    const subscribers = Math.max(0, totalParticipants - videoPubs);
    const room = `bench-s1a-p${totalParticipants}-${Date.now().toString(36)}`;
    console.log(`\n[1A] Step ${totalParticipants} participants (${videoPubs} video pubs + ${subscribers} subs)...`);

    const monitor = new ResourceMonitor(2500);
    monitor.start();
    const lk = spawnLkLoadTest({
      name: `s1a-p${totalParticipants}`,
      room,
      videoPublishers: videoPubs,
      subscribers,
      videoResolution: 'medium',
      layout: '3x3',
      duration: '25s',
      numPerSecond: 20,
    });
    const lkRes = await lk.done;
    const stats = await monitor.stop();
    const p = lkRes.parsed;

    const lkCpu = stats.containers['balicall-livekit']?.peakCpuPct ?? 0;
    const lkMem = stats.containers['balicall-livekit']?.peakMemMiB ?? 0;
    const trackRatio = p.tracksExpected > 0 ? round((p.tracksReceived / p.tracksExpected) * 100, 1) : 0;

    const entry = {
      totalParticipants,
      videoPubs,
      subscribers,
      exitCode: lkRes.code,
      tracksReceived: p.tracksReceived,
      tracksExpected: p.tracksExpected,
      trackSuccessPct: trackRatio,
      totalBitrate: p.totalBitrate,
      pktLossCount: p.pktLossCount,
      pktLossPct: p.pktLossPct,
      connectFailures: p.connectFailures,
      subErrors: p.subErrors,
      livekitPeakCpuPct: lkCpu,
      livekitPeakMemMiB: lkMem,
      loadgenPeakCpuPct: stats.loadgen.peakCpuPct,
      loadgenPeakMemMiB: stats.loadgen.peakMemMiB,
      dockerVmPeakMemPct: stats.dockerVm.peakMemPct,
      stats,
    };
    stepResults.push(entry);
    console.log(`[1A] Result (${totalParticipants}p): tracks=${p.tracksReceived}/${p.tracksExpected} (${trackRatio}%), bitrate=${p.totalBitrate}, loss=${p.pktLossPct}%, connFail=${p.connectFailures}, LK_CPU=${lkCpu}%, LK_MEM=${lkMem}MiB, LoadGen_CPU=${stats.loadgen.peakCpuPct}%, DockerMem=${stats.dockerVm.peakMemPct}%`);

    results.scenarios['1a_single_room_realistic'] = { steps: stepResults, stopReason };
    await saveResults(results);

    // Stop criteria
    if (lkRes.code !== 0 || p.connectFailures > 0 || p.subErrors > 0) {
      stopReason = `connection_or_sub_error_at_${totalParticipants}`;
      break;
    }
    if (p.pktLossPct > 2.0 || (p.tracksExpected > 0 && trackRatio < 95)) {
      stopReason = `media_degradation_loss_${p.pktLossPct}pct_at_${totalParticipants}`;
      break;
    }
    if ((stats.dockerVm.peakMemPct ?? 0) >= 88) {
      stopReason = `docker_memory_limit_${stats.dockerVm.peakMemPct}pct_at_${totalParticipants}`;
      break;
    }
    if ((lkCpu + stats.loadgen.peakCpuPct) >= CPU_SATURATION_PCT) {
      stopReason = `host_cpu_saturation_at_${totalParticipants}`;
      break;
    }
    await sleep(5000);
  }

  results.scenarios['1a_single_room_realistic'] = { steps: stepResults, stopReason };
  await saveResults(results);
  console.log('[1A] Finished. Stop reason:', stopReason);
}

// ============================================================================
// SCENARIO 1B: SINGLE ROOM HEAVY ALL-CAM + 1 ACTIVE EGRESS RECORDING
// ============================================================================
async function runScenario1B(results) {
  console.log('\n=== SCENARIO 1B: SINGLE ROOM ALL-CAM + 1 EGRESS RECORDING ===');
  await killStrayLkContainers();
  const stepResults = [];
  let stopReason = 'completed_all_steps';

  for (let pubs = 50; ; pubs += 50) {
    const roomTitle = `bench-s1b-p${pubs}-${Date.now().toString(36)}`;
    const warmupMs = Math.min(25000, Math.ceil((pubs / 25) * 1000) + 4000);
    const durSec = Math.ceil(warmupMs / 1000) + 28;
    console.log(`\n[1B] Step ${pubs} video publishers + 1 Egress grid recording (warmup ${Math.round(warmupMs / 1000)}s, dur ${durSec}s)...`);

    const meeting = await createBenchMeeting(roomTitle, pubs);
    results.createdMeetings.push(meeting.meetingId);
    const sinceIso = new Date().toISOString();

    const monitor = new ResourceMonitor(2500);
    monitor.start();

    const lk = spawnLkLoadTest({
      name: `s1b-p${pubs}`,
      room: meeting.livekitRoom,
      videoPublishers: pubs,
      audioPublishers: Math.min(2, pubs),
      subscribers: 1,
      videoResolution: 'medium',
      layout: '4x4',
      duration: `${durSec}s`,
      numPerSecond: 25,
    });

    await sleep(warmupMs); // wait for all publishers to join before recording
    const startRec = await apiJson(`/api/meetings/${meeting.meetingId}/recording/start`, {
      method: 'POST',
      token: meeting.token,
      body: {},
      timeoutMs: 20000,
    });

    let egressId = startRec.data?.recording?.egressId || null;
    let stopRec = null;
    let recReady = { ready: false, waitMs: 0, recordingSize: 0 };

    if (startRec.ok && egressId) {
      await sleep(22000); // record 22s under load
      stopRec = await apiJson(`/api/meetings/${meeting.meetingId}/recording/stop`, {
        method: 'POST',
        token: meeting.token,
        body: {},
        timeoutMs: 25000,
      });
      recReady = await waitForRecordingReady(meeting.meetingId, 45000);
    }

    const lkRes = await lk.done;
    const stats = await monitor.stop();
    await endBenchMeeting(meeting);
    await sleep(2000);

    const egressLog = egressId ? (await getEgressLogMetrics(sinceIso, [egressId]))[egressId] : null;
    const p = lkRes.parsed;

    const entry = {
      videoPublishers: pubs,
      meetingId: meeting.meetingId,
      egressId,
      startRecOk: startRec.ok,
      startRecStatus: startRec.status,
      startRecLatencyMs: startRec.latencyMs,
      stopRecOk: stopRec?.ok ?? false,
      stopRecLatencyMs: stopRec?.latencyMs ?? null,
      finalizeWaitMs: recReady.waitMs,
      fileReady: recReady.ready,
      fileSizeMB: round((recReady.recordingSize || 0) / (1024 * 1024), 2),
      egressMetrics: egressLog,
      lkParsed: p,
      livekitPeakCpuPct: stats.containers['balicall-livekit']?.peakCpuPct ?? 0,
      egressPeakCpuPct: sumEgressStats(stats.containers).peakCpuPct,
      egressPeakMemMiB: sumEgressStats(stats.containers).peakMemMiB,
      dockerVmPeakMemPct: stats.dockerVm.peakMemPct,
      stats,
    };
    stepResults.push(entry);
    const totalCpu1B = round((stats.coreStack.peakCpuPct ?? 0) + (stats.loadgen.peakCpuPct ?? 0), 1);
    console.log(`[1B] Result (${pubs} cams + rec): recOk=${startRec.ok}, file=${entry.fileSizeMB}MB (wait ${recReady.waitMs}ms), egressAvgCPU=${egressLog?.avgCPU}, maxCPU=${egressLog?.maxCPU}, maxMem=${egressLog?.maxMemoryMB}MB, dropped=${egressLog?.videoBuffersDropped}, LK_CPU=${entry.livekitPeakCpuPct}%, EG_CPU=${entry.egressPeakCpuPct}%, TotalCPU=${totalCpu1B}%, DockerMem=${stats.dockerVm.peakMemPct}%`);

    results.scenarios['1b_single_room_allcam_record'] = { steps: stepResults, stopReason };
    await saveResults(results);

    if (!startRec.ok || !recReady.ready || egressLog?.status === 'EGRESS_FAILED' || egressLog?.status === 'EGRESS_ABORTED') {
      stopReason = `egress_failed_at_${pubs}_cams`;
      break;
    }
    if ((egressLog?.videoBuffersDropped ?? 0) > 0) {
      stopReason = `video_buffers_dropped_${egressLog.videoBuffersDropped}_at_${pubs}_cams`;
      break;
    }
    if (p.connectFailures > 0 || p.pktLossPct > 2.0) {
      stopReason = `webrtc_degradation_at_${pubs}_cams`;
      break;
    }
    if ((stats.dockerVm.peakMemPct ?? 0) >= 88) {
      stopReason = `docker_memory_limit_${stats.dockerVm.peakMemPct}pct_at_${pubs}_cams`;
      break;
    }
    if (totalCpu1B >= CPU_SATURATION_PCT) {
      stopReason = `host_cpu_saturation_at_${pubs}_cams`;
      break;
    }
    await sleep(6000);
  }

  results.scenarios['1b_single_room_allcam_record'] = { steps: stepResults, stopReason };
  await saveResults(results);
  console.log('[1B] Finished. Stop reason:', stopReason);
}

// ============================================================================
// SCENARIO 2A / 2B: CONCURRENT EGRESS RECORDINGS
// ============================================================================
async function runScenario2(results, { mode = '2a', startStep = 0, maxSteps = 10 }) {
  const key = mode === '2a' ? '2a_concurrent_recording_default' : '2b_concurrent_recording_physical_max';
  const startCount = startStep > 0 ? startStep : (mode === '2b' ? 4 : 1);
  const memStopThreshold = mode === '2b' ? 96 : 90;
  console.log(`\n=== SCENARIO ${mode.toUpperCase()}: CONCURRENT EGRESS RECORDINGS (${startCount}..${maxSteps}) ===`);
  await killStrayLkContainers();
  const stepResults = [];
  let stopReason = 'completed_all_steps';

  for (let count = startCount; count <= maxSteps; count++) {
    console.log(`\n[${mode.toUpperCase()}] Testing ${count} concurrent Egress recordings...`);
    const sinceIso = new Date().toISOString();
    const meetings = [];
    const lkProcs = [];

    const monitor = new ResourceMonitor(2500);
    monitor.start();

    // 1. Create N meetings & start lightweight video publisher in each room
    for (let i = 0; i < count; i++) {
      const m = await createBenchMeeting(`bench-${mode}-c${count}-r${i + 1}-${Date.now().toString(36)}`, i + 1);
      meetings.push(m);
      results.createdMeetings.push(m.meetingId);
      lkProcs.push(spawnLkLoadTest({
        name: `${mode}-c${count}-r${i + 1}`,
        room: m.livekitRoom,
        videoPublishers: 1,
        audioPublishers: 1,
        subscribers: 0,
        videoResolution: 'medium',
        duration: `${Math.max(45, count * 2 + 35)}s`,
        numPerSecond: 4,
      }));
    }

    await sleep(6000); // wait for publishers to connect

    // 2. Trigger recording simultaneously across all N rooms
    const startResponses = await Promise.all(
      meetings.map(async (m, idx) => {
        if (mode === '2b' && idx > 0) await sleep(idx * 800);
        const res = await apiJson(`/api/meetings/${m.meetingId}/recording/start`, {
          method: 'POST',
          token: m.token,
          body: {},
          timeoutMs: 30000,
        });
        return { meeting: m, res };
      })
    );

    const started = startResponses.filter((x) => x.res.ok && x.res.data?.recording?.egressId);
    const failedStarts = startResponses.filter((x) => !x.res.ok || !x.res.data?.recording?.egressId).map((x) => ({
      meetingId: x.meeting.meetingId,
      status: x.res.status,
      error: x.res.data?.error || JSON.stringify(x.res.data),
    }));

    const egressIds = started.map((x) => x.res.data.recording.egressId);
    console.log(`[${mode.toUpperCase()}] Started ${started.length}/${count} recordings. Failed starts: ${failedStarts.length}`);

    // 3. Record simultaneously for 22s
    if (started.length > 0) {
      await sleep(22000);
    }

    // 4. Stop all started recordings simultaneously & wait for MinIO upload
    const stopResults = await Promise.all(
      started.map(async (x) => {
        const stopRes = await apiJson(`/api/meetings/${x.meeting.meetingId}/recording/stop`, {
          method: 'POST',
          token: x.meeting.token,
          body: {},
          timeoutMs: 30000,
        });
        const ready = await waitForRecordingReady(x.meeting.meetingId, 60000);
        return {
          meetingId: x.meeting.meetingId,
          egressId: x.res.data.recording.egressId,
          stopOk: stopRes.ok,
          stopLatencyMs: stopRes.latencyMs,
          fileReady: ready.ready,
          finalizeWaitMs: ready.waitMs,
          fileSizeBytes: ready.recordingSize || 0,
          fileSizeMB: round((ready.recordingSize || 0) / (1024 * 1024), 2),
        };
      })
    );

    await Promise.all(lkProcs.map((p) => p.kill()));
    await Promise.all(lkProcs.map((p) => p.done));
    const stats = await monitor.stop();
    await Promise.all(meetings.map((m) => endBenchMeeting(m)));
    await sleep(3000);

    const egressLogs = await getEgressLogMetrics(sinceIso, egressIds);
    const totalDropped = Object.values(egressLogs).reduce((acc, v) => acc + (v?.videoBuffersDropped || 0), 0);
    const abortedOrFailed = Object.values(egressLogs).filter(
      (v) => v?.status === 'EGRESS_FAILED' || v?.status === 'EGRESS_ABORTED'
    ).length;
    const filesReadyCount = stopResults.filter((r) => r.fileReady).length;
    const avgFileSizeMB = filesReadyCount > 0
      ? round(stopResults.reduce((s, r) => s + r.fileSizeMB, 0) / filesReadyCount, 2)
      : 0;
    const avgFinalizeMs = filesReadyCount > 0
      ? round(stopResults.reduce((s, r) => s + r.finalizeWaitMs, 0) / filesReadyCount, 0)
      : 0;

    const entry = {
      requestedConcurrent: count,
      startedCount: started.length,
      failedStarts,
      filesReadyCount,
      abortedOrFailedCount: abortedOrFailed,
      totalVideoBuffersDropped: totalDropped,
      avgFileSizeMB,
      estMBPerMinutePerRecording: avgFileSizeMB > 0 ? round(avgFileSizeMB * (60 / 22), 2) : null,
      avgFinalizeWaitMs: avgFinalizeMs,
      egressPeakCpuPct: stats.containers['balicall-egress']?.peakCpuPct ?? 0,
      egressPeakMemMiB: stats.containers['balicall-egress']?.peakMemMiB ?? 0,
      minioPeakCpuPct: stats.containers['balicall-minio']?.peakCpuPct ?? 0,
      minioPeakMemMiB: stats.containers['balicall-minio']?.peakMemMiB ?? 0,
      dockerVmPeakMemPct: stats.dockerVm.peakMemPct,
      perRecording: stopResults.map((r) => ({ ...r, egressLog: egressLogs[r.egressId] || null })),
      stats,
    };
    stepResults.push(entry);

    console.log(`[${mode.toUpperCase()}] Result (${count} concurrent): started=${started.length}/${count}, ready=${filesReadyCount}/${count}, dropped=${totalDropped}, aborted=${abortedOrFailed}, EG_CPU=${entry.egressPeakCpuPct}%, EG_MEM=${entry.egressPeakMemMiB}MiB, DockerMem=${stats.dockerVm.peakMemPct}%, avgFile=${avgFileSizeMB}MB, avgFinalize=${avgFinalizeMs}ms`);

    results.scenarios[key] = { steps: stepResults, stopReason };
    await saveResults(results);

    // Check stop criteria
    if (failedStarts.length > 0) {
      stopReason = `egress_rejected_start_at_${count}_concurrent (${failedStarts[0].error})`;
      break;
    }
    if (abortedOrFailed > 0 || filesReadyCount < count) {
      stopReason = `egress_failed_or_aborted_at_${count}_concurrent`;
      break;
    }
    if (totalDropped > 0) {
      stopReason = `video_buffers_dropped_${totalDropped}_at_${count}_concurrent`;
      break;
    }
    if ((stats.dockerVm.peakMemPct ?? 0) >= memStopThreshold) {
      stopReason = `docker_memory_critical_${stats.dockerVm.peakMemPct}pct_at_${count}_concurrent`;
      break;
    }
    await sleep(6000);
  }

  results.scenarios[key] = { steps: stepResults, stopReason };
  await saveResults(results);
  console.log(`[${mode.toUpperCase()}] Finished. Stop reason:`, stopReason);
}

// ============================================================================
// SCENARIO 3A: MULTI-MEETING CONCURRENT ROOMS (No Recording)
// ============================================================================
async function runScenario3A(results) {
  console.log('\n=== SCENARIO 3A: MULTI-MEETING CONCURRENT ROOMS (5 participants/room, no rec) ===');
  await killStrayLkContainers();
  const steps = [10, 25, 50, 75, 100, 125, 150, 175, 200];
  const stepResults = [];
  let stopReason = 'completed_all_steps';

  for (const roomCount of steps) {
    console.log(`\n[3A] Testing ${roomCount} concurrent rooms (${roomCount * 5} total participants: ${roomCount * 2} video pubs + ${roomCount * 3} subs)...`);
    const monitor = new ResourceMonitor(2500);
    monitor.start();

    const procs = [];
    for (let i = 0; i < roomCount; i++) {
      procs.push(spawnLkLoadTest({
        name: `s3a-n${roomCount}-r${i + 1}`,
        room: `bench-s3a-n${roomCount}-r${i + 1}-${Date.now().toString(36)}`,
        videoPublishers: 2,
        subscribers: 3,
        videoResolution: 'medium',
        layout: '3x3',
        duration: '20s',
        numPerSecond: 8,
      }));
    }

    const lkResults = await Promise.all(procs.map((p) => p.done));
    const stats = await monitor.stop();

    let totalTracksRec = 0;
    let totalTracksExp = 0;
    let totalConnFail = 0;
    let totalSubErr = 0;
    let maxPktLossPct = 0;
    let nonZeroExits = 0;

    for (const r of lkResults) {
      if (r.code !== 0) nonZeroExits++;
      totalTracksRec += r.parsed.tracksReceived || 0;
      totalTracksExp += r.parsed.tracksExpected || 0;
      totalConnFail += r.parsed.connectFailures || 0;
      totalSubErr += r.parsed.subErrors || 0;
      if ((r.parsed.pktLossPct || 0) > maxPktLossPct) maxPktLossPct = r.parsed.pktLossPct;
    }

    const trackSuccessPct = totalTracksExp > 0 ? round((totalTracksRec / totalTracksExp) * 100, 1) : 0;
    const lkCpu = stats.containers['balicall-livekit']?.peakCpuPct ?? 0;
    const lkMem = stats.containers['balicall-livekit']?.peakMemMiB ?? 0;

    const entry = {
      roomCount,
      participantsPerRoom: 5,
      totalParticipants: roomCount * 5,
      totalVideoPubs: roomCount * 2,
      totalSubscribers: roomCount * 3,
      tracksReceived: totalTracksRec,
      tracksExpected: totalTracksExp,
      trackSuccessPct,
      maxPktLossPct,
      totalConnFail,
      totalSubErr,
      nonZeroExits,
      livekitPeakCpuPct: lkCpu,
      livekitPeakMemMiB: lkMem,
      redisPeakCpuPct: stats.containers['balicall-redis']?.peakCpuPct ?? 0,
      loadgenPeakCpuPct: stats.loadgen.peakCpuPct,
      loadgenPeakMemMiB: stats.loadgen.peakMemMiB,
      dockerVmPeakMemPct: stats.dockerVm.peakMemPct,
      stats,
    };
    stepResults.push(entry);
    console.log(`[3A] Result (${roomCount} rooms / ${roomCount * 5}p): tracks=${totalTracksRec}/${totalTracksExp} (${trackSuccessPct}%), maxLoss=${maxPktLossPct}%, connFail=${totalConnFail}, LK_CPU=${lkCpu}%, LK_MEM=${lkMem}MiB, LoadGen_CPU=${stats.loadgen.peakCpuPct}%, DockerMem=${stats.dockerVm.peakMemPct}%`);

    results.scenarios['3a_multi_meeting_no_record'] = { steps: stepResults, stopReason };
    await saveResults(results);

    if (nonZeroExits > 0 || totalConnFail > 0 || totalSubErr > 0 || maxPktLossPct > 2.0 || trackSuccessPct < 95) {
      stopReason = `degradation_at_${roomCount}_rooms`;
      break;
    }
    if ((stats.dockerVm.peakMemPct ?? 0) >= 88) {
      stopReason = `docker_memory_limit_${stats.dockerVm.peakMemPct}pct_at_${roomCount}_rooms`;
      break;
    }
    if ((lkCpu + stats.loadgen.peakCpuPct) >= CPU_SATURATION_PCT) {
      stopReason = `host_cpu_saturation_at_${roomCount}_rooms`;
      break;
    }
    await sleep(6000);
  }

  results.scenarios['3a_multi_meeting_no_record'] = { steps: stepResults, stopReason };
  await saveResults(results);
  console.log('[3A] Finished. Stop reason:', stopReason);
}

// ============================================================================
// SCENARIO 3B: MULTI-MEETING MIXED PEAK (5 Active Rooms x 5p + Ramping Recs)
// ============================================================================
async function runScenario3B(results) {
  console.log('\n=== SCENARIO 3B: MULTI-MEETING MIXED PEAK (Open-Ramp N Rooms x 5p + N Recordings -> 80% CPU) ===');
  await killStrayLkContainers();
  const stepResults = [];
  let stopReason = 'completed_all_steps';

  for (let activeRooms = 5; ; activeRooms += (activeRooms < 15 ? 5 : activeRooms === 15 ? 3 : 2)) {
    const recCount = activeRooms;
    console.log(`\n[3B] Testing ${activeRooms} active rooms (${activeRooms * 5} participants) with ${recCount} simultaneous recordings...`);
    const sinceIso = new Date().toISOString();
    const meetings = [];
    const lkProcs = [];

    const monitor = new ResourceMonitor(2500);
    monitor.start();

    for (let i = 0; i < activeRooms; i++) {
      const m = await createBenchMeeting(`bench-s3b-rec${recCount}-r${i + 1}-${Date.now().toString(36)}`, i + 1);
      meetings.push(m);
      results.createdMeetings.push(m.meetingId);
      lkProcs.push(spawnLkLoadTest({
        name: `s3b-rec${recCount}-r${i + 1}`,
        room: m.livekitRoom,
        videoPublishers: 2,
        audioPublishers: 1,
        subscribers: 3,
        videoResolution: 'medium',
        layout: '3x3',
        duration: '40s',
        numPerSecond: 8,
      }));
    }

    await sleep(7000);

    // Start recording staggered across all `recCount` rooms
    const recTargets = meetings.slice(0, recCount);
    const startResponses = await Promise.all(
      recTargets.map(async (m, idx) => {
        if (idx > 0) await sleep(idx * 800);
        const r = await apiJson(`/api/meetings/${m.meetingId}/recording/start`, {
          method: 'POST',
          token: m.token,
          body: {},
          timeoutMs: 30000,
        });
        return { meeting: m, res: r };
      })
    );

    const started = startResponses.filter((x) => x.res.ok && x.res.data?.recording?.egressId);
    const failedStarts = startResponses.filter((x) => !x.res.ok).map((x) => ({
      meetingId: x.meeting.meetingId,
      status: x.res.status,
      error: x.res.data?.error || JSON.stringify(x.res.data),
    }));
    const egressIds = started.map((x) => x.res.data.recording.egressId);

    if (started.length > 0) await sleep(22000);

    const stopResults = await Promise.all(
      started.map(async (x) => {
        const stopRes = await apiJson(`/api/meetings/${x.meeting.meetingId}/recording/stop`, {
          method: 'POST',
          token: x.meeting.token,
          body: {},
          timeoutMs: 30000,
        });
        const ready = await waitForRecordingReady(x.meeting.meetingId, 60000);
        return {
          meetingId: x.meeting.meetingId,
          egressId: x.res.data.recording.egressId,
          stopOk: stopRes.ok,
          fileReady: ready.ready,
          finalizeWaitMs: ready.waitMs,
          fileSizeMB: round((ready.recordingSize || 0) / (1024 * 1024), 2),
        };
      })
    );

    await Promise.all(lkProcs.map((p) => p.kill()));
    const lkResults = await Promise.all(lkProcs.map((p) => p.done));
    const stats = await monitor.stop();
    await Promise.all(meetings.map((m) => endBenchMeeting(m)));
    await sleep(3000);

    const egressLogs = await getEgressLogMetrics(sinceIso, egressIds);
    const totalDropped = Object.values(egressLogs).reduce((acc, v) => acc + (v?.videoBuffersDropped || 0), 0);
    const filesReadyCount = stopResults.filter((r) => r.fileReady).length;

    const entry = {
      activeRooms,
      totalParticipants: activeRooms * 5,
      requestedRecordings: recCount,
      startedRecordings: started.length,
      failedStarts,
      filesReadyCount,
      totalVideoBuffersDropped: totalDropped,
      livekitPeakCpuPct: stats.containers['balicall-livekit']?.peakCpuPct ?? 0,
      egressPeakCpuPct: sumEgressStats(stats.containers).peakCpuPct,
      egressPeakMemMiB: sumEgressStats(stats.containers).peakMemMiB,
      dockerVmPeakMemPct: stats.dockerVm.peakMemPct,
      perRecording: stopResults.map((r) => ({ ...r, egressLog: egressLogs[r.egressId] || null })),
      stats,
    };
    stepResults.push(entry);
    const totalCpu3B = round((stats.coreStack.peakCpuPct ?? 0) + (stats.loadgen.peakCpuPct ?? 0), 1);
    console.log(`[3B] Result (${activeRooms} rooms / ${activeRooms * 5}p + ${recCount} recs): started=${started.length}/${recCount}, ready=${filesReadyCount}/${recCount}, dropped=${totalDropped}, LK_CPU=${entry.livekitPeakCpuPct}%, EG_CPU=${entry.egressPeakCpuPct}%, TotalCPU=${totalCpu3B}%, EG_MEM=${entry.egressPeakMemMiB}MiB, DockerMem=${stats.dockerVm.peakMemPct}%`);

    results.scenarios['3b_multi_meeting_mixed_peak'] = { steps: stepResults, stopReason };
    await saveResults(results);

    if (failedStarts.length > 0 || filesReadyCount < recCount || totalDropped > 0 || (stats.dockerVm.peakMemPct ?? 0) >= 88) {
      stopReason = `limit_reached_at_${activeRooms}rooms_${recCount}recs`;
      break;
    }
    if (totalCpu3B >= CPU_SATURATION_PCT) {
      stopReason = `host_cpu_saturation_at_${activeRooms}rooms_${recCount}recs`;
      break;
    }
    await sleep(6000);
  }

  results.scenarios['3b_multi_meeting_mixed_peak'] = { steps: stepResults, stopReason };
  await saveResults(results);
  console.log('[3B] Finished. Stop reason:', stopReason);
}

// ============================================================================
// SCENARIO 4: CONCURRENT MINIO PROXY STREAMING (HTTP 206 Range via Node)
// ============================================================================
async function runScenario4(results) {
  console.log('\n=== SCENARIO 4: CONCURRENT MINIO PROXY STREAMING (HTTP 206 Range via Node.js) ===');
  const s3 = new S3Client({
    endpoint: process.env.MINIO_ENDPOINT || 'http://127.0.0.1:9000',
    region: process.env.MINIO_REGION || 'us-east-1',
    forcePathStyle: true,
    credentials: {
      accessKeyId: process.env.MINIO_ACCESS_KEY || 'balicall-minio',
      secretAccessKey: process.env.MINIO_SECRET_KEY || 'balicall-minio-secret-2026',
    },
  });
  const bucket = process.env.MINIO_BUCKET || 'recordings';
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });

  // Upload a 32 MiB test payload directly to MinIO and register a benchmark recording row
  const testMeeting = await createBenchMeeting(`bench-s4-stream-${Date.now().toString(36)}`, 99);
  results.createdMeetings.push(testMeeting.meetingId);
  const sizeBytes = 32 * 1024 * 1024; // 32 MiB
  const objectKey = `egress/${testMeeting.meetingId}/bench-stream-32mb.mp4`;
  const payload = Buffer.alloc(sizeBytes, 0x42);
  // Write a valid MP4 ftyp header at start
  Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32]).copy(payload, 0);

  const tUpload = performance.now();
  await s3.send(new PutObjectCommand({
    Bucket: bucket,
    Key: objectKey,
    Body: payload,
    ContentType: 'video/mp4',
  }));
  const uploadMs = round(performance.now() - tUpload, 1);
  console.log(`[4] Uploaded 32 MiB test MP4 to MinIO (${objectKey}) in ${uploadMs} ms (${round(32 / (uploadMs / 1000), 1)} MiB/s)`);

  // Insert DB record so GET /api/meetings/:id/recording/download proxies it from MinIO
  await pool.query(
    `INSERT INTO balicall_meetings (id, room_name, status) VALUES ($1, $2, 'active') ON CONFLICT (id) DO NOTHING`,
    [testMeeting.meetingId, testMeeting.roomName]
  );
  await pool.query(
    `INSERT INTO balicall_meeting_recordings (egress_id, meeting_id, room_name, livekit_room, storage_provider, bucket, object_key, file_size, status, ended_at)
     VALUES ($1, $2, $3, $4, 'minio', $5, $6, $7, 'completed', NOW())
     ON CONFLICT (egress_id) DO NOTHING`,
    [`EG_BENCH_S4_${Date.now().toString(36)}`, testMeeting.meetingId, testMeeting.roomName, testMeeting.livekitRoom, bucket, objectKey, sizeBytes]
  );

  const preHost = await sampleHostProcesses();
  const stepResults = [];
  let stopReason = 'completed';

  for (let conc = 40; ; conc += 40) {
    console.log(`\n[4] Running ${conc} parallel HTTP 206 Range streams (8 MiB each, total ${conc * 8} MiB)...`);
    const monitor = new ResourceMonitor(1000);
    monitor.start();
    const t0 = performance.now();

    const chunkBytes = 8 * 1024 * 1024; // 8 MiB range per client
    const tasks = Array.from({ length: conc }, async (_, idx) => {
      const start = (idx % 4) * chunkBytes;
      const end = start + chunkBytes - 1;
      const reqStart = performance.now();
      try {
        const res = await fetch(`${API_BASE}/api/meetings/${testMeeting.meetingId}/recording/download`, {
          headers: { Range: `bytes=${start}-${end}` },
          signal: AbortSignal.timeout(60000),
        });
        const ttfbMs = performance.now() - reqStart;
        let received = 0;
        for await (const chunk of res.body) received += chunk.length;
        const totalMs = performance.now() - reqStart;
        return { ok: res.status === 206 && received === chunkBytes, status: res.status, received, ttfbMs, totalMs };
      } catch (err) {
        return { ok: false, status: 0, received: 0, ttfbMs: 0, totalMs: performance.now() - reqStart, error: err.message };
      }
    });

    const outcomes = await Promise.all(tasks);
    const wallSec = (performance.now() - t0) / 1000;
    const stats = await monitor.stop();

    const okCount = outcomes.filter((o) => o.ok).length;
    const totalBytes = outcomes.reduce((s, o) => s + o.received, 0);
    const throughputMiBs = round((totalBytes / (1024 * 1024)) / wallSec, 1);
    const sortedMs = outcomes.map((o) => o.totalMs).sort((a, b) => a - b);
    const p95Ms = round(sortedMs[Math.min(sortedMs.length - 1, Math.floor(sortedMs.length * 0.95))], 1);
    const avgTtfbMs = round(outcomes.reduce((s, o) => s + o.ttfbMs, 0) / outcomes.length, 1);

    const entry = {
      concurrency: conc,
      chunkMiBPerClient: 8,
      totalTransferredMiB: round(totalBytes / (1024 * 1024), 1),
      okCount,
      failedCount: conc - okCount,
      wallSec: round(wallSec, 2),
      throughputMiBs,
      avgTtfbMs,
      p95TotalMs: p95Ms,
      nodeRssBeforeMiB: preHost.nodeRssMiB,
      nodeRssPeakMiB: stats.host.peakNodeRssMiB,
      minioPeakCpuPct: stats.containers['balicall-minio']?.peakCpuPct ?? 0,
      minioPeakMemMiB: stats.containers['balicall-minio']?.peakMemMiB ?? 0,
    };
    stepResults.push(entry);
    console.log(`[4] Result (${conc} streams): ok=${okCount}/${conc}, throughput=${throughputMiBs} MiB/s, avgTTFB=${avgTtfbMs}ms, p95=${p95Ms}ms, NodeRSS=${preHost.nodeRssMiB}->${entry.nodeRssPeakMiB}MiB, MinIO_CPU=${entry.minioPeakCpuPct}%`);
    if (okCount < conc) { stopReason = `stream_error_at_${conc}`; break; }
    if (p95Ms > 15000) { stopReason = `latency_gt_15s_at_${conc}`; break; }
    if ((entry.nodeRssPeakMiB ?? 0) >= 4096) { stopReason = `node_rss_4gb_at_${conc}`; break; }
    if ((stats.coreStack.peakCpuPct ?? 0) >= CPU_SATURATION_PCT) { stopReason = `cpu_80pct_at_${conc}`; break; }
    await sleep(2000);
  }
  console.log('[4] Finished. Stop reason:', stopReason);

  await endBenchMeeting(testMeeting);
  await pool.end();

  results.scenarios['4_minio_proxy_streaming'] = {
    upload32MiBMs: uploadMs,
    uploadMiBs: round(32 / (uploadMs / 1000), 1),
    steps: stepResults,
  };
  await saveResults(results);
}

// ============================================================================
// CLEANUP: Remove all benchmark data from PostgreSQL and MinIO
// ============================================================================
async function runCleanup(results) {
  console.log('\n=== CLEANUP: Removing benchmark rooms from PostgreSQL & MinIO ===');
  await killStrayLkContainers();

  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  const s3 = new S3Client({
    endpoint: process.env.MINIO_ENDPOINT || 'http://127.0.0.1:9000',
    region: process.env.MINIO_REGION || 'us-east-1',
    forcePathStyle: true,
    credentials: {
      accessKeyId: process.env.MINIO_ACCESS_KEY || 'balicall-minio',
      secretAccessKey: process.env.MINIO_SECRET_KEY || 'balicall-minio-secret-2026',
    },
  });
  const bucket = process.env.MINIO_BUCKET || 'recordings';

  // Find all benchmark meetings in DB or recorded in results
  const dbRows = await pool.query(`SELECT id FROM balicall_meetings WHERE room_name LIKE 'bench-%'`);
  const meetingIds = new Set([...(results.createdMeetings || []), ...dbRows.rows.map((r) => r.id)]);

  // Also check balicall_meeting_recordings with room_name LIKE 'bench-%'
  const recRows = await pool.query(`SELECT DISTINCT meeting_id FROM balicall_meeting_recordings WHERE room_name LIKE 'bench-%'`);
  for (const r of recRows.rows) meetingIds.add(r.meeting_id);

  let deletedObjects = 0;
  for (const id of meetingIds) {
    const listed = await s3.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: `egress/${id}/` }));
    const keys = (listed.Contents || []).map((o) => ({ Key: o.Key }));
    if (keys.length > 0) {
      await s3.send(new DeleteObjectsCommand({ Bucket: bucket, Delete: { Objects: keys } }));
      deletedObjects += keys.length;
    }
  }

  const idArr = [...meetingIds];
  let deletedRecs = 0;
  let deletedMeetings = 0;
  if (idArr.length > 0) {
    const r1 = await pool.query(`DELETE FROM balicall_meeting_recordings WHERE meeting_id = ANY($1::text[])`, [idArr]);
    deletedRecs = r1.rowCount || 0;
    const r2 = await pool.query(`DELETE FROM balicall_meetings WHERE id = ANY($1::text[])`, [idArr]);
    deletedMeetings = r2.rowCount || 0;
  }

  await pool.end();
  console.log(`Cleanup complete: deleted ${deletedObjects} MinIO objects, ${deletedRecs} recording rows, ${deletedMeetings} meeting rows.`);
}

// ============================================================================
// MAIN
// ============================================================================
const arg = process.argv.find((a) => a.startsWith('--scenario='))?.split('=')[1] || '0';
const startStepArg = Number(process.argv.find((a) => a.startsWith('--start-step='))?.split('=')[1] || 0);
const maxStepsArg = Number(process.argv.find((a) => a.startsWith('--max-steps='))?.split('=')[1] || 0);

const results = await loadResults();
try {
  if (arg === '0') await runScenario0(results);
  else if (arg === '1a') await runScenario1A(results);
  else if (arg === '1b') await runScenario1B(results);
  else if (arg === '2a') await runScenario2(results, { mode: '2a', startStep: startStepArg, maxSteps: maxStepsArg || 10 });
  else if (arg === '2b') await runScenario2(results, { mode: '2b', startStep: startStepArg, maxSteps: maxStepsArg || 14 });
  else if (arg === '3a') await runScenario3A(results);
  else if (arg === '3b') await runScenario3B(results);
  else if (arg === '4') await runScenario4(results);
  else if (arg === 'cleanup') await runCleanup(results);
  else {
    console.error(`Unknown scenario: ${arg}`);
    process.exitCode = 1;
  }
} catch (err) {
  console.error('Benchmark error:', err);
  process.exitCode = 1;
}

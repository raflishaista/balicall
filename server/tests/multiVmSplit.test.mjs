import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { loadConfig, isLocalOrPrivateHost } from '../config.js';
import { attachLiveSttProxies } from '../liveSttProxy.js';

test('private LAN model VM hosts are accepted while public internet hosts remain rejected', () => {
  assert.equal(isLocalOrPrivateHost('127.0.0.1'), true);
  assert.equal(isLocalOrPrivateHost('10.0.11.59'), true);
  assert.equal(isLocalOrPrivateHost('10.11.0.79'), true);
  assert.equal(isLocalOrPrivateHost('192.168.1.50'), true);
  assert.equal(isLocalOrPrivateHost('172.20.0.5'), true);
  assert.equal(isLocalOrPrivateHost('8.8.8.8'), false);
  assert.equal(isLocalOrPrivateHost('172.32.0.1'), false);

  const secret = 's'.repeat(40);
  const config = loadConfig({
    LIVEKIT_URL: 'ws://10.11.0.78:7880',
    LIVEKIT_INTERNAL_URL: 'ws://10.11.0.78:7880',
    QWEN_GGUF_STT_BASE_URL: 'http://10.0.11.59:8012/v1',
    QWEN_GGUF_LIVE_URL: '/qwen-gguf-live/asr',
    QWEN_GGUF_LIVE_SECRET: secret,
    QWEN_GGUF_LIVE_HEALTH_URL: 'http://10.0.11.59:8013/health',
    QWEN_Q8_BATCH_URL: 'http://10.0.11.59:8017/v1',
    QWEN_Q8_BATCH_KEY: 'batch-key',
    QWEN_LIVE_STT_URL: '/qwen-live-stt/asr',
    QWEN_LIVE_STT_SECRET: secret,
    QWEN_LIVE_HEALTH_URL: 'http://10.0.11.59:8008/health',
  });
  assert.equal(config.qwenLiveUpstreamUrl, 'ws://10.0.11.59:8008/asr');
  assert.equal(config.qwenGgufLiveUpstreamUrl, 'ws://10.0.11.59:8013/asr');

  assert.throws(
    () => loadConfig({ QWEN_GGUF_STT_BASE_URL: 'http://8.8.8.8:8012/v1' }),
    /local or private LAN/i,
  );
});

test('attachLiveSttProxies relays Qwen Live WebSocket upgrades to remote Models VM worker', { timeout: 7000 }, async t => {
  let forwardedPath;
  const upgradedSockets = new Set();
  const worker = createServer();
  worker.on('upgrade', (request, socket) => {
    upgradedSockets.add(socket);
    socket.once('close', () => upgradedSockets.delete(socket));
    forwardedPath = request.url;
    const accept = createHash('sha1')
      .update(request.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
      .digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    socket.on('data', chunk => {
      if ((chunk[0] & 0x0f) === 0x08) {
        socket.write(Buffer.from([0x88, 0x00]));
        socket.end();
      } else {
        socket.write(Buffer.from([0x82, 0x02, 0x09, 0x0a]));
      }
    });
  });
  worker.listen(0, '127.0.0.1');
  await once(worker, 'listening');

  const server = createServer((_req, res) => res.end('ok'));
  const detach = attachLiveSttProxies(server, {
    qwenLiveSttUrl: '/qwen-live-stt/asr',
    qwenLiveSttSecret: 'q'.repeat(40),
    qwenLiveUpstreamUrl: `ws://127.0.0.1:${worker.address().port}/asr`,
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');

  let client;
  t.after(async () => {
    client?.close();
    for (const s of upgradedSockets) s.destroy();
    detach();
    await new Promise(resolve => server.close(resolve));
    await new Promise(resolve => worker.close(resolve));
  });

  client = new WebSocket(`ws://127.0.0.1:${server.address().port}/qwen-live-stt/asr?ticket=abc.def`);
  await once(client, 'open');
  assert.equal(forwardedPath, '/asr?ticket=abc.def');
  const message = once(client, 'message');
  client.send(new Uint8Array([0x01, 0x02]));
  const [event] = await message;
  assert.deepEqual(Buffer.from(await event.data.arrayBuffer()), Buffer.from([0x09, 0x0a]));
});

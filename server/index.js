import dotenv from 'dotenv';
import { fileURLToPath } from 'node:url';
import { createApp } from './app.js';
import { loadConfig } from './config.js';
import { initDb } from './db.js';
import { initAuthDb } from './authStore.js';
import { attachSeaLiveProxy } from './seaLiveProxy.js';
import { attachLiveSttProxies } from './liveSttProxy.js';

dotenv.config({ path: fileURLToPath(new URL('./.env', import.meta.url)) });
const config = loadConfig();
// Finish additive schema migrations before accepting authenticated requests.
if (config.databaseUrl) {
  const ready = await initDb();
  if (config.authEnabled) {
    if (!ready) throw new Error('Database belum siap untuk layanan akun BaliCall.');
    await initAuthDb();
  }
}
const { app, close } = createApp(config);

const server = app.listen(config.port, () => {
  console.log(`====================================================`);
  console.log(`🚀 BaliCall API: http://localhost:${config.port}`);
  console.log(`📡 LiveKit configured: ${config.livekitUrl} (checked by /api/health)`);
  console.log(`🧠 LLM Provider: ${config.llmProvider} (${config.llmModel})`);
  console.log(`🎙️ Speech-to-text: ${config.sttProvider}`);
  console.log(`💾 Meeting storage: ${config.dataFile}`);
  console.log(`🪣 Recording storage: ${config.minioEndpoint ? `MinIO (${config.minioEndpoint} / bucket: ${config.minioBucket})` : `local (${config.livekitRecordingsDir})`}`);
  if (!config.databaseUrl) {
    console.log(`ℹ️ PostgreSQL DATABASE_URL not set in server/.env.`);
  }
  console.log(`====================================================`);
});

const detachSeaLiveProxy = attachSeaLiveProxy(server, config);
const detachLiveSttProxies = attachLiveSttProxies(server, config);
server.on('close', () => { detachSeaLiveProxy(); detachLiveSttProxies(); close(); });

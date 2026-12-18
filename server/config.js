import { SEA_LIVE_MODEL } from './seaLiveConfig.js';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { MING_LIVE_MODEL } from './mingLiveConfig.js';

export const PYANNOTE_JSWOOK = 'pyannote-jswook';
export const QWEN_STT_MODEL = 'qwen3-asr-0.6b';
export const QWEN_17B_BATCH_MODEL = 'qwen3-asr-1.7b';
export const SEA_BATCH_MODEL = 'sea';
export const SEA_KENLM_BATCH_MODEL = 'sea-kenlm';
export const WHISPER_TURBO_ID_MODEL = 'whisper-turbo-id';
export const QWEN_GGUF_MODEL = 'qwen3-asr-0.6b-gguf-q8';

export function isLocalOrPrivateHost(hostname = '') {
  if (['127.0.0.1', 'localhost', '[::1]'].includes(hostname)) return true;
  const ipv4 = hostname.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!ipv4) return false;
  const octets = ipv4.slice(1).map(Number);
  if (octets.some(n => n < 0 || n > 255)) return false;
  const [a, b] = octets;
  return a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31);
}

function deriveAsrUpstreamUrl(explicitUrl, healthUrl, fallbackPort) {
  if (explicitUrl) return explicitUrl;
  if (healthUrl) {
    try {
      const parsed = new URL(healthUrl);
      const wsProto = parsed.protocol === 'https:' ? 'wss:' : 'ws:';
      return `${wsProto}//${parsed.host}/asr`;
    } catch { /* validated later if enabled */ }
  }
  return `ws://127.0.0.1:${fallbackPort}/asr`;
}

export function availableSttModels(config) {
  if (config.qwen17Only) return [];
  const batchOnly = new Set([QWEN_17B_BATCH_MODEL, WHISPER_TURBO_ID_MODEL, SEA_BATCH_MODEL, SEA_KENLM_BATCH_MODEL]);
  const models = config.sttModels?.length ? config.sttModels : (config.sttModel ? [config.sttModel] : []);
  return [...new Set([...models.filter(model => model !== SEA_LIVE_MODEL && model !== MING_LIVE_MODEL && !batchOnly.has(model) && (model !== QWEN_STT_MODEL || config.qwenSttBaseUrl) && (model !== QWEN_GGUF_MODEL || config.qwenGgufSttBaseUrl)),
    ...(config.qwenSttBaseUrl ? [QWEN_STT_MODEL] : []), ...(config.qwenGgufSttBaseUrl ? [QWEN_GGUF_MODEL] : [])])];
}

export function isHttpsRequest(req) {
  if (!req) return false;
  const proto = (req.get?.('x-forwarded-proto') || '').split(',')[0].trim().toLowerCase();
  if (proto) return proto === 'https';
  return Boolean(req.secure) || req.protocol === 'https';
}

export function resolveClientLivekitUrl(config, req) {
  const configured = config?.livekitUrl || 'ws://127.0.0.1:7880';
  if (!req || !isHttpsRequest(req)) return configured;
  const host = (req.get?.('x-forwarded-host') || req.get?.('host') || '').split(',')[0].trim();
  if (!host) return configured;
  if (configured.startsWith('ws://')) {
    return `wss://${host}/livekit`;
  }
  try {
    const parsed = new URL(configured);
    if (parsed.protocol === 'wss:' && parsed.pathname.replace(/\/+$/, '') === '/livekit' && parsed.host !== host) {
      return `wss://${host}/livekit`;
    }
  } catch {}
  return configured;
}

function defaultInternalLivekitUrl(env) {
  if (env.LIVEKIT_INTERNAL_URL) return env.LIVEKIT_INTERNAL_URL;
  if (env.LIVEKIT_URL) {
    try {
      const parsed = new URL(env.LIVEKIT_URL);
      if (parsed.pathname.replace(/\/+$/, '') === '/livekit') return 'ws://127.0.0.1:7880';
    } catch {}
    return env.LIVEKIT_URL;
  }
  return 'ws://127.0.0.1:7880';
}

export function loadConfig(env = process.env) {
  const config = {
    port: Number(env.PORT || 3001),
    // Explicit opt-in keeps existing deployments compatible until account activation is ready.
    authEnabled: env.AUTH_ENABLED === 'true',
    vapidPublicKey: env.VAPID_PUBLIC_KEY || '',
    vapidPrivateKey: env.VAPID_PRIVATE_KEY || '',
    vapidSubject: env.VAPID_SUBJECT || '',
    authCookieSecure: env.AUTH_COOKIE_SECURE !== undefined ? env.AUTH_COOKIE_SECURE === 'true' : env.NODE_ENV === 'production',
    dataFile: env.MEETING_DATA_FILE || fileURLToPath(new URL('./data/meetings.json', import.meta.url)),
    clientDist: fileURLToPath(new URL('../client/dist', import.meta.url)),
    livekitKey: env.LIVEKIT_API_KEY || 'devkey',
    livekitSecret: env.LIVEKIT_API_SECRET || 'secret',
    livekitUrl: env.LIVEKIT_URL || 'ws://127.0.0.1:7880',
    livekitInternalUrl: defaultInternalLivekitUrl(env),
    corsOrigins: (env.CORS_ORIGINS || 'http://localhost:5187,http://127.0.0.1:5187').split(',').map(value => value.trim().replace(/\/+$/, '')).filter(Boolean),
    llmProvider: (env.LLM_PROVIDER || 'office').toLowerCase(),
    llmKey: env.LLM_KEY || env.LLM_API_KEY || '',
    llmBaseUrl: env.LLM_BASE_URL || 'http://10.7.1.21/v1',
    llmModel: env.LLM_MODEL || env.TEXT_MODEL || 'qwen-35b',
    geminiKey: env.GEMINI_API_KEY || '',
    llmTimeoutMs: Number(env.LLM_TIMEOUT_MS || 60000),
    llmRetryCount: Number(env.LLM_RETRY_COUNT ?? 2),
    llmRetryDelayMs: Number(env.LLM_RETRY_DELAY_MS ?? 500),
    llmRetryBudgetMs: Number(env.LLM_RETRY_BUDGET_MS || Math.min(Number(env.LLM_TIMEOUT_MS || 60000) * 2, 120000)),
    sttProvider: env.STT_PROVIDER || 'browser',
    qwen17Only: env.QWEN_17B_ONLY === 'true',
    sttBaseUrl: env.STT_BASE_URL || '',
    sttModel: env.STT_MODEL || '',
    sttModels: (env.STT_MODELS || env.STT_MODEL || '').split(',').map(value => value.trim()).filter(Boolean),
    sttKey: env.STT_API_KEY || '',
    liveSttSecret: env.LIVE_STT_SECRET || '',
    liveSttUrl: env.LIVE_STT_URL || '',
    liveSttHealthUrl: env.LIVE_STT_HEALTH_URL || '',
    liveSttUpstreamUrl: deriveAsrUpstreamUrl(env.LIVE_STT_UPSTREAM_URL, env.LIVE_STT_HEALTH_URL, 8003),
    qwenLiveSttUrl: env.QWEN_LIVE_STT_URL || '',
    qwenLiveSttSecret: env.QWEN_LIVE_STT_SECRET || '',
    qwenLiveHealthUrl: env.QWEN_LIVE_HEALTH_URL || 'http://127.0.0.1:8008/health',
    qwenLiveUpstreamUrl: deriveAsrUpstreamUrl(env.QWEN_LIVE_UPSTREAM_URL, env.QWEN_LIVE_HEALTH_URL, 8008),
    qwenGgufLiveUrl: env.QWEN_GGUF_LIVE_URL || '',
    qwenGgufLiveSecret: env.QWEN_GGUF_LIVE_SECRET || '',
    qwenGgufLiveHealthUrl: env.QWEN_GGUF_LIVE_HEALTH_URL || 'http://127.0.0.1:8013/health',
    qwenGgufLiveUpstreamUrl: deriveAsrUpstreamUrl(env.QWEN_GGUF_LIVE_UPSTREAM_URL, env.QWEN_GGUF_LIVE_HEALTH_URL, 8013),
    seaLiveSttUrl: env.SEA_LIVE_STT_URL || '',
    seaLiveSttSecret: env.SEA_LIVE_STT_SECRET || '',
    seaLiveHealthUrl: env.SEA_LIVE_HEALTH_URL || 'http://127.0.0.1:8010/health',
    seaLiveUpstreamUrl: env.SEA_LIVE_UPSTREAM_URL || 'ws://127.0.0.1:8010/asr',
    seaLivePilotEnabled: env.SEA_LIVE_PILOT_ENABLED === 'true',
    mingLiveSttUrl: env.MING_LIVE_STT_URL || '',
    mingLiveSttSecret: env.MING_LIVE_STT_SECRET || '',
    mingLiveHealthUrl: env.MING_LIVE_HEALTH_URL || 'http://127.0.0.1:8011/health',
    mingLiveUpstreamUrl: deriveAsrUpstreamUrl(env.MING_LIVE_UPSTREAM_URL, env.MING_LIVE_HEALTH_URL, 8011),
    sttDiarization: env.STT_DIARIZATION === 'true',
    sttTimeoutMs: Number(env.STT_TIMEOUT_MS || 20000),

    // fitur upload file meeting recording
    recordingUploadDir: env.RECORDING_UPLOAD_DIR || fileURLToPath(new URL('./data/recording-uploads', import.meta.url)),
    recordingUploadMaxMb: Number(env.RECORDING_UPLOAD_MAX_MB || 500),
    recordingSttUrl: env.RECORDING_STT_URL || '',
    recordingSttModel: env.RECORDING_STT_MODEL || env.STT_MODEL || '',
    recordingSttKey: env.RECORDING_STT_API_KEY || env.STT_API_KEY || '',
    recordingTurboIdUrl: env.RECORDING_TURBO_ID_URL || '',
    recordingTurboIdKey: env.RECORDING_TURBO_ID_API_KEY || '',
    seaBatchSttUrl: env.SEA_BATCH_STT_URL || '',
    seaBatchSttKey: env.SEA_BATCH_API_KEY || '',
    recordingPyannoteUrl: env.RECORDING_PYANNOTE_URL || '',
    recordingPyannoteKey: '',
    recordingDiarization: env.RECORDING_DIARIZATION === 'true',
    recordingPollMs: Number(env.RECORDING_POLL_MS || 5000),
    recordingMaxProcessMin: Number(env.RECORDING_MAX_PROCESS_MIN || 240),
    recordingLlmModels: (env.RECORDING_LLM_MODELS || '').split(',').map(value => value.trim()).filter(Boolean),
    recordingSttModels: (env.RECORDING_STT_MODELS || '').split(',').map(value => value.trim()).filter(Boolean),
    recordingDiarizers: (env.RECORDING_DIARIZERS || '').split(',').map(value => value.trim()).filter(Boolean),
    livekitRecordingsDir: env.LIVEKIT_RECORDINGS_DIR || fileURLToPath(new URL('../infrastructure/livekit/recordings', import.meta.url)),

    // Object Storage (MinIO).
    minioEndpoint: (env.MINIO_ENDPOINT || '').trim().replace(/\/+$/, ''),
    minioEgressEndpoint: (env.MINIO_EGRESS_ENDPOINT || env.MINIO_ENDPOINT || '').trim().replace(/\/+$/, ''),
    minioAccessKey: env.MINIO_ACCESS_KEY || '',
    minioSecretKey: env.MINIO_SECRET_KEY || '',
    minioBucket: (env.MINIO_BUCKET || 'recordings').trim(),
    minioRegion: (env.MINIO_REGION || 'us-east-1').trim(),
    minioForcePathStyle: env.MINIO_FORCE_PATH_STYLE !== 'false',

    qwenSttBaseUrl: env.QWEN_STT_BASE_URL || '',
    qwenGgufSttBaseUrl: env.QWEN_GGUF_STT_BASE_URL || '',
    recordingQwen17Url: env.RECORDING_QWEN_17B_URL || '',
    recordingQwen17Key: '',
    qwenQ8BatchUrl: env.QWEN_Q8_BATCH_URL || '',
    qwenQ8BatchKey: env.QWEN_Q8_BATCH_KEY || '',
    qwenBatchEnabled: env.QWEN_BATCH_ENABLED === 'true',
    qwenBatchEgressMode: env.QWEN_BATCH_EGRESS_MODE || 'web',
    qwenBatchRecordingsDir: env.QWEN_BATCH_RECORDINGS_DIR || '',
    // Operator opt-in only. Keep UI locked until real diarization QC passes.
    qwenDiarizationEnabled: env.QWEN_DIARIZATION_ENABLED === 'true',
    qwenSttKey: env.QWEN_STT_API_KEY || '',
    qwenSttTimeoutMs: Number(env.QWEN_STT_TIMEOUT_MS || 60000),
    databaseUrl: env.DATABASE_URL || '',
    outboundWebhookUrl: env.OUTBOUND_WEBHOOK_URL || '',
    attendanceGraceMs: Number(env.ATTENDANCE_FINALIZE_GRACE_MS ?? 10000),
    itprojectMcpUrl: env.ITPROJECT_MCP_URL || '',
    itprojectMcpToken: env.ITPROJECT_MCP_TOKEN || '',
    itprojectProjectId: env.ITPROJECT_PROJECT_ID || '',
    itprojectTaskTypeId: env.ITPROJECT_TASK_TYPE_ID || '',
    itprojectSprintId: env.ITPROJECT_SPRINT_ID || '',
    itprojectTaskCategoryId: env.ITPROJECT_TASK_CATEGORY_ID || '',
    itprojectTaskStatusName: env.ITPROJECT_TASK_STATUS_NAME || 'To Do',
    itprojectOAuthClientId: env.ITPROJECT_OAUTH_CLIENT_ID || '',
    itprojectOAuthRedirectUri: env.ITPROJECT_OAUTH_REDIRECT_URI || '',
    itprojectOAuthTokenFile: env.ITPROJECT_OAUTH_TOKEN_FILE ||
      fileURLToPath(new URL('./data/itproject-oauth.json', import.meta.url)),
    itprojectProjectCreationTestEnabled:
      env.ITPROJECT_PROJECT_CREATION_TEST_ENABLED === 'true' &&
      env.NODE_ENV !== 'production',
    // Optional Portal BaliTower OAuth 2.0 / OIDC SSO (hidden on UI until PORTAL_OAUTH_ENABLED=true)
    portalOAuthEnabled: env.PORTAL_OAUTH_ENABLED === 'true',
    portalOAuthLabel: (env.PORTAL_OAUTH_LABEL || 'Masuk dengan Portal BaliTower').trim(),
    portalOAuthClientId: (env.PORTAL_OAUTH_CLIENT_ID || '').trim(),
    portalOAuthClientSecret: (env.PORTAL_OAUTH_CLIENT_SECRET || '').trim(),
    portalOAuthAuthorizeUrl: (env.PORTAL_OAUTH_AUTHORIZE_URL || 'https://portal.balitower.co.id/oauth/authorize').trim(),
    portalOAuthTokenUrl: (env.PORTAL_OAUTH_TOKEN_URL || 'https://portal.balitower.co.id/oauth/token').trim(),
    portalOAuthUserInfoUrl: (env.PORTAL_OAUTH_USERINFO_URL !== undefined ? env.PORTAL_OAUTH_USERINFO_URL : 'https://portal.balitower.co.id/api/user').trim(),
    portalOAuthRedirectUri: (env.PORTAL_OAUTH_REDIRECT_URI || '').trim(),
    portalOAuthScopes: (env.PORTAL_OAUTH_SCOPES !== undefined ? env.PORTAL_OAUTH_SCOPES : 'openid profile email').trim(),
    portalAllowedRoles: (env.PORTAL_ALLOWED_ROLES || '').split(',').map(value => value.trim()).filter(Boolean),
    portalAllowedDepartments: (env.PORTAL_ALLOWED_DEPARTMENTS || '').split(',').map(value => value.trim()).filter(Boolean),
    portalSuperAdminRoles: (env.PORTAL_SUPER_ADMIN_ROLES || '').split(',').map(value => value.trim()).filter(Boolean),
    portalOperationsAdminRoles: (env.PORTAL_OPERATIONS_ADMIN_ROLES || '').split(',').map(value => value.trim()).filter(Boolean),
    verifyEmployeeId: env.VERIFY_EMPLOYEE_ID === 'true',
  };
  if (config.portalOAuthEnabled) {
    if (!config.portalOAuthClientId) {
      throw new Error('PORTAL_OAUTH_ENABLED requires PORTAL_OAUTH_CLIENT_ID');
    }
    for (const [field, value] of [
      ['PORTAL_OAUTH_AUTHORIZE_URL', config.portalOAuthAuthorizeUrl],
      ['PORTAL_OAUTH_TOKEN_URL', config.portalOAuthTokenUrl],
      ...(config.portalOAuthUserInfoUrl ? [['PORTAL_OAUTH_USERINFO_URL', config.portalOAuthUserInfoUrl]] : []),
      ...(config.portalOAuthRedirectUri ? [['PORTAL_OAUTH_REDIRECT_URI', config.portalOAuthRedirectUri]] : []),
    ]) {
      let parsed;
      try { parsed = new URL(value); } catch { throw new Error(`${field} must be a valid HTTP(S) URL`); }
      if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error(`${field} must use http or https protocol`);
    }
  }
  if (env.NODE_ENV === 'production' && config.authEnabled && !config.authCookieSecure) throw new Error('Production login requires secure cookies over HTTPS.');
  if ([config.vapidPublicKey, config.vapidPrivateKey, config.vapidSubject].some(Boolean) &&
    (!/^[\w-]{87}$/.test(config.vapidPublicKey) || !/^[\w-]{43}$/.test(config.vapidPrivateKey) || !(/^(mailto:[^\s@]+@[^\s@]+|https:\/\/[^\s]+)$/.test(config.vapidSubject)))) throw new Error('Configure all VAPID keys and a valid mailto/HTTPS subject, or leave all empty.');
  if (!Number.isInteger(config.attendanceGraceMs) || config.attendanceGraceMs < 0 || config.attendanceGraceMs > 30000) throw new Error('ATTENDANCE_FINALIZE_GRACE_MS must be 0–30000 milliseconds');
  if (Boolean(config.liveSttUrl) !== Boolean(config.liveSttSecret) || (config.liveSttSecret && config.liveSttSecret.length < 32)) throw new Error('WhisperLiveKit requires LIVE_STT_URL and LIVE_STT_SECRET of at least 32 characters');
  if (config.liveSttHealthUrl) {
    const health = new URL(config.liveSttHealthUrl);
    if (!['http:', 'https:'].includes(health.protocol) || health.username || health.password || health.search || health.hash) {
      throw new Error('LIVE_STT_HEALTH_URL must be an HTTP(S) URL without credentials, query, or fragment');
    }
  }
  if (Boolean(config.qwenLiveSttUrl) !== Boolean(config.qwenLiveSttSecret) || (config.qwenLiveSttSecret && config.qwenLiveSttSecret.length < 32)) throw new Error('Qwen streaming requires QWEN_LIVE_STT_URL and a secret of at least 32 characters');
  if (config.qwenLiveSttUrl && !/^\/[\w/-]+$/.test(config.qwenLiveSttUrl)) throw new Error('Qwen streaming URL must be a same-origin path');
  if (Boolean(config.seaLiveSttUrl) !== Boolean(config.seaLiveSttSecret) || (config.seaLiveSttSecret && config.seaLiveSttSecret.length < 32)) throw new Error('SEA streaming requires paired URL and secret of at least 32 characters');
  if (config.seaLiveSttUrl && !/^\/[\w/-]+$/.test(config.seaLiveSttUrl)) throw new Error('SEA streaming URL must be a same-origin path');
  if (config.seaLiveSttUrl && config.seaLiveSttUrl !== '/sea-live-stt/asr') throw new Error('SEA streaming must use the production WebSocket proxy route');
  const seaUpstream = new URL(config.seaLiveUpstreamUrl);
  if (!['ws:', 'wss:'].includes(seaUpstream.protocol) || seaUpstream.username || seaUpstream.password || seaUpstream.search || seaUpstream.hash || seaUpstream.pathname !== '/asr') throw new Error('SEA upstream must be a ws/wss /asr URL without credentials or query');
  if (config.sttModel === SEA_LIVE_MODEL) throw new Error('SEA is an optional live model; retain a batch STT_MODEL default');
  if (Boolean(config.mingLiveSttUrl) !== Boolean(config.mingLiveSttSecret) || (config.mingLiveSttSecret && config.mingLiveSttSecret.length < 32)) throw new Error('Ming streaming requires paired URL and secret of at least 32 characters');
  if (config.mingLiveSttUrl && !/^\/[\w/-]+$/.test(config.mingLiveSttUrl)) throw new Error('Ming streaming URL must be a same-origin path');
  if (config.sttModel === MING_LIVE_MODEL) throw new Error('Ming streaming is an optional live model; keep STT_MODEL set to a batch default');
  for (const field of ['llmTimeoutMs', 'sttTimeoutMs', 'qwenSttTimeoutMs']) {
    if (!Number.isFinite(config[field]) || config[field] < 100 || config[field] > 120000) throw new Error(`${field} must be 100–120000 milliseconds`);
  }
  if (!Number.isInteger(config.llmRetryCount) || config.llmRetryCount < 0 || config.llmRetryCount > 3) throw new Error('LLM_RETRY_COUNT must be an integer from 0 to 3');
  if (!Number.isInteger(config.llmRetryDelayMs) || config.llmRetryDelayMs < 0 || config.llmRetryDelayMs > 5000) throw new Error('LLM_RETRY_DELAY_MS must be 0–5000 milliseconds');
  if (!Number.isInteger(config.llmRetryBudgetMs) || config.llmRetryBudgetMs < 100 || config.llmRetryBudgetMs > 120000) throw new Error('LLM_RETRY_BUDGET_MS must be 100–120000 milliseconds');
  if (!['office', 'gemini', 'demo'].includes(config.llmProvider)) throw new Error('Unknown LLM_PROVIDER');
  if (!['browser', 'server'].includes(config.sttProvider)) throw new Error('STT_PROVIDER must be browser or server');
  if (config.sttModel === QWEN_STT_MODEL && !config.qwenSttBaseUrl) throw new Error('Qwen requires QWEN_STT_BASE_URL');
  if (Boolean(config.qwenGgufLiveUrl) !== Boolean(config.qwenGgufLiveSecret) || (config.qwenGgufLiveSecret && config.qwenGgufLiveSecret.length < 32)) throw new Error('Q8 live requires a paired URL and secret of at least 32 characters');
  if (config.qwenGgufLiveUrl && !/^\/[\w/-]+$/.test(config.qwenGgufLiveUrl)) throw new Error('Q8 live URL must be a same-origin path');
  if (config.qwenGgufLiveUrl) { const health = new URL(config.qwenGgufLiveHealthUrl); if (!['http:', 'https:'].includes(health.protocol) || health.username || health.password || health.search || health.hash) throw new Error('Q8 live health must use a valid HTTP(S) address'); }
  if (config.qwenGgufSttBaseUrl) { const url = new URL(config.qwenGgufSttBaseUrl); if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error('Qwen GGUF worker must use a valid HTTP(S) address'); }
  if (config.sttProvider === 'server' && (!config.sttModel || !(config.sttModel === QWEN_STT_MODEL ? config.qwenSttBaseUrl : config.sttBaseUrl))) throw new Error('Server STT requires its endpoint and STT_MODEL');
  if (config.sttModel && !config.sttModels.includes(config.sttModel)) throw new Error('STT_MODELS must include STT_MODEL');
  for (const [field, protocols] of [['livekitUrl', ['ws:', 'wss:']], ['llmBaseUrl', ['http:', 'https:']], ['sttBaseUrl', ['http:', 'https:']], ['qwenSttBaseUrl', ['http:', 'https:']]]) {
    if (config[field] && !protocols.includes(new URL(config[field]).protocol)) throw new Error(`Invalid ${field} protocol`);
  }
  if (env.NODE_ENV === 'production' && (config.livekitKey === 'devkey' || config.livekitSecret === 'secret')) {
    throw new Error('Production requires non-development LiveKit credentials');
  }
  if (!Number.isInteger(config.recordingUploadMaxMb) || config.recordingUploadMaxMb < 1 || config.recordingUploadMaxMb > 5000) throw new Error('RECORDING_UPLOAD_MAX_MB must be an integer from 1 to 5000');
  if (config.qwenQ8BatchUrl) {
    const url = new URL(config.qwenQ8BatchUrl);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || !config.qwenQ8BatchKey) throw new Error('Q8 batch requires a valid HTTP(S) endpoint and a key');
  }
  if (!['web', 'sdk'].includes(config.qwenBatchEgressMode)) throw new Error('QWEN_BATCH_EGRESS_MODE must be web or sdk');
  if (!Number.isInteger(config.recordingPollMs) || config.recordingPollMs < 1000 || config.recordingPollMs > 60000) throw new Error('RECORDING_POLL_MS must be 1000–60000 milliseconds');
  if (!Number.isInteger(config.recordingMaxProcessMin) || config.recordingMaxProcessMin < 1 || config.recordingMaxProcessMin > 1440) throw new Error('RECORDING_MAX_PROCESS_MIN must be an integer from 1 to 1440');
  if (config.recordingSttUrl && !['http:', 'https:'].includes(new URL(config.recordingSttUrl).protocol)) throw new Error('Invalid recordingSttUrl protocol');
  config.recordingLlmModels = [...new Set([config.llmModel, ...config.recordingLlmModels])];
  config.recordingSttModels = [...new Set([config.recordingSttModel, ...config.recordingSttModels].filter(Boolean))]
    .filter(name => (name !== QWEN_STT_MODEL || config.qwenSttBaseUrl)
      && (name !== QWEN_GGUF_MODEL || config.qwenQ8BatchUrl)
      && (name !== QWEN_17B_BATCH_MODEL || config.recordingQwen17Url)
      && (name !== WHISPER_TURBO_ID_MODEL || config.recordingTurboIdUrl)
      && ((name !== SEA_BATCH_MODEL && name !== SEA_KENLM_BATCH_MODEL) || config.seaBatchSttUrl));
  const resolveOptionalBatchWorker = (rawUrl, directKeyRaw, keyFilePath, label) => {
    const url = new URL(rawUrl);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
      throw new Error(`${label} requires a valid HTTP(S) endpoint`);
    }
    const directKey = (directKeyRaw || '').trim();
    if (directKey) return directKey;
    if (keyFilePath) {
      const fromFile = readFileSync(keyFilePath, 'utf8').trim();
      if (!fromFile) throw new Error(`${label} key file is empty`);
      return fromFile;
    }
    return '';
  };
  if (config.seaBatchSttUrl) {
    config.seaBatchSttKey = resolveOptionalBatchWorker(config.seaBatchSttUrl, env.SEA_BATCH_API_KEY, env.SEA_BATCH_KEY_FILE, 'SEA batch');
    for (const m of [SEA_BATCH_MODEL, SEA_KENLM_BATCH_MODEL]) {
      if (!config.recordingSttModels.includes(m)) config.recordingSttModels.push(m);
    }
  }
  if (config.recordingTurboIdUrl) {
    config.recordingTurboIdKey = resolveOptionalBatchWorker(config.recordingTurboIdUrl, env.RECORDING_TURBO_ID_API_KEY, env.RECORDING_TURBO_ID_KEY_FILE, 'Whisper Turbo ID');
    if (!config.recordingSttModels.includes(WHISPER_TURBO_ID_MODEL)) config.recordingSttModels.push(WHISPER_TURBO_ID_MODEL);
  }
  if (config.recordingQwen17Url) {
    config.recordingQwen17Key = resolveOptionalBatchWorker(config.recordingQwen17Url, env.RECORDING_QWEN_17B_API_KEY, env.RECORDING_QWEN_17B_KEY_FILE, 'Qwen 1.7B batch');
    if (!config.recordingSttModels.includes(QWEN_17B_BATCH_MODEL)) config.recordingSttModels.push(QWEN_17B_BATCH_MODEL);
  }
  if (config.qwenSttBaseUrl && !config.recordingSttModels.includes(QWEN_STT_MODEL)) config.recordingSttModels.push(QWEN_STT_MODEL);
  if (config.qwenQ8BatchUrl && !config.recordingSttModels.includes(QWEN_GGUF_MODEL)) config.recordingSttModels.push(QWEN_GGUF_MODEL);
  for (const name of [...config.recordingLlmModels, ...config.recordingSttModels]) {
    if (!/^[\w.\-:/]{1,64}$/.test(name)) throw new Error(`Invalid model name in recording model list: ${name}`);
  }
  config.recordingDiarizers = ['none', ...new Set(config.recordingDiarizers.filter(name => ['pyannote', 'nemotron'].includes(name)))];
  if (config.recordingPyannoteUrl) {
    const url = new URL(config.recordingPyannoteUrl);
    const directKey = (env.RECORDING_PYANNOTE_API_KEY || '').trim();
    if (!['http:', 'https:'].includes(url.protocol)
      || url.username || url.password || url.search || url.hash || (!env.RECORDING_PYANNOTE_KEY_FILE && !directKey)) {
      throw new Error('Recording Pyannote requires a valid HTTP(S) endpoint and a key or key file');
    }
    config.recordingPyannoteKey = directKey || readFileSync(env.RECORDING_PYANNOTE_KEY_FILE, 'utf8').trim();
    if (!config.recordingPyannoteKey) throw new Error('Recording Pyannote key is empty');
    if (config.recordingSttModels.includes('small')) config.recordingDiarizers.push(PYANNOTE_JSWOOK);
  }

  // Validate MinIO configuration
  if (config.minioEndpoint) {
    const minioUrl = new URL(config.minioEndpoint);
    if (!['http:', 'https:'].includes(minioUrl.protocol)) {
      throw new Error('MINIO_ENDPOINT must use http or https protocol');
    }
    if (!config.minioAccessKey || !config.minioSecretKey) {
      throw new Error('MINIO_ENDPOINT requires MINIO_ACCESS_KEY and MINIO_SECRET_KEY');
    }
    if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(config.minioBucket)) {
      throw new Error('MINIO_BUCKET must be a valid S3 bucket name (lowercase letters, numbers, dots, or hyphens)');
    }
    const egressUrl = new URL(config.minioEgressEndpoint);
    if (!['http:', 'https:'].includes(egressUrl.protocol)) {
      throw new Error('MINIO_EGRESS_ENDPOINT must use http or https protocol');
    }
  }
  if (config.qwen17Only) {
    if (!config.qwenLiveSttUrl || !config.recordingQwen17Url) throw Error('Missing Qwen 1.7B endpoint');
    config.sttProvider = env.STT_PROVIDER === 'browser' ? 'browser' : 'server';
    config.sttModel = 'qwen3-asr-1.7b-live';
    config.sttModels=[config.sttModel];
    config.recordingSttModel = QWEN_17B_BATCH_MODEL;
    config.recordingSttModels = config.recordingQwen17Url ? [QWEN_17B_BATCH_MODEL] : [];
    config.recordingDiarizers = ['none', 'nemotron'];
    config.recordingDiarization = true;
    config.qwenBatchEnabled = false;
    config.sttDiarization = false;
  }
  return config;
}

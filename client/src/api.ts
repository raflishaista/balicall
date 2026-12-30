export const API_BASE = (import.meta.env?.VITE_API_BASE_URL || '/api').replace(/\/+$/, '');
export const AUTH_EXPIRED_EVENT = 'balicall:auth-expired';
let csrfToken: string | null = null;
export function setAuthCsrfToken(token: string | null) { csrfToken = token; }

export class ApiError extends Error {
  status: number;
  requestId?: string;
  code?: string;
  data?: unknown;
  constructor(message: string, status = 0, requestId?: string, code?: string, data?: unknown) {
    super(message);
    this.status = status;
    this.requestId = requestId;
    this.code = code;
    this.data = data;
  }
  get retryable() { return this.status === 0 || this.status === 408 || this.status === 429 || this.status >= 500; }
}

export function featureError(feature:string,error:unknown) {
  const message=error instanceof ApiError&&error.status>=500?'Layanan mengalami gangguan. Coba lagi; jika berulang, hubungi admin.':error instanceof Error?error.message:'Coba lagi atau hubungi admin.';
  const reference=error instanceof ApiError&&error.requestId?` Referensi: ${error.requestId}.`:'';
  return `${feature} gagal. ${message}${reference}`;
}

export async function apiRequest<T>(path: string, options: RequestInit = {}, timeoutMs = 35000): Promise<T> {
  let response: Response;
  try {
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
    const headers = new Headers(options.headers);
    if (options.body && typeof options.body === 'string' && !headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json');
    }
    if (csrfToken && !['GET', 'HEAD', 'OPTIONS'].includes((options.method || 'GET').toUpperCase())) headers.set('X-CSRF-Token', csrfToken);
    response = await fetch(`${API_BASE}${path}`, { ...options, headers, credentials: 'include', signal });
  } catch (err) {
    const isTimeout = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
    if (isTimeout) {
      throw new ApiError('Permintaan melewati batas waktu. Server terlalu lama merespons, silakan coba kembali.');
    }
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      throw new ApiError('Tidak ada koneksi internet. Periksa jaringan Anda lalu coba kembali.');
    }
    throw new ApiError('Gagal terhubung ke server BaliCall. Periksa koneksi jaringan atau status server lalu coba kembali.');
  }
  const data = await response.json().catch(() => null);
  return readApiResponse<T>(path, response.status, data, response.headers.get('X-Request-ID'));
}

function defaultStatusMessage(status: number): string {
  switch (status) {
    case 400: return 'Permintaan tidak valid. Periksa kembali data yang dimasukkan.';
    case 401: return 'Sesi Anda telah berakhir. Silakan masuk kembali.';
    case 403: return 'Anda tidak memiliki izin untuk melakukan tindakan ini.';
    case 404: return 'Data atau ruang rapat yang diminta tidak ditemukan.';
    case 409: return 'Terjadi konflik status pada rapat. Muat ulang halaman lalu coba kembali.';
    case 413: return 'Ukuran berkas terlalu besar untuk diunggah.';
    case 429: return 'Terlalu banyak permintaan dalam waktu singkat. Tunggu beberapa saat lalu coba lagi.';
    default: return `Layanan mengembalikan HTTP ${status}`;
  }
}

function readApiResponse<T>(path: string, status: number, data: { error?: string; requestId?: string; code?: string } | null, requestReference: string | null): T {
  // Older servers also send 401 for missing or expired room tokens.
  const pollAccessError = /^\/meetings\/[^/]+\/polls$/.test(path) && data?.code !== 'AUTH_REQUIRED'
    && (data?.error === 'A meeting token is required' || data?.error === 'Meeting token is invalid or expired');
  if (status === 401 && !pollAccessError && csrfToken && !path.startsWith('/auth/') && typeof window !== 'undefined') window.dispatchEvent(new Event(AUTH_EXPIRED_EVENT));
  if (status < 200 || status >= 300) {
    const reference=requestReference||data?.requestId;
    const requestId=typeof reference==='string'&&/^[a-f0-9-]{36}$/i.test(reference)?reference:undefined;
    const specificServerMsg = status === 503 && typeof data?.error === 'string' && data.error.trim() ? data.error.trim() : null;
    const message = specificServerMsg
      ? `${specificServerMsg}${requestId ? ` Referensi: ${requestId}.` : ''}`
      : status >= 500
        ? `Layanan mengalami gangguan (HTTP ${status}). Coba lagi atau hubungi admin.${requestId?` Referensi: ${requestId}.`:''}`
        : data?.error || defaultStatusMessage(status);
    const code = typeof data?.code === 'string' ? data.code : undefined;
    throw new ApiError(message, status, requestId, code, data);
  }
  if (!data) throw new ApiError('Respons layanan tidak valid', 502);
  return data as T;
}

export type UploadProgress =
  | { phase: 'sending'; fraction: number | null }
  | { phase: 'confirming' };

export function apiUpload<T>(path: string, body: FormData, timeoutMs: number, onProgress: (progress: UploadProgress) => void): Promise<T> {
  return new Promise((resolve, reject) => {
    const request = new XMLHttpRequest();
    const connectionError = () => reject(new ApiError('Koneksi layanan gagal atau melewati batas waktu. Periksa layanan lalu coba kembali.'));
    request.upload.addEventListener('progress', event => {
      const fraction = event.lengthComputable && event.total > 0 ? Math.min(1, event.loaded / event.total) : null;
      onProgress({ phase: 'sending', fraction });
    });
    request.upload.addEventListener('load', () => onProgress({ phase: 'confirming' }));
    request.open('POST', `${API_BASE}${path}`);
    request.withCredentials = true;
    request.responseType = 'json';
    request.timeout = timeoutMs;
    if (csrfToken) request.setRequestHeader('X-CSRF-Token', csrfToken);
    request.addEventListener('load', () => {
      try {
        resolve(readApiResponse<T>(path, request.status, request.response, request.getResponseHeader('X-Request-ID')));
      } catch (error) {
        reject(error);
      }
    });
    request.addEventListener('error', connectionError);
    request.addEventListener('timeout', connectionError);
    request.addEventListener('abort', connectionError);
    request.send(body);
  });
}

export function meetingPath(id: string, endpoint: string) {
  return `/meetings/${encodeURIComponent(id)}/${endpoint}`;
}

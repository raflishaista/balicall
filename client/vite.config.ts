import path from 'node:path'
import os from 'node:os'
import react from '@vitejs/plugin-react'
import { defineConfig, loadEnv } from 'vite'

function workerOrigin(urlValue: string | undefined, fallback: string): string {
  if (!urlValue) return fallback
  try {
    return new URL(urlValue).origin
  } catch {
    return fallback
  }
}

const backendHost = process.env.BACKEND_HOST || '127.0.0.1'
const modelsHost = process.env.MODELS_HOST || '127.0.0.1'

// https://vite.dev/config/
export default defineConfig(({ mode }) => {
  const serverEnv = loadEnv(mode, path.resolve(__dirname, '../server'), '')
  const apiOrigin = `http://127.0.0.1:${serverEnv.PORT || '3001'}`
  const workerHost = serverEnv.BALICALL_WORKER_HOST || process.env.BALICALL_WORKER_HOST || '10.0.11.59'
  const livekitInternalRaw = (serverEnv.LIVEKIT_INTERNAL_URL || 'ws://127.0.0.1:7880').replace(/^ws/, 'http')
  const livekitOrigin = workerOrigin(livekitInternalRaw, 'http://127.0.0.1:7880')
  const preserveForwardedHost = (proxy: any) => {
    proxy.on('proxyReq', (proxyReq: any, req: any) => {
      const host = req.headers['x-forwarded-host'] || req.headers.host
      if (host) proxyReq.setHeader('X-Forwarded-Host', host)
    })
  }

  return {
    plugins: [react()],
    resolve: {
      alias: {
        react: path.resolve(__dirname, 'node_modules/react'),
        'react-dom': path.resolve(__dirname, 'node_modules/react-dom'),
      },
      dedupe: ['react', 'react-dom'],
    },
    dedupe: ['react', 'react-dom'],
  },
  optimizeDeps: {
    include: ['react', 'react-dom', 'react-zoom-pan-pinch', '@livekit/components-react'],
  },
  cacheDir: path.join(os.tmpdir(), 'vite-balicall-client'),
  server: {
    host: '0.0.0.0',
    port: 5187,
    strictPort: true,
    proxy: {
      '/api': { target: `http://${backendHost}:3001`, changeOrigin: true },
      '/live-stt': { target: `http://${modelsHost}:8003`, ws: true, rewrite: value => value.replace(/^\/live-stt/, '') },
      '/qwen-live-stt': { target: `http://${modelsHost}:8008`, ws: true, rewrite: value => value.replace(/^\/qwen-live-stt/, '') },
      '/qwen-gguf-live': { target: `http://${modelsHost}:8013`, ws: true, rewrite: value => value.replace(/^\/qwen-gguf-live/, '') },
      '/sea-live-stt': { target: `http://${backendHost}:3001`, ws: true },
      '/ming-live-stt': { target: `http://${modelsHost}:8011`, ws: true, rewrite: value => value.replace(/^\/ming-live-stt/, '') },
    },
    cacheDir: path.join(os.tmpdir(), 'vite-balicall-client'),
    server: {
      host: '0.0.0.0',
      port: 5187,
      strictPort: true,
      allowedHosts: true,
      proxy: {
        '/api': { target: apiOrigin, changeOrigin: true, configure: preserveForwardedHost },
        '/oauth': { target: apiOrigin, changeOrigin: true, configure: preserveForwardedHost },
        '/livekit': {
          target: livekitOrigin,
          changeOrigin: true,
          ws: true,
          rewrite: value => value.replace(/^\/livekit(?=\/|$)/, '') || '/',
        },
        '/live-stt': {
          target: workerOrigin(serverEnv.LIVE_STT_HEALTH_URL, `http://${workerHost}:8003`),
          changeOrigin: true,
          ws: true,
          rewrite: value => value.replace(/^\/live-stt/, ''),
        },
        '/qwen-live-stt': {
          target: workerOrigin(serverEnv.QWEN_LIVE_HEALTH_URL, `http://${workerHost}:8008`),
          changeOrigin: true,
          ws: true,
          rewrite: value => value.replace(/^\/qwen-live-stt/, ''),
        },
        '/qwen-gguf-live': {
          target: workerOrigin(serverEnv.QWEN_GGUF_LIVE_HEALTH_URL, `http://${workerHost}:8013`),
          changeOrigin: true,
          ws: true,
          rewrite: value => value.replace(/^\/qwen-gguf-live/, ''),
        },
        '/sea-live-stt': { target: apiOrigin, changeOrigin: true, ws: true },
        '/ming-live-stt': {
          target: workerOrigin(serverEnv.MING_LIVE_HEALTH_URL, `http://${workerHost}:8011`),
          changeOrigin: true,
          ws: true,
          rewrite: value => value.replace(/^\/ming-live-stt/, ''),
        },
      },
    },
  }
})


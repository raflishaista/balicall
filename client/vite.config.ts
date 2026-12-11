import path from 'node:path'
import os from 'node:os'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

const backendHost = process.env.BACKEND_HOST || '127.0.0.1'
const modelsHost = process.env.MODELS_HOST || '127.0.0.1'

// https://vite.dev/config/
export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      react: path.resolve(__dirname, 'node_modules/react'),
      'react-dom': path.resolve(__dirname, 'node_modules/react-dom'),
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
  },
})


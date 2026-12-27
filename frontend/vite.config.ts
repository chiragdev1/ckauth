import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import path from 'node:path'

const api = process.env.API_PROXY_TARGET ?? 'http://localhost:8080'

// /api is stripped before reaching express, same as the caddy proxy in production,
// so the frontend uses one url scheme everywhere and never needs CORS
export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: { '@': path.resolve(import.meta.dirname, './src') },
  },
  // vite's own cors would answer a preflight before the api could
  preview: { cors: false },
  server: {
    port: 3000,
    cors: false,
    proxy: {
      '/api': {
        target: api,
        rewrite: path => path.replace(/^\/api/, ''),
      },
      // sign in with ckauth's public addresses, unchanged: the same seven as deploy/ckauth.caddy
      '^/(\\.well-known/(openid-configuration|jwks\\.json)|oauth/(authorize|token|userinfo|revoke|logout))(\\?|$)': api,
    },
  },
})

import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// In development the SPA and API share one origin through this proxy, so the session cookie can be
// SameSite=Strict and no CORS configuration is needed. Docker uses nginx for the same purpose.
export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: { '/api': { target: process.env.API_URL ?? 'http://localhost:4000', changeOrigin: false } },
  },
});

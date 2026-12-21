import { fileURLToPath, URL } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

const root = fileURLToPath(new URL('.', import.meta.url));
const API_TARGET = process.env.OKR_API_TARGET ?? 'http://127.0.0.1:20125';

/**
 * Dashboard build config.
 * root = web/ so `build.outDir = 'dist'` emits to web/dist, which is the directory
 * the Fastify server serves as `config.webDistDir`.
 */
export default defineConfig({
  root,
  base: '/',
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    target: 'es2022',
    cssTarget: 'chrome110',
    sourcemap: false,
    chunkSizeWarningLimit: 1200,
    rollupOptions: {
      output: {
        manualChunks: {
          react: ['react', 'react-dom', 'react-router-dom'],
          icons: ['lucide-react'],
        },
      },
    },
  },
  server: {
    port: 5199,
    strictPort: false,
    host: '127.0.0.1',
    proxy: {
      // Keep the browser Host for /admin: the server's CSRF guard compares Origin with
      // the request Host, so rewriting it to the API target breaks every mutation.
      '/admin': { target: API_TARGET },
      '/v1': { target: API_TARGET, changeOrigin: true },
      '/health': { target: API_TARGET, changeOrigin: true },
    },
  },
  preview: {
    port: 5199,
    proxy: {
      '/admin': { target: API_TARGET },
      '/v1': { target: API_TARGET, changeOrigin: true },
    },
  },
});

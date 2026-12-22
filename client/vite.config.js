import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const api = process.env.API_URL || 'http://localhost:3000';

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      '/api': { target: api },
      '/auth': { target: api },
      '/healthz': { target: api },
    },
  },
  worker: { format: 'es' },
  build: { assetsInlineLimit: 0, // the CSP allows no data: fonts

    target: 'es2022',
    chunkSizeWarningLimit: 2000,
  },
});

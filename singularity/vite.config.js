import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { SINGULARITY_CONFIG } from './config.js';

export default defineConfig({
  base: './',
  plugins: [react()],
  server: {
    host: '127.0.0.1',
    port: SINGULARITY_CONFIG.uiPort,
    strictPort: true
  },
  build: {
    target: 'esnext',
    outDir: 'dist'
  }
});

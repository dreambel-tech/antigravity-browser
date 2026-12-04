import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

export default defineConfig({
  publicDir: false,
  build: {
    outDir: 'dist',
    emptyOutDir: false,
    copyPublicDir: false,
    lib: {
      entry: fileURLToPath(new URL('./src/content/overlay.ts', import.meta.url)),
      name: 'AntigravityOverlay',
      formats: ['iife'],
      fileName: () => 'content-overlay.js',
    },
  },
});

import { defineConfig } from 'vite'
export default defineConfig({
  root: 'apps/desktop',
  base: './',
  build: {
    outDir: '../../dist',
    emptyOutDir: true,
    target: 'chrome140',
    // LiveKit ships an indivisible 617 kB ESM bundle (164 kB gzip).
    chunkSizeWarningLimit: 650,
    rollupOptions: {
      output: {
        manualChunks: {
          livekit: ['livekit-client'],
          react: ['react', 'react-dom/client'],
        },
      },
    },
  },
})

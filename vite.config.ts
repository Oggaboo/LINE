import { defineConfig } from 'vite';

// `base: './'` keeps every asset URL relative, for local static serving.
export default defineConfig({
  base: './',
  // recast-navigation ships its WebAssembly inline; pre-bundling breaks its lazy import.
  optimizeDeps: {
    exclude: ['recast-navigation', '@recast-navigation/core', '@recast-navigation/generators', '@recast-navigation/wasm'],
  },
  worker: { format: 'es' },
  build: {
    target: 'es2022',
    chunkSizeWarningLimit: 4096,
    assetsInlineLimit: 0,
    sourcemap: false,
  },
});

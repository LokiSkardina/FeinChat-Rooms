import { defineConfig } from 'vite';

export default defineConfig({
  base: './',
  build: {
    outDir: 'renderer',
    license: { fileName: 'THIRD-PARTY-NOTICES.md' },
    modulePreload: { polyfill: false },
  },
});

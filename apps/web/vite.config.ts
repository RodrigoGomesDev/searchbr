import { defineConfig } from 'vite';

// base './' so the same build works at rodrigogomesdev.github.io/searchbr/ and inside the Mac app.
// In dev, public/idx is a symlink to ../../dist/idx (the index you built locally).
export default defineConfig({
  base: './',
  build: { target: 'es2023', outDir: 'dist', emptyOutDir: true },
  server: { port: 5178 },
});

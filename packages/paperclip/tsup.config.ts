import { defineConfig } from 'tsup'
export default defineConfig({
  entry: ['src/manifest.ts', 'src/worker.ts'],
  format: ['esm'],
  target: 'node22',
  clean: true,
})

import { defineConfig } from 'tsup'
export default defineConfig({
  entry: ['src/index.ts', 'src/tools-export.ts'],
  format: ['esm'],
  target: 'node22',
  dts: true,
  clean: true,
  // shebang is in src/index.ts, no banner needed
  // Bundled internal workspace packages (see packages/gateway/README.md and packages/ext-meta/README.md).
  noExternal: ['@plur-ai/gateway', '@plur-ai/ext-meta'],
})

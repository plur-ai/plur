import { resolve } from 'node:path'
import { defineConfig } from 'vitest/config'

// testTimeout raised from the 5s default for the same reason as packages/claw:
// @plur-ai/core cold-loads the embedder lazily and can exceed 5s under parallel
// suite import. The e2e suite boots a real dsh runtime and runs from its own
// config (vitest.e2e.config.ts), so it is excluded here.
//
// DSH_HOST runs the same suite against another DeepSeek Harness line: point it
// at a directory where `npm install --ignore-scripts @deepseek-ai/dsh@<version>`
// ran, and every `@deepseek-ai/*` import resolves from that installation instead
// of this package's devDependencies (the 0.1 line). One flat installation, so
// the plugin and the host share one Cordis, as they do in a real profile.
const host = process.env.DSH_HOST ? resolve(process.env.DSH_HOST, 'node_modules/@deepseek-ai') : undefined

export default defineConfig({
  resolve: host ? { alias: [{ find: /^@deepseek-ai\/(.*)$/, replacement: `${host}/$1` }] } : {},
  test: {
    globals: true,
    testTimeout: 60000,
    hookTimeout: 60000,
    exclude: ['**/node_modules/**', '**/test/e2e/**'],
    // isolate-home (shared with packages/cli): a temp HOME and no inherited
    // PLUR_PATH for every file. engine.test.ts constructs the real core with
    // the default store path, which opened the real ~/.plur; the CLI suite's
    // real-home guard caught it in CI.
    setupFiles: ['../cli/test/setup/isolate-home.ts'],
  },
})

import { defineConfig } from 'vitest/config'

// Timeouts as in the other adapters: core can load its embedder on first use.
// isolate-home: a temporary HOME and no inherited PLUR_PATH for every file.
export default defineConfig({
  test: {
    testTimeout: 60000,
    hookTimeout: 60000,
    setupFiles: ['../cli/test/setup/isolate-home.ts'],
    env: { PLUR_DISABLE_EMBEDDINGS: '1' },
  },
})

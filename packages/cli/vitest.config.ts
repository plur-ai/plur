import { defineConfig } from 'vitest/config'

// The spawn-heavy suites are EXCLUDED here and run as a separate serial project
// (see the root vitest.config.ts). They are not excluded from the test run —
// only from the fully-parallel pool. Same shape, and the same reasoning, as
// core's PGLITE_SUITES.
//
// Why: each of these files spawns real CLI processes and waits on their exit,
// against fixed 5s/30s timeouts. Vitest runs files in parallel across every
// core, so under a full-workspace run — or alongside a concurrent vitest — the
// spawns contend for CPU and blow their budget while doing nothing wrong.
// Measured: hook-learn-check completes in ~2.6s in isolation against a 5s
// timeout, and fails under load. Four separate work sessions hit it on the same
// day (#786, #788, #790, #791, #792 all disclosed it).
//
// Raising the timeouts was rejected deliberately. It is the same goalpost-move
// that #311 already made once for the embedder (5s → 30s) and that regressed
// anyway, and it has a specific cost: a genuinely hung spawn takes longer to
// report, so the suite gets slower at exactly the moment it should be fastest.
// Serialising removes the contention instead of budgeting for it.
//
// The cost is bounded — these files run one at a time while the rest of
// the CLI suite stays fully parallel — and the benefit is that a red suite
// means something again. A known-flaky baseline is worse than a slow one:
// today a real 55-test breakage was nearly attributed to the change under test
// because the suite's noise floor was not zero.
export const SPAWN_SUITES = [
  'test/hook-learn-check.test.ts',
  'test/hook-session-guard.test.ts',
  'test/list.test.ts',
  'test/tensions-lifecycle.test.ts',
  // Added 2026-08-18: the next members of the same family, observed blowing
  // their 5s spawn budgets across two release-gate runs and one review run,
  // each passing in isolation. Same remedy as #793/#889, for the same reason.
  'test/import.test.ts',
  'test/readonly-commands.test.ts',
  'test/recall.test.ts',
  'test/rescope.test.ts',
  'test/sync.test.ts',
  'test/timeline.test.ts',
  // #1269: spawns every editor hook against a real-HTTP stub, wall-clock timed.
  'test/hook-outbox-flush.test.ts',
  // #1299: spawns status / doctor / outbox / sync against a real-HTTP stub.
  'test/outbox-needs-action.test.ts',
  // 0.21.1 save deadline: spawns learn/forget/feedback against hanging, 401
  // and real-HTTP stubs, wall-clock timed, plus a 13k-engram store.
  'test/save-deadline-outbox.test.ts',
  // 0.25.0: several CLI processes per test against the 5s default, and 1.5s to
  // 3.7s per test in an ordinary CI run, so a busy machine fails them.
  'test/adapter-remote-recall.test.ts',
  'test/folder-ask-nonce-per-answer.test.ts',
  'test/hook-folder-map.test.ts',
  'test/hook-force-exit-lock.test.ts',
  'test/hook-inject-trust.test.ts',
  'test/init-user-settings-1467.test.ts',
  'test/learn-provenance-flags.test.ts',
  'test/remote-row-defaults.test.ts',
  'test/remote.test.ts',
  'test/rescope-enrich-plan.test.ts',
  'test/team-id-roundtrip.test.ts',
]

export default defineConfig({
  test: {
    globals: true,
    exclude: ['**/node_modules/**', '**/dist/**', ...SPAWN_SUITES],
    // Every test file runs against a temp HOME / XDG_CONFIG_HOME with no
    // inherited PLUR_PATH, and the run fails if the real store changed.
    // Keep in sync with the cli-spawn project in the root vitest.config.ts.
    setupFiles: ['test/setup/isolate-home.ts'],
    globalSetup: ['test/setup/real-home-guard.ts'],
  },
})

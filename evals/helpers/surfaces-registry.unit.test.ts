// The self-test of the surfaces tools lives beside its registry, in
// evals/surfaces/surfaces.unit.test.ts. evals/vitest.diagnostics.config.ts
// collects evals/helpers/**/*.unit.test.ts only, so this file brings it in:
//   pnpm exec vitest run --config evals/vitest.diagnostics.config.ts evals/helpers/surfaces-registry.unit.test.ts
import '../surfaces/surfaces.unit.test.js'

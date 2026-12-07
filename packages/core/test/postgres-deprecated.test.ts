/** Core's Postgres store says it is deprecated (#1917); work it notices inside a protected operation starts after the commit (#1257). */
import { afterEach, expect, it, vi } from 'vitest'
import { logger } from '../src/logger.js'
import { PostgresAdapter } from '../src/storage-postgres.js'

const adapter = () => new PostgresAdapter({ connectionString: 'postgres://u@127.0.0.1:1/none', schema: 'public' })
afterEach(() => vi.restoreAllMocks())

it('constructing it warns once per process', () => {
  const warned = vi.spyOn(logger, 'warning').mockImplementation(() => {})
  adapter(); adapter()
  expect(warned.mock.calls.filter(c => /PostgresAdapter.*deprecated/.test(String(c[0])))).toHaveLength(1)
})

it('noticed inside a protected operation, it starts after the commit (#1257)', () => {
  const a = adapter() as any
  const later: Array<() => void> = []
  a.afterCommit = (cb: () => void) => { later.push(cb) }
  a.backfillTokens = vi.fn(async () => 0)
  a.kickTokenBackfill()
  expect(a.backfillTokens).not.toHaveBeenCalled()
  later.forEach(cb => cb())
  expect(a.backfillTokens).toHaveBeenCalledTimes(1)
})

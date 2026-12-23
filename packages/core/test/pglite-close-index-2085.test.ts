/**
 * #2085: `Plur.closeIndex()` closes the PGLite derived index the instance opened.
 *
 * An open PGLite keeps a ref'd emscripten timer alive, so a short-lived process
 * (the CLI) does not exit until the index is closed. closeIndex() first lets
 * the background index work finish, so the index still converges, and the
 * adapter's close() waits for a running sync rather than cutting it off.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { Plur, PGLiteAdapter } from '../src/index.js'

const PGLITE_TIMEOUT = 30_000

describe('Plur.closeIndex() (#2085)', () => {
  let dir: string
  const originalBackend = process.env.PLUR_BACKEND

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'plur-pglite-close-'))
    process.env.PLUR_BACKEND = 'pglite'
  })
  afterEach(() => {
    if (originalBackend === undefined) delete process.env.PLUR_BACKEND
    else process.env.PLUR_BACKEND = originalBackend
    rmSync(dir, { recursive: true, force: true })
  })

  it('waits for the pending index sync, then closes; a second call is a no-op', async () => {
    const plur = new Plur({ path: dir })
    expect(plur.pgliteAdapter).toBeInstanceOf(PGLiteAdapter)
    await plur.learn('closeIndex waits for the background sync', { type: 'behavioral' })
    // No waitForIndex() here: closeIndex() itself drains the sync the write started.
    await plur.closeIndex()
    expect(plur.lastIndexError()).toBeNull()
    await plur.closeIndex()

    // The synced row is on disk: a fresh adapter on the same files sees it.
    const reader = new PGLiteAdapter(join(dir, 'engrams.yaml'), join(dir, 'store.pglite'))
    try {
      expect(await reader.count()).toBe(1)
    } finally {
      await reader.close()
    }
  }, PGLITE_TIMEOUT)

  it('reopens the index on demand after closeIndex()', async () => {
    const plur = new Plur({ path: dir })
    await plur.learn('the index reopens when it is used again', { type: 'behavioral' })
    await plur.closeIndex()
    const hits = await plur.recallHybrid('index reopens')
    expect(hits.length).toBeGreaterThan(0)
    await plur.closeIndex()
  }, PGLITE_TIMEOUT)

  it('adapter close() waits for a running sync instead of closing under it', async () => {
    // The YAML is written without a PGLite index, so the only PGLite here is the adapter under test.
    process.env.PLUR_BACKEND = 'yaml'
    await new Plur({ path: dir }).learn('a sync in flight when the adapter closes', { type: 'behavioral' })
    const adapter = new PGLiteAdapter(join(dir, 'engrams.yaml'), join(dir, 'store.pglite'))
    await adapter.count() // the database is open, so close() has something to close mid-sync
    const sync = adapter.reindex()
    const closed = adapter.close()
    await expect(sync).resolves.toBeUndefined()
    await closed
  }, PGLITE_TIMEOUT)
})

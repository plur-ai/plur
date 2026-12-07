/**
 * An extension's later work is not recorded as the calling client's (#1922).
 *
 * `Plur.withRuntime` stamps every write made inside it with the client's name.
 * An observer runs after the caller's write and may write on its own later, so
 * the engine's hook runner starts it outside that scope.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Plur, type Engram, type PlurExtension } from '../../src/index.js'
import type { HookRunner } from '../../src/extensions/runner.js'
import { writeOf } from './events.js'

let dir: string
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'plur-ext-isolation-')) })
afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

describe('an observer runs outside the caller\'s client runtime', () => {
  it('a write an afterWrite starts from a timer records no client runtime, while the caller\'s own write does', async () => {
    let later!: Promise<Engram>
    const extension: PlurExtension = {
      apiVersion: 1, name: 'rollup', version: '1.0.0',
      hooks: {
        afterWrite() {
          later = new Promise<Engram>((resolve, reject) => {
            setTimeout(() => { plur.learn('Rollup written by an extension after the fact', { type: 'procedural', scope: 'global' }).then(resolve, reject) }, 5)
          })
        },
      },
    }
    const plur: Plur = new Plur({ path: dir, autoDiscover: false, extensions: [extension] })
    const hooks = (plur as unknown as { _hooks: HookRunner })._hooks

    const own = await Plur.withRuntime(plur, { name: 'claude-code', version: '2.1.0' }, async () => {
      const engram = await plur.learn('Written by the calling client', { type: 'procedural', scope: 'global' })
      await hooks.begin({ operation: 'learn' }).afterWrite(writeOf(engram))
      return engram
    })
    const fromExtension = await later

    expect(own.attribution?.runtime).toEqual({ name: 'claude-code', version: '2.1.0' })
    expect(fromExtension.attribution?.runtime).toBeUndefined()
  })
})

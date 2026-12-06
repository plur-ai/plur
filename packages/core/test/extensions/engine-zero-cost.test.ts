/**
 * Rule 9 of docs/design/extensions-v1.md: nothing installed, nothing changes.
 *
 * With no extension, the engine holds no hook runner and its save and read
 * paths never reach the runner module. The module is replaced here by a copy
 * that records every call into it, and a control with one extension proves the
 * recording is live.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const recorded = vi.hoisted(() => ({ calls: [] as string[] }))

vi.mock('../../src/extensions/runner.js', async importOriginal => {
  const mod = await importOriginal<Record<string, unknown>>()
  const out: Record<string, unknown> = { ...mod }
  for (const [name, value] of Object.entries(mod)) {
    if (typeof value !== 'function') continue
    const proto = (value as { prototype?: object }).prototype
    const methods = proto ? Object.getOwnPropertyNames(proto).filter(m => m !== 'constructor') : []
    if (methods.length) {
      // A class: record every method call on its instances.
      for (const method of methods) {
        const original = (proto as Record<string, unknown>)[method]
        if (typeof original !== 'function') continue
        ;(proto as Record<string, unknown>)[method] = function (this: unknown, ...args: unknown[]) {
          recorded.calls.push(`${name}.${method}`)
          return (original as (...a: unknown[]) => unknown).apply(this, args)
        }
      }
    } else {
      out[name] = (...args: unknown[]) => {
        recorded.calls.push(name)
        return (value as (...a: unknown[]) => unknown)(...args)
      }
    }
  }
  return out
})

import { Plur, type PlurExtension } from '../../src/index.js'

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'plur-ext-zero-'))
  recorded.calls.length = 0
})
afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

async function saveAndRead(plur: Plur) {
  const learned = await plur.learn('Deploys run after the database migrations finish', { type: 'procedural', scope: 'global' })
  const recalled = await plur.recallWithMeta('database migrations deploys')
  const injected = await plur.inject('deploy the service after migrations')
  return { learned, recalled, injected }
}

describe('rule 9: nothing installed, nothing changes', () => {
  for (const [label, options] of [['absent', {}], ['empty', { extensions: [] }]] as const) {
    it(`with extensions ${label}, learn, recall and inject never reach the hook runner and results gain no key`, async () => {
      const plur = new Plur({ path: dir, autoDiscover: false, ...options })
      expect((plur as unknown as { _hooks: unknown })._hooks).toBeNull()
      const { learned, recalled, injected } = await saveAndRead(plur)
      expect(recalled.engrams.map(e => e.id)).toContain(learned.id)
      expect(recorded.calls.filter(c => c !== 'createHookRunner')).toEqual([])
      if (label === 'absent') expect(recorded.calls).toEqual([])
      for (const result of [learned, recalled, injected, ...recalled.engrams]) {
        expect(result).not.toHaveProperty('extensions')
        expect(result).not.toHaveProperty('report')
      }
    })
  }

  it('the control: with one extension the engine builds a runner, and the recording sees it', async () => {
    const extension: PlurExtension = { apiVersion: 1, name: 'observer', version: '1.0.0', hooks: {} }
    const plur = new Plur({ path: dir, autoDiscover: false, extensions: [extension] })
    expect((plur as unknown as { _hooks: unknown })._hooks).not.toBeNull()
    expect(recorded.calls).toContain('createHookRunner')
    expect(recorded.calls).toContain('HookRunner._ready')
  })

  it('an extension that only watches is called from learn, recall and inject and changes no result', async () => {
    const seen: string[] = []
    const extension: PlurExtension = {
      apiVersion: 1, name: 'observer', version: '1.0.0',
      hooks: { beforeWrite() { seen.push('beforeWrite'); return { allow: true } }, afterServe(e) { seen.push(`afterServe ${e.operation}`) } },
    }
    const plur = new Plur({ path: dir, autoDiscover: false, extensions: [extension] })
    const { learned, recalled, injected } = await saveAndRead(plur)
    expect(recalled.engrams.map(e => e.id)).toEqual([learned.id])
    expect(injected.injected_ids).toEqual([learned.id])
    expect(injected).not.toHaveProperty('extensions')
    expect(seen).toEqual(['beforeWrite', 'afterServe recall', 'afterServe inject'])
  })

  it('a registration the runner refuses fails the constructor', () => {
    const twin: PlurExtension = { apiVersion: 1, name: 'twin', version: '1.0.0' }
    expect(() => new Plur({ path: dir, autoDiscover: false, extensions: [twin, twin] })).toThrow(/twin/)
  })
})

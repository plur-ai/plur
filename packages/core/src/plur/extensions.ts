import { lstatSync } from 'fs'
import { Plur } from '../index.js'
import { FileAppendLog } from '../append-log.js'
import { withDeadline, DEADLINE_MISSED } from '../deadline.js'
import { approvalsPath } from '../extensions/approvals.js'
import { extensionsSwitchedOff, loadConfiguredExtensions } from '../extensions/loader.js'
import { extensionRecords, extensionsDir } from '../extensions/records.js'
import { createHookRunner, HOOK_LIMITS, type HookRunner } from '../extensions/runner.js'
import { hasExtensionSlot, knownExtensionsPath, readKnownExtensions, rememberExtension, withExtensionSlot } from '../extensions/slots.js'
import type { ExtensionRecords, ExtensionRegistration, PlurExtension, SetupContext } from '../extensions/types.js'
import type { Engram } from '../schemas/engram.js'
import { logger } from '../logger.js'
import { withAsyncLock } from '../store/async-lock.js'

/** How long one extension's `migrate` may take. */
const MIGRATE_LIMIT_MS = 30_000

export interface ExtensionMethods {
  /**
   * The hook runner for an operation in `dir`, loading the configured
   * extensions the first time one is needed. Null when there are none, and in
   * a folder where memory is off or undecided, where nothing is loaded. A
   * change to config.yaml or to the approvals takes effect on the next call.
   */
  /** @internal */ _extensionHooks(dir?: string): Promise<HookRunner | null>

  /** Why configured extensions are not running, one plain line each, as of the last load. */
  extensionProblems(): string[]

  /** How many memories of the primary store carry this extension's slot. */
  countExtensionSlots(name: string): Promise<number>

  /** Remove this extension's slot from every memory of the primary store; returns how many had one. */
  purgeExtensionSlots(name: string): Promise<number>

  /** @internal */ _createHookRunner(extensions: ReadonlyArray<PlurExtension | ExtensionRegistration>): HookRunner | null
  /** @internal */ _recordsOf(extension: string): ExtensionRecords
  /** @internal */ _prepareExtension(extension: PlurExtension, options: Record<string, unknown>, log: SetupContext['log']): void | Promise<void>
}

const stampOf = (path: string): string => {
  const s = lstatSync(path, { throwIfNoEntry: false, bigint: true })
  return s ? `${s.mtimeNs}:${s.size}:${s.ino}` : '-'
}

export const extensionMethods: ExtensionMethods & ThisType<Plur> = {
  async _extensionHooks(dir: string = process.cwd()): Promise<HookRunner | null> {
    if (!this._configExtensions) return this._hooks
    if (extensionsSwitchedOff()) return null
    const config = stampOf(this.paths.config)
    const approvals = stampOf(approvalsPath(this.paths.root))
    if (config === '-' && approvals === '-') return null
    let mode: string
    try { mode = this.resolveFolderPolicy(dir, { readOnly: true }).mode } catch { mode = 'ask' }
    if (mode !== 'on' && mode !== 'remote-only') return null
    const remoteOnly = mode === 'remote-only' || this._remoteOnly !== null
    const key = `${config}|${approvals}|${remoteOnly}`
    if (this._configHooks?.key !== key) {
      const state = { key, problems: [] as string[], runner: Promise.resolve<HookRunner | null>(null) }
      state.runner = (async () => {
        const loaded = await loadConfiguredExtensions(this.paths.root, { remoteOnly, timeoutMs: HOOK_LIMITS.observerMs })
        state.problems.push(...loaded.problems)
        for (const line of loaded.problems) logger.warning(`[plur] ${line}`)
        return this._createHookRunner(loaded.registrations)
      })()
      this._configHooks = state
    }
    return await this._configHooks.runner
  },

  extensionProblems(): string[] {
    return [...(this._configHooks?.problems ?? [])]
  },

  _createHookRunner(extensions: ReadonlyArray<PlurExtension | ExtensionRegistration>): HookRunner | null {
    // Hooks run outside the request's client-runtime scope, so a write an
    // extension starts later is not recorded as the calling client's. They keep
    // the folder binding of the call they run in: what an extension derives
    // from a remote-only folder's memory stays under that folder's rule.
    return createHookRunner(extensions, {
      detachFrom: [Plur._clientRuntime],
      records: name => this._recordsOf(name),
      prepare: (extension, options, log) => this._prepareExtension(extension, options, log),
    })
  },

  _recordsOf(extension: string): ExtensionRecords {
    this._extensionLog ??= new FileAppendLog(extensionsDir(this.paths.root))
    return extensionRecords(this._extensionLog, extension, { now: () => this._now(), remoteOnly: () => this._remoteOnly !== null })
  },

  _prepareExtension(extension: PlurExtension, options: Record<string, unknown>, log: SetupContext['log']): void | Promise<void> {
    const { root } = this.paths
    const { name, version } = extension
    const last = readKnownExtensions(root)[name]?.version
    if (last === version) return
    if (last === undefined || typeof extension.migrate !== 'function') {
      // Remembered so that its slots on memories are known for what they are.
      try { rememberExtension(root, name, version) } catch (err) { log.warn(`could not note its version: ${(err as Error).message}`) }
      return
    }
    return withAsyncLock(knownExtensionsPath(root), async () => {
      // Another process may have migrated while this one waited.
      const from = readKnownExtensions(root)[name]?.version
      if (from === undefined || from === version) return
      const ctx = { extension: { name, version, options }, log, records: this._recordsOf(name) }
      const run = (async () => { await extension.migrate!(from, ctx) })()
      run.catch(() => {})
      if (await withDeadline(run, MIGRATE_LIMIT_MS) === DEADLINE_MISSED) throw new Error(`migrate from ${from} missed its ${MIGRATE_LIMIT_MS} ms time limit`)
      rememberExtension(root, name, version)
    }, { acquireTimeout: MIGRATE_LIMIT_MS + 5_000 })
  },

  async countExtensionSlots(name: string): Promise<number> {
    this._remoteOnlyRefuseLocalStore('Looking for extension data on personal memories (run it outside the remote-only folder)')
    return (await this._primaryStore.load()).filter(e => hasExtensionSlot(e, name)).length
  },

  async purgeExtensionSlots(name: string): Promise<number> {
    this._assertWritable()
    this._remoteOnlyRefuseLocalStore('Removing extension data from personal memories (run it outside the remote-only folder)')
    return await this._withStoreLock(this.paths.engrams, async () => {
      const changed: Engram[] = []
      const corpus = (await this._primaryStore.load()).map(e => {
        if (!hasExtensionSlot(e, name)) return e
        const next = withExtensionSlot(e, name, undefined)
        changed.push(next)
        return next
      })
      await this._updateEngrams(corpus, changed)
      for (const e of changed) {
        this._appendHistory({ event: 'engram_updated', engram_id: e.id, timestamp: this._now().toISOString(), data: { changed: ['structured_data'], cause: 'extension-purge', extension: name } })
      }
      return changed.length
    })
  },
}

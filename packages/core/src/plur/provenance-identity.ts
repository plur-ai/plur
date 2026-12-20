import { metadataOnly } from './folders-policy.js'
import { appendHistory, type HistoryEvent as HistoryEventType } from '../history.js'
import type { Plur } from '../index.js'
import { extensionWriterAls } from './runtime-state.js'
import { logger } from '../logger.js'
import { containsEmail } from '../packs.js'
import { FileProvenanceStore, type ProvenanceStore } from '../provenance-store.js'
import { buildProvenanceRecord, type ProvenanceOptions } from '../provenance.js'
import { isRemoteOnlyQueued } from '../remote-only-rows.js'
import type { Engram } from '../schemas/engram.js'
import { ATTRIBUTION_UNIDENTIFIED } from '../schemas/engram.js'
import { configFileStamp, updateConfigFile } from '../config.js'
import type { LearnContext } from '../types.js'
import type { SourceEntry } from './types.js'

export interface ProvenanceIdentityMethods {
  /** Build a portable provenance record for an engram without storing it. */
  provenanceFor(engramId: string, options?: ProvenanceOptions): Promise<unknown | undefined>

  /** Build and store a provenance record (defaulting to files under PLUR home); returns its reference or undefined. */
  writeProvenance(engramId: string, options?: ProvenanceOptions & { store?: ProvenanceStore }): Promise<string | undefined>

  /** @internal Append a history event stamped with its actor (distinct from engram attribution; never collapse them). */
  _appendHistory(event: HistoryEventType): boolean

  /** @internal Look up derivation ancestors from loaded rows; missing ancestors never fail a save. */
  _ancestorsOf(loaded: Engram[], id: string): string[]

  /** @internal Configured `provenance.identity` or undefined (never falls back to the OS account). */
  _configuredIdentity(): string | undefined

  /** Return who new memories are attributed to and whether that identity was explicitly stated. */
  identity(): { identity: string; stated: boolean }

  /** Set, change, or clear `provenance.identity` for future writes (existing engrams are left unchanged). */
  setIdentity(identity: string | null): { identity: string; stated: boolean; warning?: string }

  /** @internal */
  _provenanceStore(): ProvenanceStore

  /** @internal */
  _afterStoreCommit(callback: () => void): void

  /** @internal */
  _buildSourceEntry(scope: string, context?: LearnContext): SourceEntry
}

export const provenanceIdentityMethods: ProvenanceIdentityMethods & ThisType<Plur> = {
  async provenanceFor(engramId: string, options: ProvenanceOptions = {}): Promise<unknown | undefined> {
    // The record of a forgotten memory says what happened to it, not what it said.
    const engram = await this.rowForChange(engramId)
    if (!engram) return undefined
    // A scope backed by a remote store on this install leaves the machine;
    // only this instance knows its stores, so read the current config.
    this.reloadConfigIfChanged()
    const cfg = (this.config as any)?.provenance
    return buildProvenanceRecord(engram, this.getEngramHistory(engramId), {
      includeStatement: cfg?.include_statement ?? false,
      // Writable URL stores only: a readonly one is not a path off the machine,
      // and not knowing can only withhold more.
      remoteBacked: this._isRemoteWriteScope(engram.scope),
      ...options,
      ...(engram.status === 'active' && this.mayRead(engram) ? {} : { includeStatement: false }),
    })
  },

  async writeProvenance(engramId: string, options: ProvenanceOptions & { store?: ProvenanceStore } = {}): Promise<string | undefined> {
    // remote-only: a provenance record can carry the statement, and the
    // default store is this machine's disk.
    if (this._activeBinding()) throw this._remoteOnlyError('local-store', undefined, 'Writing a provenance record')
    // A queued remote-only save gets no local provenance, bound or not.
    const queuedRow = (await this._basePrimaryStore.loadCached()).find(e => e.id === engramId)
    if (queuedRow && isRemoteOnlyQueued(queuedRow)) throw this._queuedStaysRemote(queuedRow)
    const record = await this.provenanceFor(engramId, options)
    if (!record) return undefined
    const store = options.store ?? this._provenanceStore()
    return store.put(engramId, record)
  },

  _appendHistory(event: HistoryEventType): boolean {
    // remote-only: the local history never holds free text — events keep ids,
    // scopes, counts, flags and enum-like values, never a statement, preview,
    // reason or message.
    if (this._activeBinding() && (event as any).data) {
      event = { ...(event as any), data: metadataOnly((event as any).data) } as HistoryEventType
    }
    if (!event.actor) {
      event.actor = {
        asserted_by: this._configuredIdentity() ?? ATTRIBUTION_UNIDENTIFIED,
        // Core is the writing tool; `runtime` means the calling client (#1470).
        // A write an extension makes through PLUR carries its name.
        tool: { name: extensionWriterAls.getStore() ? `extension:${extensionWriterAls.getStore()}` : 'plur-core' },
      }
    }
    return appendHistory(this.paths.root, event)
  },

  _ancestorsOf(loaded: Engram[], id: string): string[] {
    const engram = loaded.find(e => e.id === id)
    const chain = (engram as { provenance?: { chain?: string[] } } | undefined)?.provenance?.chain
    return Array.isArray(chain) ? chain : []
  },

  _configuredIdentity(): string | undefined {
    const id = (this.config as any)?.provenance?.identity
    return typeof id === 'string' && id.trim() ? id.trim() : undefined
  },

  identity(): { identity: string; stated: boolean } {
    const configured = this._configuredIdentity()
    return { identity: configured ?? ATTRIBUTION_UNIDENTIFIED, stated: Boolean(configured) }
  },

  setIdentity(identity: string | null): { identity: string; stated: boolean; warning?: string } {
    const value = typeof identity === 'string' ? identity.trim() : ''
    // An email address is the most natural identity to type and the one that
    // silently breaks sharing: the export privacy scan flags email addresses,
    // so every memory attributed this way is dropped from every pack.
    // Accept it — it is the user's decision — but say so at the moment they
    // choose it rather than at the first empty export.
    const warning = value && containsEmail(value)
      ? `"${value}" is an email address. The pack export privacy scan flags email addresses, so memories `
        + 'attributed to it are held back from every pack. Prefer a local name '
        + '(local:yourname) or a DID if you intend to share.'
      : undefined
    if (warning) logger.warning(`[plur:identity] ${warning}`)
    // Through the one config writer: under the config lock, on the file as it
    // is on disk now, and replaced atomically, so a crash mid-write cannot
    // leave a truncated config that loads with no store registrations.
    updateConfigFile(this.paths.config, (configData) => {
      const provenance = (configData.provenance as Record<string, unknown> | undefined) ?? {}
      if (value) provenance.identity = value
      else delete provenance.identity
      configData.provenance = provenance
    })
    this.config = this._loadConfig()
    this.configStamp = configFileStamp(this.paths.config)
    return { ...this.identity(), ...(warning ? { warning } : {}) }
  },

  _provenanceStore(): ProvenanceStore {
    if (!this._provenanceStoreInstance) {
      this._provenanceStoreInstance = new FileProvenanceStore(
        this.paths.root,
        this.config.provenance?.path,
      )
    }
    return this._provenanceStoreInstance
  },

  _afterStoreCommit(callback: () => void): void {
    if (this._primaryStore.afterCommit) this._primaryStore.afterCommit(callback)
    else callback()
  },

  _buildSourceEntry(scope: string, context?: LearnContext): SourceEntry {
    // One emptiness rule: an empty string counts as absent, so
    // `session_id: ''` never wins over a genuine `session_episode_id`.
    const present = (v: unknown): v is string => typeof v === 'string' && v.length > 0
    // Only `session_id` is a session in the provenance sense. `session` selects
    // the default scope and can hold an internal registry key or
    // NO_SESSION, so it is never recorded here.
    const sessionId = context?.session_id
    return {
      scope,
      // session_id takes precedence over session_episode_id.
      session_id: present(sessionId) ? sessionId
        : present(context?.session_episode_id) ? context!.session_episode_id!
        : null,
      stored_at: this._now().toISOString(),
    }
  },
}

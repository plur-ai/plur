/**
 * An extension's own records (design section 7): what `ctx.records` is, on top
 * of an append log. Each extension, each partition of it and each kind is its
 * own stream, so an extension is only ever handed its own.
 */
import { lstatSync, readdirSync } from 'fs'
import { join } from 'path'
import type { AppendLog } from '../append-log.js'
import { assertExtensionName, assertRecordKind, isPlainSegment, partitionFolder, partitionKey } from './names.js'
import type { ExtensionRecord, ExtensionRecords } from './types.js'

/** The folder under the PLUR home that holds extension records and installed packages. */
export function extensionsDir(root: string): string {
  return join(root, 'extensions')
}

export interface RecordsOptions {
  /** Stamps each record. */
  now?: () => Date
  /** True while the current call is in a folder that keeps nothing on this machine: nothing is written then. */
  remoteOnly?: () => boolean
}

/** The records of one extension (and one partition of it) in `log`. */
export function extensionRecords(log: AppendLog, extension: string, options: RecordsOptions = {}, partition?: string): ExtensionRecords {
  assertExtensionName(extension)
  const at = partition === undefined ? [extension] : [extension, partitionFolder(partition)]
  const stream = (kind: string): string[] => { assertRecordKind(kind); return [...at, kind] }
  const keepNothing = (): boolean => options.remoteOnly?.() === true
  return {
    async append(kind, data) {
      const to = stream(kind)
      if (keepNothing()) return
      const timestamp = (options.now?.() ?? new Date()).toISOString()
      await log.append(to, typeof data === 'function' ? last => ({ timestamp, data: data(last) }) : { timestamp, data })
    },
    async list(kind, { since, limit } = {}) {
      let records = await log.read(stream(kind))
      if (since !== undefined) {
        const from = Date.parse(since)
        if (Number.isNaN(from)) throw new Error(`[plur] records.list: since ${JSON.stringify(since)} is not a date`)
        records = records.filter(r => Date.parse(r.timestamp) >= from)
      }
      // The newest `limit` records, oldest first.
      return limit === undefined ? records : limit > 0 ? records.slice(-limit) : []
    },
    async update(kind, fn) {
      const to = stream(kind)
      if (keepNothing()) { await fn(await log.read(to)); return }
      await log.update(to, fn)
    },
    stamp: async kind => await log.stamp(stream(kind)),
    partition(key) {
      if (partition !== undefined) throw new Error('[plur] a records partition has no partitions of its own')
      return extensionRecords(log, extension, options, key)
    },
    async partitions() {
      return partition !== undefined ? [] : (await log.folders([extension])).flatMap(name => partitionKey(name) ?? [])
    },
  }
}

/** The same records, writing nothing: what a hook gets in a remote-only folder. */
export function unwritable(records: ExtensionRecords): ExtensionRecords {
  return {
    append: async () => {},
    list: (kind, options) => records.list(kind, options),
    update: async (kind, fn) => { await fn(await records.list(kind)) },
    partition: key => unwritable(records.partition(key)),
    partitions: () => records.partitions(),
    stamp: kind => records.stamp(kind),
  }
}

/** One stream of an extension's records on disk. */
export interface RecordStream { partition?: string; kind: string }

/** The record streams an extension has on disk, from the folder names alone. Links are not followed. */
export function recordStreams(root: string, extension: string): RecordStream[] {
  assertExtensionName(extension)
  const folders = (dir: string): string[] =>
    lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() ? readdirSync(dir, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name).sort() : []
  const base = join(extensionsDir(root), extension)
  return folders(base).flatMap((name): RecordStream[] => {
    const partition = partitionKey(name)
    if (partition !== null) return folders(join(base, name)).filter(isPlainSegment).map(kind => ({ partition, kind }))
    return isPlainSegment(name) ? [{ kind: name }] : []
  })
}

export type { ExtensionRecord }

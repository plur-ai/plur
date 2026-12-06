/**
 * The names an extension, its record kinds and its partitions may have.
 *
 * Each becomes a folder name under the PLUR home, on every file system PLUR
 * runs on, and an extension's name is also a key of `result.extensions` and of
 * a memory's `structured_data`.
 */

/** Lower case only: on macOS and Windows `Router` and `router` are one folder. */
const PLAIN = /^[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9_-])?$/

/** Device names on Windows, with or without an ending (`con`, `con.txt`). */
const WINDOWS_DEVICE = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/

/**
 * Names that mean something else: the report key of `result.extensions`, the
 * `structured_data` keys core and the engram standard use, and property names
 * every object has.
 */
const RESERVED = new Set([
  'report', 'body', 'kind', 'outcome', 'enrichment', 'extraction', 'meta', 'consolidation', 'original_statement',
  'pin_request', 'constructor', 'prototype', 'tostring', 'valueof',
])

/** A lower-case name that is one plain path segment everywhere. */
export function isPlainSegment(name: unknown): name is string {
  return typeof name === 'string' && PLAIN.test(name) && !WINDOWS_DEVICE.test(name)
}

/** Why `name` cannot name an extension, or null when it can. */
export function extensionNameProblem(name: unknown): string | null {
  if (!isPlainSegment(name)) {
    return `extension name ${JSON.stringify(name)} is not usable: a name is 1 to 64 lower-case letters, digits, ".", "_" or "-", ` +
      'starting with a letter or digit, not ending in ".", and not a Windows device name'
  }
  if (RESERVED.has(name)) return `an extension cannot be named "${name}": PLUR uses that name itself`
  return null
}

export function assertExtensionName(name: unknown): asserts name is string {
  const problem = extensionNameProblem(name)
  if (problem) throw new Error(`[plur] ${problem}`)
}

export function assertRecordKind(kind: unknown): asserts kind is string {
  if (!isPlainSegment(kind)) throw new Error(`[plur] record kind ${JSON.stringify(kind)} is not usable: use lower-case letters, digits, ".", "_" or "-"`)
}

/** The longest partition key, in UTF-8 bytes: its folder name stays under 255 characters. */
const PARTITION_MAX_BYTES = 80

/**
 * The folder of a partition: `@` and the key, with every byte outside
 * `a-z 0-9 _ -` written as `%` and two lower-case hex digits. Two different
 * keys have two different folders, also where the file system ignores case.
 */
export function partitionFolder(key: unknown): string {
  const bytes = typeof key === 'string' ? Buffer.from(key, 'utf8') : Buffer.alloc(0)
  if (bytes.length === 0 || bytes.length > PARTITION_MAX_BYTES || bytes.toString('utf8') !== key) {
    throw new Error(`[plur] a records partition is a text of 1 to ${PARTITION_MAX_BYTES} bytes`)
  }
  return '@' + [...bytes].map(b => /[a-z0-9_-]/.test(String.fromCharCode(b)) ? String.fromCharCode(b) : `%${b.toString(16).padStart(2, '0')}`).join('')
}

/** The key of a partition folder, or null for a folder that is not one. */
export function partitionKey(folder: string): string | null {
  if (!folder.startsWith('@')) return null
  const bytes = folder.slice(1).replace(/%([0-9a-f]{2})/g, (_m, hex: string) => String.fromCharCode(parseInt(hex, 16)))
  const key = Buffer.from(bytes, 'latin1').toString('utf8')
  try { return partitionFolder(key) === folder ? key : null } catch { return null }
}

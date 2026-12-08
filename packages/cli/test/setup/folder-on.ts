/**
 * The one way a CLI test says "memory is on in this folder": the owner's own
 * decision, written to the folder map of the store the test uses. A `plur`
 * command run without a terminal refuses memory work in a folder nobody
 * decided about, and tests have no terminal.
 *
 * There is no environment variable that switches the gate off, here or in the
 * product.
 */
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'fs'
import { join } from 'path'

/** Add `folders` as `plur: on` to `<store>/folders.yaml`, keeping what is there. Returns `store`. */
export function turnFolderOn(store: string, ...folders: string[]): string {
  mkdirSync(store, { recursive: true })
  const file = join(store, 'folders.yaml')
  const before = existsSync(file) ? readFileSync(file, 'utf8') : 'version: 1\nfolders:\n'
  const entries = folders.map(f => `  - path: ${JSON.stringify(realpathSync.native(f))}\n    plur: on\n`)
  writeFileSync(file, before + entries.join(''))
  return store
}

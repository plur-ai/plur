/**
 * One value of `provenance.generate` asks for a provenance record on every save.
 * Core wrote it up to 0.24; the plur-provenance extension does now.
 */
import { join } from 'path'
import { readConfig } from '../config.js'
import { provenanceMode } from '../provenance-store.js'
import { EXTENSIONS_ENV, extensionsSwitchedOff, inspectExtensions } from './loader.js'

const NAME = 'plur-provenance'

/** Why the records the owner asked for are not being written, and what to run; null when nothing is missing. Reads files only. */
export function perSaveRecordsProblem(root: string): string | null {
  if (provenanceMode(readConfig(join(root, 'config.yaml')).config) !== 'always') return null
  const found = inspectExtensions(root).find(e => e.name === NAME)
  const why = !found || (found.state === 'unusable' && !found.manifest)
    ? `install it: plur extensions add ${NAME}, then plur extensions approve ${NAME}`
    : found.state === 'disabled' ? `switch it on: plur extensions enable ${NAME}`
    : found.state === 'not-approved' || found.state === 'changed' ? `approve it: plur extensions approve ${NAME}`
    : found.state !== 'approved' ? `it cannot run: ${found.reason}`
    : extensionsSwitchedOff() ? `${EXTENSIONS_ENV} switches every extension off here`
    : null
  return why && `config.yaml says provenance.generate: always, but no record is written when a memory is saved. Since 0.25.0 the ${NAME} extension writes them; ${why}. Records already written are kept. If you no longer want them, set provenance.generate: never.`
}

import { existsSync, readFileSync } from 'fs'
import { join } from 'path'
import { loadPrimaryRows, QueuedYamlStore } from '../src/outbox-store.js'

/** This machine's rows as the engine sees them: engrams.yaml plus the queue in outbox.yaml, markers included. */
export function storeRows(root: string): any[] {
  return loadPrimaryRows(join(root, 'engrams.yaml'))
}

/** Replace those rows, each written to the file it belongs in. Synchronous, like the `writeFileSync` it stands in for. */
export function writeStoreRows(root: string, rows: any[]): void {
  const store = new QueuedYamlStore(join(root, 'engrams.yaml'))
  void store.load()
  void store.save(rows, { allowShrink: true })
}

/** Both files' text, for "is it on disk at all" assertions. */
export function storeText(root: string): string {
  return ['engrams.yaml', 'outbox.yaml'].map(f => join(root, f)).filter(existsSync).map(f => readFileSync(f, 'utf8')).join('\n')
}

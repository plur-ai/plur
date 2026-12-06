/**
 * A memory file other than the primary store: a project's `.plur/engrams.yaml`
 * or a path the user registered. Such a file is usually committed and shared,
 * so a memory is written to it without its extension slots (EXT-10).
 */
import type { Engram } from '../schemas/engram.js'
import { YamlPrimaryStore } from '../store/yaml-primary-store.js'
import { knownExtensionNames, withoutExtensionSlots } from './slots.js'

export class SharedFileStore extends YamlPrimaryStore {
  constructor(path: string, private readonly home: string) { super(path) }

  override async save(engrams: Engram[], opts?: Parameters<YamlPrimaryStore['save']>[1]): Promise<void> {
    const known = knownExtensionNames(this.home)
    await super.save(engrams.map(e => withoutExtensionSlots(e, known)), opts)
  }
}

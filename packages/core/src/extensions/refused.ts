import type { ExtensionsResult } from './types.js'

/** A save or a search an extension refused. `extension` names it; the message gives its reason. */
export class ExtensionRefusedError extends Error {
  readonly code = 'extension_refused'
  constructor(readonly extension: string, readonly what: 'save' | 'search', reason: string, readonly extensions?: ExtensionsResult) {
    super(reason.includes(`"${extension}"`) ? `${what === 'save' ? 'Not saved' : 'Not searched'}: ${reason}` : `${what === 'save' ? 'Not saved' : 'Not searched'}: extension "${extension}" refused it: ${reason}`)
    this.name = 'ExtensionRefusedError'
  }
}

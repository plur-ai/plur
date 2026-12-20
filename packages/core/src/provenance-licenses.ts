/**
 * Licence policy table, licence identifier normalisation, and ODRL policy
 * builder for provenance records (split from provenance.ts).
 */

import { isSharedScope } from './scope-util.js'
import { effectiveVisibility } from './visibility.js'

export type ProvenanceNode = Record<string, unknown>

/** Where an engram's effective licence came from. */
export type LicenseSource = 'chosen' | 'inheritedFromPack' | 'configuredDefault' | 'schemaDefault'

/** Closed set behind `LicenseSource` for readers of external records (profile §8.4). */
export const LICENSE_SOURCES: ReadonlySet<LicenseSource> = new Set<LicenseSource>([
  'chosen', 'inheritedFromPack', 'configuredDefault', 'schemaDefault',
])

/**
 * Has this memory NOT been cleared to leave this machine? Private memories, or
 * scopes that stay on this machine without explicit public visibility, are always withheld.
 * Model: spec/formal/PlurSpec/R2CoreA.lean §1 (`withheld_iff`).
 */
export function isWithheld(
  engram: { scope?: unknown; visibility?: unknown },
  remoteBacked = false,
): boolean {
  const visibility = effectiveVisibility(engram)
  if (visibility === 'private') return true
  const scope = typeof engram.scope === 'string' ? engram.scope : undefined
  const leaves = scope !== undefined && (isSharedScope(scope) || remoteBacked)
  return !leaves && visibility !== 'public'
}

/** Turn an escaped identifier segment back into the text a person typed. */
export function readableAgent(value: string): string {
  try { return decodeURIComponent(value) } catch { return value }
}

/**
 * Wrap a value so it cannot reorder the sentence around it.
 *
 * A line that begins with an interpolated value takes its direction from that
 * value: an Arabic licence name at the start of an English sentence flips the
 * whole line, moving the full stop and the indentation.
 *
 * The isolate characters say "treat this run as its own direction" and are
 * invisible. They are added only when the value actually contains
 * right-to-left text, so ordinary output is unchanged byte for byte.
 */
export function bidiIsolate(value: string): string {
  // Hebrew, Arabic, Syriac, Thaana, and the Arabic presentation blocks.
  if (!/[\u0590-\u08ff\ufb1d-\ufdff\ufe70-\ufefc]/.test(value)) return value
  return `\u2068${value}\u2069`
}

/**
 * Licence names mapped to what they permit, require and forbid.
 *
 * The licence text is authoritative; this is a machine-readable summary of it.
 * If the two ever disagree, the licence wins — which is why every policy also
 * carries the canonical licence address.
 *
 * An unrecognised licence produces a policy granting NOTHING, with
 * `engram:licenseRecognised: false`: never a permissive default, and never no
 * policy at all (see {@link licencePolicy}).
 */
export const LICENCE_POLICY: Record<string, { uid?: string; permit: string[]; require: string[]; forbid: string[]; note?: string }> = {
  'cc-by-4.0': {
    uid: 'https://creativecommons.org/licenses/by/4.0/',
    permit: ['use', 'reproduce', 'distribute', 'derive'], require: ['attribute'], forbid: [],
  },
  'cc-by-sa-4.0': {
    uid: 'https://creativecommons.org/licenses/by-sa/4.0/',
    permit: ['use', 'reproduce', 'distribute', 'derive'], require: ['attribute', 'shareAlike'], forbid: [],
  },
  'cc-by-nc-4.0': {
    uid: 'https://creativecommons.org/licenses/by-nc/4.0/',
    permit: ['use', 'reproduce', 'distribute', 'derive'], require: ['attribute'], forbid: ['commercialize'],
  },
  'cc-by-nd-4.0': {
    uid: 'https://creativecommons.org/licenses/by-nd/4.0/',
    permit: ['use', 'reproduce', 'distribute'], require: ['attribute'], forbid: ['derive'],
  },
  'cc0-1.0': {
    uid: 'https://creativecommons.org/publicdomain/zero/1.0/',
    permit: ['use', 'reproduce', 'distribute', 'derive'], require: [], forbid: [],
  },
  'apache-2.0': {
    uid: 'https://www.apache.org/licenses/LICENSE-2.0',
    permit: ['use', 'reproduce', 'distribute', 'derive'], require: ['attribute'], forbid: [],
  },
  mit: {
    uid: 'https://opensource.org/license/mit',
    permit: ['use', 'reproduce', 'distribute', 'derive'], require: ['attribute'], forbid: [],
  },
  'gpl-3.0': {
    uid: 'https://www.gnu.org/licenses/gpl-3.0.html',
    permit: ['use', 'reproduce', 'distribute', 'derive'], require: ['attribute', 'shareAlike'], forbid: [],
  },
  'bsd-3-clause': {
    uid: 'https://opensource.org/license/bsd-3-clause',
    permit: ['use', 'reproduce', 'distribute', 'derive'], require: ['attribute'], forbid: [],
  },
  'bsd-2-clause': {
    uid: 'https://opensource.org/license/bsd-2-clause',
    permit: ['use', 'reproduce', 'distribute', 'derive'], require: ['attribute'], forbid: [],
  },
  isc: {
    uid: 'https://opensource.org/license/isc-license-txt',
    permit: ['use', 'reproduce', 'distribute', 'derive'], require: ['attribute'], forbid: [],
  },
  'mpl-2.0': {
    uid: 'https://www.mozilla.org/en-US/MPL/2.0/',
    permit: ['use', 'reproduce', 'distribute', 'derive'], require: ['attribute', 'shareAlike'], forbid: [],
  },
  'agpl-3.0': {
    uid: 'https://www.gnu.org/licenses/agpl-3.0.html',
    permit: ['use', 'reproduce', 'distribute', 'derive'], require: ['attribute', 'shareAlike'], forbid: [],
  },
  'lgpl-3.0': {
    uid: 'https://www.gnu.org/licenses/lgpl-3.0.html',
    permit: ['use', 'reproduce', 'distribute', 'derive'], require: ['attribute', 'shareAlike'], forbid: [],
  },
  unlicense: {
    uid: 'https://unlicense.org/',
    permit: ['use', 'reproduce', 'distribute', 'derive'], require: [], forbid: [],
  },
  'cc-by-nc-sa-4.0': {
    uid: 'https://creativecommons.org/licenses/by-nc-sa/4.0/',
    permit: ['use', 'reproduce', 'distribute', 'derive'],
    require: ['attribute', 'shareAlike'], forbid: ['commercialize'],
  },
  // Not a licence: the recorded ABSENCE of a grant.
  //
  // Listed here rather than left to the unrecognised branch: "proprietary" is a
  // deliberate statement, and reporting it as an unknown licence would suggest
  // we failed to look it up when the answer is understood and is no.
  //
  // No `uid`: there are no terms to read; a reader has to ask a person.
  proprietary: {
    permit: [], require: [],
    forbid: ['use', 'reproduce', 'distribute', 'derive', 'commercialize'],
    note: 'The holder grants nothing here. This is not an unknown licence — it is a '
      + 'recorded decision to withhold permission. Any reuse needs the holder\'s '
      + 'agreement, obtained directly. There is no licence text to consult.',
  },
  // Same reasoning as `proprietary`. Note that `unlicense` above means the
  // OPPOSITE: the Unlicense is a public-domain dedication that grants
  // everything, while "unlicensed" is the recorded absence of a grant, the
  // spelling packs.ts, the CLI, the MCP tool and profile §5.4 tell an operator
  // to use to grant nothing. Both spellings are present so neither falls
  // through to the unrecognised branch.
  unlicensed: {
    permit: [], require: [],
    forbid: ['use', 'reproduce', 'distribute', 'derive', 'commercialize'],
    note: 'No licence was granted. This is a recorded decision, not a lookup that '
      + 'failed — do not confuse it with `unlicense`, the public-domain '
      + 'dedication, which grants everything. Any reuse needs the holder\'s '
      + 'agreement, obtained directly. There is no licence text to consult.',
  },
}

/** Human-readable licence summaries for provenance rendering. */
export const LICENCE_MEANING: Record<string, string> = {
  'cc-by-4.0': 'reuse allowed, credit required',
  'cc-by-sa-4.0': 'reuse allowed, credit required, share alike',
  'cc-by-nc-4.0': 'reuse allowed, credit required, NOT for commercial use',
  'cc-by-nd-4.0': 'reuse allowed, credit required, no derivatives',
  'cc0-1.0': 'no conditions',
  'apache-2.0': 'reuse allowed, credit required',
  mit: 'reuse allowed, credit required',
  'gpl-3.0': 'reuse allowed, credit required, share alike',
  'bsd-3-clause': 'reuse allowed, credit required',
  'bsd-2-clause': 'reuse allowed, credit required',
  isc: 'reuse allowed, credit required',
  'mpl-2.0': 'reuse allowed, credit required, share alike',
  'agpl-3.0': 'reuse allowed, credit required, share alike, including over a network',
  'lgpl-3.0': 'reuse allowed, credit required, share alike',
  unlicense: 'no conditions',
  'cc-by-nc-sa-4.0': 'reuse allowed, credit required, share alike, NOT for commercial use',
  proprietary: 'NO reuse granted — ask the holder',
  unlicensed: 'NO reuse granted — ask the holder (not the Unlicense)',
}

/** An address without what does not change the licence it names: scheme, `www.`, a translation or the legal text. */
const licenceAddress = (url: string): string =>
  url.toLowerCase().replace(/^https?:\/\/(?:www\.)?/, '').replace(/(?:deed(?:\.[a-z_-]+)?|legalcode(?:\.[a-z_-]+)?)$/, '').replace(/\.(?:html|txt)$/, '').replace(/\/+$/, '')

/** The known licence a name or an address stands for: `CC BY 4.0`, `cc-by-4.0` and the licence's own page are one. */
export function licenceId(name: string): string | undefined {
  const text = name.normalize('NFKC').trim()
  if (/^https?:\/\//i.test(text)) {
    const address = licenceAddress(text)
    const spdx = /^spdx\.org\/licenses\/([^/]+)$/.exec(address)?.[1]
    return Object.keys(LICENCE_POLICY).find(id => id === spdx || (LICENCE_POLICY[id].uid !== undefined && licenceAddress(LICENCE_POLICY[id].uid) === address))
  }
  const id = text.toLowerCase().replace(/[\s_-]+/g, '-')
  return Object.hasOwn(LICENCE_POLICY, id) ? id : undefined
}

/**
 * The licence as a machine-readable policy.
 *
 * `withheld` (see `isWithheld`) means the engram has not been cleared to
 * leave this machine. The licence still describes what a recipient could do
 * with the CONTENT, but nobody may pass the memory on, so the policy has to say
 * so outright: software reading only the policy must not conclude that
 * distributing a private memory is allowed. The policy and the readable
 * summary must not disagree.
 */
export function licencePolicy(name: string | undefined, withheld = false): ProvenanceNode | undefined {
  if (!name) return undefined
  const id = licenceId(name)
  const spec = id === undefined ? undefined : LICENCE_POLICY[id]
  if (!spec) {
    // A licence we do not recognise gets a policy that GRANTS NOTHING, rather
    // than no policy at all: software checking policies reads a missing policy
    // as permission. No permissions, an explicit note, and the licence name to
    // go and read. No guess is made.
    return {
      '@type': 'odrl:Set',
      'odrl:permission': [],
      'engram:licenseRecognised': false,
      'engram:note':
        `"${bidiIsolate(name)}" is not a licence this software knows. No permission is expressed here. `
        + 'Read the licence itself before reusing anything under it. An empty permission '
        + 'list means nothing was determined, NOT that everything is allowed.',
    }
  }
  // A licence that grants nothing carries an EMPTY permission list, not a
  // permission naming no actions. `{ "odrl:action": [] }` is a permission that
  // permits nothing, which a reader has to inspect to understand; no permission
  // at all is the plain statement.
  const permission: ProvenanceNode = { 'odrl:action': spec.permit.map(a => `odrl:${a}`) }
  if (spec.require.length) permission['odrl:duty'] = spec.require.map(a => ({ 'odrl:action': `odrl:${a}` }))
  const policy: ProvenanceNode = {
    '@type': 'odrl:Set',
    ...(spec.uid ? { 'odrl:uid': spec.uid } : {}),
    'odrl:permission': spec.permit.length ? [permission] : [],
  }
  // We DID recognise it. Said explicitly, because an empty permission list is
  // also what an unrecognised licence produces, and the two mean opposite
  // things: "the answer is no" against "we could not tell".
  policy['engram:licenseRecognised'] = true
  if (spec.note) policy['engram:note'] = spec.note

  const forbid = spec.forbid.map(a => ({ 'odrl:action': `odrl:${a}` } as ProvenanceNode))
  if (withheld) {
    // Named so a reader who understands nothing else about our vocabulary can
    // still see WHY it is forbidden, and that it is not the licence's doing.
    forbid.push({
      'odrl:action': 'odrl:distribute',
      'engram:reason': 'notShared',
      'engram:note':
        'This memory is private, or kept on this machine and not marked public. It has not been cleared to leave this '
        + 'machine. The permissions above describe the licence on the content, '
        + 'not permission to pass the memory on.',
    })
  }
  if (forbid.length) policy['odrl:prohibition'] = forbid
  return policy
}

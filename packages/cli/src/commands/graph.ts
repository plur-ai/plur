/**
 * `plur graph` — the store as a graph over time, in one offline HTML page.
 *   plur graph                      Write it to a new private folder and open it
 *   plur graph --out <file>         Write it to a file (readable by you only) and open it
 *   plur graph --anonymise          Leave out ids, statements, scopes, domains, the store path and times of day
 * Without --anonymise the page holds memory text, like the store itself.
 */
import { mkdtempSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { buildGraph, renderGraph, type GraphEngram } from '@plur-ai/ext-graph'
import { createPlur, type GlobalFlags } from '../plur.js'
import { openBrowser } from '../lib/open-browser.js'
import { parseFlags, type FlagSpec } from '../lib/parse-flags.js'
import { writePrivateFile } from '../lib/private-file.js'
import { exit, outputInfo, outputJson, outputText, shouldOutputJson } from '../output.js'

export const FLAG_SPEC = {
  out: { flag: '--out', kind: 'string' },
  anonymise: { flag: '--anonymise', kind: 'boolean' },
  anonymize: { flag: '--anonymize', kind: 'boolean' },
  noOpen: { flag: '--no-open', kind: 'boolean' },
} as const satisfies FlagSpec

export async function run(args: string[], flags: GlobalFlags): Promise<void> {
  const parsed = parseFlags(args, FLAG_SPEC)
  if (parsed.error) exit(1, parsed.error)
  const v = parsed.values
  const anonymise = v.anonymise === true || v.anonymize === true

  // Read-only, and through list(): forgotten memories stay out, and so does
  // whatever this folder may not show. A replaced memory is part of the story.
  const plur = createPlur(flags, { readonly: true })
  const engrams = await plur.list({ include_replaced: true, include_expired: true })
  if (engrams.length === 0) exit(1, 'plur graph: there are no memories to draw yet.')

  const data = buildGraph({
    engrams: engrams as unknown as GraphEngram[],
    history: plur.associationHistory(),
    now: new Date(),
    where: plur.storageRoot.replace(homedir(), '~'),
    anonymise,
  })
  // Not in the store by default: `plur sync` would share it.
  const file = v.out ? resolve(v.out) : join(mkdtempSync(join(tmpdir(), 'plur-graph-')), 'plur-graph.html')
  try {
    writePrivateFile(file, renderGraph(data))
  } catch (err) {
    exit(1, `plur graph: ${(err as Error).message}`)
  }

  const json = shouldOutputJson(flags)
  if (json) {
    outputJson({ file, engrams: data.nodes.length, associations: data.links.length, recorded: data.recorded, outside: data.outside, anonymised: anonymise })
  } else {
    outputText(`Wrote ${data.nodes.length} engrams and ${data.links.length} associations to ${file}`)
    outputInfo(anonymise
      ? 'Anonymised: no ids, statements, scopes, domains or store path. Days (not times), types and the shape of the graph are in it.'
      : 'The page holds memory text, as your store does. To share it, use --anonymise.', flags)
  }
  if (!v.noOpen && !json) openBrowser(pathToFileURL(file).href)
}

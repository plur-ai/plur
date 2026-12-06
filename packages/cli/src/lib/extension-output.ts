import type { ExtensionsResult } from '@plur-ai/core'

/** The fields every `--json` recall and injection carries: the id a rating can name, and what extensions returned and did. */
export function extensionFields(r: { injection_id?: string; extensions?: ExtensionsResult }): { injection_id?: string; extensions?: ExtensionsResult } {
  return { ...(r.injection_id ? { injection_id: r.injection_id } : {}), ...(r.extensions ? { extensions: r.extensions } : {}) }
}

/** Extension output for a terminal: one line per extension that returned data, and one per refusal. */
export function extensionLines(extensions: ExtensionsResult | undefined): string[] {
  if (!extensions) return []
  const { report, ...data } = extensions
  // JSON text on one line: what an extension returns cannot start a line of its own or move the cursor.
  const oneLine = (v: unknown): string => JSON.stringify(v).replace(/[^\x20-\x7e]/g, c => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`)
  return [
    ...Object.entries(data).map(([name, value]) => `${name}: ${oneLine(value)}`),
    ...report.refused.map(r => `${r.extension}: ${oneLine(r.reason)}`),
    ...(report.context ?? []).map(c => `${c.extension}: ${oneLine(c.text)}`),
  ]
}

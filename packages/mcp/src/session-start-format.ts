/**
 * MCP content formatter for `plur_session_start` (#2060).
 *
 * When a host spills a large tool result to a file, putting all injected engram
 * text inside one JSON-escaped string (`engrams.text`) puts 50k–100k chars on a
 * single line that line-based readers cannot page through. Expanding
 * `engrams.text` into `engrams.lines: string[]` inside the single pretty-printed
 * JSON reply keeps every physical line short (≤ 2.4k chars) so spilled files
 * page cleanly line by line while preserving single-block valid JSON for every
 * MCP caller (`INJ-7`, `TOOL-3`).
 */

export const SESSION_START_MAX_CHUNK_CHARS = 2_400

function wrapLongLine(line: string, maxChars: number): string[] {
  if (line.length <= maxChars) return [line]
  const out: string[] = []
  let rest = line
  while (rest.length > maxChars) {
    let cut = rest.lastIndexOf(' ', maxChars)
    if (cut < Math.floor(maxChars * 0.5)) cut = maxChars
    const c = rest.charCodeAt(cut - 1)
    if (cut > 1 && c >= 0xd800 && c <= 0xdbff) cut--
    out.push(rest.slice(0, cut))
    rest = rest.slice(cut).replace(/^ /, '')
  }
  if (rest.length > 0) out.push(rest)
  return out
}

function splitEngramLines(text: string, maxChars = SESSION_START_MAX_CHUNK_CHARS): string[] {
  return text.split('\n').flatMap(l => wrapLongLine(l, maxChars))
}

function extractEngramRecord(payload: unknown): Record<string, unknown> | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null
  const engrams = (payload as Record<string, unknown>).engrams
  if (!engrams || typeof engrams !== 'object' || Array.isArray(engrams)) return null
  const rec = engrams as Record<string, unknown>
  return typeof rec.text === 'string' && rec.text.length > 0 ? rec : null
}

/**
 * Format a `plur_session_start` payload into a single pretty-printed MCP text
 * block where `engrams.text` is represented as `engrams.lines` (one short
 * JSON-serialized line per physical line of the injection text).
 */
export function formatSessionStartMcpContent(payload: unknown): Array<{ type: 'text'; text: string }> {
  const rec = extractEngramRecord(payload)
  if (!rec) return [{ type: 'text', text: JSON.stringify(payload, null, 2) }]
  const lines = splitEngramLines(rec.text as string)
  const { text: _moved, ...engramsMeta } = rec
  const formatted = {
    ...(payload as Record<string, unknown>),
    engrams: { ...engramsMeta, lines },
  }
  return [{ type: 'text', text: JSON.stringify(formatted, null, 2) }]
}

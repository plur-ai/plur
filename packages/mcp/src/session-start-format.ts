/**
 * MCP content formatter for `plur_session_start` (#2060).
 *
 * When a host spills a large tool result to a file, putting all injected engram
 * text inside one JSON-escaped string produces a single 50k–100k-char line that
 * line-based readers cannot page through. Moving `engrams.text` out of the JSON
 * metadata block into plain-text MCP content blocks with real line breaks keeps
 * every line short in both raw-text and JSON-serialized spill formats while
 * preserving `content[0]` as parseable metadata JSON for existing callers.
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

function splitPlainTextChunks(text: string, maxChars = SESSION_START_MAX_CHUNK_CHARS): string[] {
  const lines = text.split('\n').flatMap(l => wrapLongLine(l, maxChars))
  const chunks: string[] = []
  let cur: string[] = []
  for (const line of lines) {
    const candidate = cur.length > 0 ? `${cur.join('\n')}\n${line}` : line
    if (cur.length > 0 && JSON.stringify(candidate).length > maxChars) {
      chunks.push(cur.join('\n'))
      cur = [line]
    } else {
      cur.push(line)
    }
  }
  if (cur.length > 0) chunks.push(cur.join('\n'))
  return chunks
}

function extractEngramRecord(payload: unknown): Record<string, unknown> | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null
  const engrams = (payload as Record<string, unknown>).engrams
  if (!engrams || typeof engrams !== 'object' || Array.isArray(engrams)) return null
  const rec = engrams as Record<string, unknown>
  return typeof rec.text === 'string' && rec.text.length > 0 ? rec : null
}

/**
 * Format a `plur_session_start` payload into MCP text content blocks.
 * `content[0]` carries the structured metadata JSON (without `engrams.text`);
 * `content[1..N]` carry the injected engram text as plain text with real line breaks.
 */
export function formatSessionStartMcpContent(payload: unknown): Array<{ type: 'text'; text: string }> {
  const rec = extractEngramRecord(payload)
  if (!rec) return [{ type: 'text', text: JSON.stringify(payload, null, 2) }]
  const chunks = splitPlainTextChunks(rec.text as string)
  const { text: _moved, ...engramsMeta } = rec
  const metaPayload = {
    ...(payload as Record<string, unknown>),
    engrams: { ...engramsMeta, delivered_in_blocks: chunks.length },
  }
  return [
    { type: 'text', text: JSON.stringify(metaPayload, null, 2) },
    ...chunks.map(text => ({ type: 'text' as const, text })),
  ]
}

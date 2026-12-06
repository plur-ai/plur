import { createScanner, findNodeAtLocation, parseTree, type JSONPath } from 'jsonc-parser'

const COMMA = 5 // SyntaxKind.CommaToken (a const enum, so not importable here)

/**
 * `text` (JSON or JSONC) without the property or array element at `path`, and
 * without each parent that is left empty by it. Only that value and one comma
 * go: every other byte, comments included, stays. A line left blank goes too.
 */
export function removeJsonValue(text: string, path: JSONPath): string {
  let out = text
  for (let at = path; at.length > 0; at = at.slice(0, -1)) {
    out = removeOne(out, at)
    const parent = findNodeAtLocation(parseTree(out, [], { allowTrailingComma: true })!, at.slice(0, -1))
    if (!parent || (parent.children?.length ?? 0) > 0) break
  }
  return out
}

function removeOne(text: string, path: JSONPath): string {
  const value = findNodeAtLocation(parseTree(text, [], { allowTrailingComma: true })!, path)
  if (!value) return text
  const node = typeof path.at(-1) === 'string' ? value.parent! : value
  const start = node.offset, end = node.offset + node.length
  const siblings = node.parent!.children!
  const i = siblings.indexOf(node)
  const next = siblings[i + 1], previous = siblings[i - 1]
  const previousEnd = previous ? previous.offset + previous.length : 0
  // No comment in between: the separator goes with the value.
  if (next && /^\s*,\s*$/.test(text.slice(end, next.offset))) return text.slice(0, start) + text.slice(next.offset)
  if (!next && previous && /^\s*,\s*$/.test(text.slice(previousEnd, start))) return text.slice(0, previousEnd) + text.slice(end)
  const scanner = createScanner(text, true)
  scanner.setPosition(end)
  if ((scanner.scan() as number) === COMMA) return cut(cut(text, scanner.getTokenOffset(), scanner.getTokenOffset() + 1), start, end)
  if (!previous) return cut(text, start, end)
  scanner.setPosition(previousEnd)
  scanner.scan() // the comma before it
  const comma = scanner.getTokenOffset()
  return cut(cut(text, start, end), comma, comma + 1)
}

/** Remove [start, end), and its whole line when nothing else is left on it. */
function cut(text: string, start: number, end: number): string {
  const lineStart = text.lastIndexOf('\n', start - 1) + 1
  const newline = text.indexOf('\n', end)
  const alone = text.slice(lineStart, start).trim() === '' && newline !== -1 && text.slice(end, newline).trim() === ''
  return alone ? text.slice(0, lineStart) + text.slice(newline + 1) : text.slice(0, start) + text.slice(end)
}

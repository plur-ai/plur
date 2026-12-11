import { createScanner, parse, SyntaxKind, type ParseError } from 'jsonc-parser'

/**
 * Strip line and block comments from JSONC while preserving line breaks
 * (so parse errors keep their line numbers).
 */
export function stripJsonc(text: string): string {
  const scanner = createScanner(text, false)
  let out = ''
  let lastEnd = 0
  for (let token = scanner.scan(); token !== SyntaxKind.EOF; token = scanner.scan()) {
    if (token === SyntaxKind.LineCommentTrivia || token === SyntaxKind.BlockCommentTrivia) {
      const start = scanner.getTokenOffset()
      const end = start + scanner.getTokenLength()
      out += text.slice(lastEnd, start)
      out += text.slice(start, end).replace(/[^\r\n]/g, ' ')
      lastEnd = end
    }
  }
  return out + text.slice(lastEnd)
}

/**
 * Parse JSONC (comments and trailing commas, as opencode accepts).
 * Rejects malformed constructs like `{,}`, `[,]`, `[1,,]`, and unterminated
 * comments/strings by throwing SyntaxError. Accepts a leading UTF-8 BOM.
 */
export function parseJsonc(text: string): unknown {
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
  const errors: ParseError[] = []
  const value: unknown = parse(src, errors, { allowTrailingComma: true })
  if (errors.length > 0 || (value === undefined && src.trim().length === 0)) {
    throw new SyntaxError(`Invalid JSONC (code ${errors[0]?.error ?? 0} at offset ${errors[0]?.offset ?? 0})`)
  }
  return value
}

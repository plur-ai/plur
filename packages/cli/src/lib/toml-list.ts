/**
 * Edits to one list of tables in a user's TOML file (`[[key]]` blocks or an
 * inline `key = [ {…} ]`), by syntax range: every other byte stays.
 */
import { getStaticTOMLValue, parseTOML, type AST } from 'toml-eslint-parser'
import { tomlLiteral, type TomlValue } from './toml-literal.js'

export type TomlItem = Record<string, unknown>
export type TomlFields = Record<string, TomlValue>

interface Found { value: TomlItem; pairs: AST.TOMLKeyValue[]; start: number; end: number; comments: boolean }
interface List { items: Found[]; inline: AST.TOMLArray | null }

function parse(text: string, key: string): List {
  let ast: AST.TOMLProgram
  try { ast = parseTOML(text, { tomlVersion: '1.0' }) } catch {
    // The parser's message can quote the line, and so a token.
    throw new Error('it is not valid TOML')
  }
  const listed = (getStaticTOMLValue(ast) as Record<string, unknown>)[key]
  if (listed === undefined) return { items: [], inline: null }
  if (!Array.isArray(listed) || listed.some(v => !v || typeof v !== 'object' || Array.isArray(v))) throw new Error(`"${key}" is not a list of tables`)
  return inlineList(ast, key, listed as TomlItem[]) ?? { items: tableItems(ast, key, listed as TomlItem[]), inline: null }
}

const hasComment = (ast: AST.TOMLProgram, [start, end]: AST.Range) => ast.comments.some(c => c.range[0] >= start && c.range[1] <= end)

/** `key = [ {…} ]` at the top level, or null when the list is written another way. */
function inlineList(ast: AST.TOMLProgram, key: string, listed: TomlItem[]): List | null {
  for (const node of ast.body[0].body) {
    if (node.type !== 'TOMLKeyValue' || node.key.keys.length !== 1 || node.value.type !== 'TOMLArray') continue
    if (getStaticTOMLValue(node.key).toString() !== key) continue
    const items = node.value.elements.map((e, i) => ({
      value: listed[i], pairs: e.type === 'TOMLInlineTable' ? e.body : [],
      start: e.range[0], end: e.range[1], comments: hasComment(ast, e.range),
    }))
    return { items, inline: node.value }
  }
  return null
}

/** The `[[key]]` blocks. */
function tableItems(ast: AST.TOMLProgram, key: string, listed: TomlItem[]): Found[] {
  const items: Found[] = []
  for (const node of ast.body[0].body) {
    if (node.type !== 'TOMLTable' || node.resolvedKey[0] !== key) continue
    const at = node.resolvedKey[1]
    if (typeof at !== 'number') throw new Error(`"${key}" is not a list of tables`)
    if (node.resolvedKey.length === 2) {
      items[at] = { value: listed[at], pairs: node.body, start: node.range[0], end: node.range[1], comments: hasComment(ast, node.range) }
    } else if (items[at]) {
      // A sub-table such as [mcp_servers.env] belongs to the item above it.
      items[at].end = node.range[1]
      items[at].comments ||= hasComment(ast, node.range)
    }
  }
  if (items.length !== listed.length) throw new Error(`"${key}" is written in a form PLUR does not edit`)
  return items
}

const eol = (text: string) => text.includes('\r\n') ? '\r\n' : '\n'

export function readTomlList(text: string, key: string): TomlItem[] {
  return parse(text, key).items.map(i => i.value)
}

export function addTomlItem(text: string, key: string, fields: TomlFields): string {
  const { inline } = parse(text, key)
  const nl = eol(text)
  let out: string
  if (inline) {
    const last = inline.elements.at(-1)
    const at = last ? last.range[1] : inline.range[0] + 1
    out = text.slice(0, at) + (last ? ', ' : '') + inlineTable(fields) + text.slice(at)
  } else {
    const gap = text === '' ? '' : text.endsWith('\n') ? nl : nl + nl
    out = `${text}${gap}[[${key}]]${nl}${Object.entries(fields).map(([k, v]) => `${k} = ${tomlLiteral(v)}${nl}`).join('')}`
  }
  parse(out, key)
  return out
}

/** Set fields of item `index`; the item's other fields keep their bytes. */
export function setTomlFields(text: string, key: string, index: number, fields: TomlFields): string {
  const { items, inline } = parse(text, key)
  const { pairs } = items[index]
  const edits: Array<{ at: number; end: number; text: string }> = []
  for (const [name, value] of Object.entries(fields)) {
    const pair = pairs.find(p => p.key.keys.length === 1 && getStaticTOMLValue(p.key).toString() === name)
    if (pair) edits.push({ at: pair.value.range[0], end: pair.value.range[1], text: tomlLiteral(value) })
    else {
      const after = pairs[0].range[1]
      // On its own line before the next field, so a comment on the first field stays with it.
      edits.push(inline
        ? { at: after, end: after, text: `, ${name} = ${tomlLiteral(value)}` }
        : { at: pairs[0].range[0], end: pairs[0].range[0], text: `${name} = ${tomlLiteral(value)}${eol(text)}` })
    }
  }
  let out = text
  for (const e of edits.sort((a, b) => b.at - a.at)) out = out.slice(0, e.at) + e.text + out.slice(e.end)
  parse(out, key)
  return out
}

/** Remove the items `own` accepts. An item with a comment inside is kept and counted. */
export function removeTomlItems(text: string, key: string, own: (item: TomlItem) => boolean): { text: string; removed: number; kept: number } {
  let out = text, removed = 0, kept = 0
  for (let i = parse(text, key).items.length - 1; i >= 0; i--) {
    const { items, inline } = parse(out, key)
    const item = items[i]
    if (!own(item.value)) continue
    if (item.comments) { kept++; continue }
    if (inline) {
      const [from, to] = i > 0 ? [items[i - 1].end, item.end] : [item.start, items[1]?.start ?? item.end]
      out = out.slice(0, from) + out.slice(to)
    } else {
      const rest = out.slice(item.end)
      const blank = /^[ \t]*(?:\r?\n[ \t]*)*/.exec(rest)![0]
      out = blank.length < rest.length
        ? out.slice(0, item.start) + rest.slice(blank.length)
        : out.slice(0, item.start).replace(/(\r?\n)(?:[ \t]*\r?\n)+$/, '$1')
    }
    removed++
  }
  parse(out, key)
  return { text: out, removed, kept }
}

function inlineTable(fields: TomlFields): string {
  return '{ ' + Object.entries(fields).map(([k, v]) => `${k} = ${tomlLiteral(v)}`).join(', ') + ' }'
}

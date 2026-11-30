/**
 * Size budget for the plur_session_start response (#1045).
 *
 * A host may cap one tool result. Claude Code moves a result over its cap
 * (25,000 tokens by default for MCP tools) to a file and gives the model a
 * short note instead, so the injected memory is retrieved but never read, and
 * the call still looks like a normal start. One reported response was 102,441
 * characters; another was about 80,000.
 *
 * SESSION_START_MAX_CHARS is measured on the text the server sends
 * (`JSON.stringify(result, null, 2)`). 20,000 characters is under 10,000
 * tokens even for dense text (ids, JSON punctuation, non-Latin scripts tokenize
 * at 2–3 characters per token), so it stays well under the 25,000-token cap,
 * leaves room for a host with a lower cap, and still fits the default
 * injection (2,000 tokens, about 8,000 characters) with the guide around it.
 *
 * When the response is over the budget, the rest is not dropped silently:
 *   - engrams that do not fit are kept, in rank order, as further pages of the
 *     same session (`plur_session_start { task, session_id, page: 2 }`);
 *   - long lists (remote scopes, discovery rows, store errors, flush
 *     warnings) are shortened, with the total and the tool that lists them;
 *   - `memory` says which happened: `status: "loaded"` (everything selected is
 *     in this response) or `status: "paged"` (more pages follow).
 */

export const SESSION_START_MAX_CHARS = 20_000

/** Rows kept per shortened list. */
const LIST_KEEP = 5
/** Remote scopes kept when the list is shortened (as many as the guide names). */
const SCOPES_KEEP = 20
/** Characters kept free on a page for the envelope around the engram text. */
const PAGE_ENVELOPE = 2_000
/** How long a session's further pages stay available (the session TTL). */
const PAGES_TTL_MS = 8 * 60 * 60 * 1000

export interface SessionMemoryStatus {
  /** `loaded`: every selected engram is in this response. `paged`: more pages follow. */
  status: 'loaded' | 'paged'
  engrams_selected: number
  engrams_shown: number
  page: number
  pages: number
  /** Ids on the later pages, in rank order. */
  omitted_ids?: string[]
  /** The call that returns the next page. */
  next_page?: string
  /** Fields shortened to fit, each with where the full value is. */
  trimmed?: string[]
  /** Size of this response, in characters, and the budget it was held under. */
  chars: number
  budget: number
}

export function responseChars(x: unknown): number {
  return JSON.stringify(x, null, 2).length
}

interface Block { section: string | null; id?: string; text: string }

/**
 * Split an injection text into blocks in order: one per engram entry (its
 * `[ID] …` line and the indented lines under it, which stay together because
 * a rule without its conditions is a different rule), and one per other line.
 */
export function splitInjection(text: string): Block[] {
  const blocks: Block[] = []
  let section: string | null = null
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue
    if (line.startsWith('## ')) { section = line; continue }
    if (/^\s/.test(line) && blocks.length > 0 && blocks[blocks.length - 1].id) {
      blocks[blocks.length - 1].text += `\n${line}`
      continue
    }
    const id = /^\[([^\]\s]+)\]/.exec(line)?.[1]
    blocks.push({ section, ...(id ? { id } : {}), text: line })
  }
  return blocks
}

export function joinBlocks(blocks: Block[]): string {
  const out: string[] = []
  let section: string | null | undefined
  for (const b of blocks) {
    if (b.section !== section) {
      if (b.section) out.push(`${out.length ? '\n' : ''}${b.section}\n`)
      section = b.section
    }
    out.push(b.text)
  }
  return out.join('\n')
}

/** Cut one block to `max` characters, saying so. */
function cutBlock(b: Block, max: number): Block {
  if (b.text.length <= max) return b
  const marker = ' … [cut to fit the session-start budget]'
  return { ...b, text: b.text.slice(0, Math.max(0, max - marker.length)) + marker }
}

/** Pack blocks into pages of at most `cap` characters each, in order. */
function paginate(blocks: Block[], cap: number): Block[][] {
  const pages: Block[][] = []
  let cur: Block[] = []
  for (const raw of blocks) {
    const b = cutBlock(raw, cap - 200)
    if (cur.length && joinBlocks([...cur, b]).length > cap) { pages.push(cur); cur = [] }
    cur.push(b)
  }
  if (cur.length) pages.push(cur)
  return pages
}

const _pages = new Map<string, { at: number; pages: string[]; ids: string[][] }>()

function evictPages(now: number): void {
  for (const [k, v] of _pages) if (now - v.at > PAGES_TTL_MS) _pages.delete(k)
}

function nextPageCall(sessionId: string, page: number): string {
  return `plur_session_start { task: <the same task>, session_id: "${sessionId}", page: ${page} }`
}

/**
 * Collapse flush warnings that differ only in the engram they name, so a
 * hundred writes queued for one reason are one line, not a hundred (#1969).
 */
export function collapseFlushWarnings(warnings: readonly string[]): string[] {
  const groups = new Map<string, { text: string; count: number }>()
  for (const w of warnings) {
    let key = w
    const m = /^([A-Za-z][\w.-]*-[\w.-]+):? (.*)$/s.exec(w)
    if (m) {
      key = /^queued \S+ \(\d+d ago\) — consider manual resolution$/.test(m[2])
        ? 'queued more than 7 days ago — consider manual resolution (`plur outbox` lists them)'
        : m[2]
    }
    const g = groups.get(key)
    if (g) g.count++
    else groups.set(key, { text: m ? key : w, count: 1 })
  }
  return [...groups.values()].map(g => (g.count > 1 ? `${g.text} (${g.count} writes)` : g.text))
}

/**
 * Hold a session-start response under `maxChars`, keeping what is read first.
 * Adds `memory` (right after `session_id`) in every case.
 */
export function fitSessionStartResponse(
  response: Record<string, unknown>,
  opts: { maxChars?: number; now?: number } = {},
): Record<string, unknown> {
  const budget = opts.maxChars ?? SESSION_START_MAX_CHARS
  const now = opts.now ?? Date.now()
  evictPages(now)
  const sessionId = String(response.session_id ?? '')
  const r: Record<string, unknown> = { ...response }
  const trimmed: string[] = []
  const engrams = r.engrams && !Array.isArray(r.engrams) ? { ...(r.engrams as { text: string; count: number; injected_ids: string[] }) } : null
  const selected = engrams?.count ?? 0
  const memory: SessionMemoryStatus = {
    status: 'loaded', engrams_selected: selected, engrams_shown: selected, page: 1, pages: 1, chars: 0, budget,
  }
  const assemble = (): Record<string, unknown> => {
    const { session_id, ...rest } = r
    return { session_id, memory: { ...memory, ...(trimmed.length ? { trimmed } : {}) }, ...rest, ...(engrams ? { engrams } : {}) }
  }
  const over = () => responseChars(assemble()) > budget
  const shorten = (key: string, keep: number, where: string) => {
    if (!over()) return
    const list = r[key]
    if (!Array.isArray(list) || list.length <= keep) return
    r[key] = list.slice(0, keep)
    r[`${key}_total`] = list.length
    trimmed.push(`${key}: ${keep} of ${list.length} shown; ${where}`)
  }

  // 1. Lists nobody reads in full, longest-lived first.
  if (over() && r.outbox && typeof r.outbox === 'object') {
    const ob = r.outbox as Record<string, unknown>
    const w = Array.isArray(ob.warnings) ? ob.warnings as string[] : []
    if (w.length > LIST_KEEP) {
      r.outbox = { ...ob, warnings: w.slice(0, LIST_KEEP), warnings_total: w.length }
      trimmed.push(`outbox.warnings: ${LIST_KEEP} of ${w.length} shown; plur_outbox lists every queued write`)
    }
  }
  shorten('remote_scopes', SCOPES_KEEP, 'plur_stores_list lists every registered scope')
  shorten('discovery', LIST_KEEP, 'plur_status has every server')
  shorten('store_errors', LIST_KEEP, 'plur_status has every store error')
  shorten('server_status', LIST_KEEP, 'the same lines are in guide')

  // 2. The engrams: the head stays, in rank order (constraints first), and the
  // rest becomes further pages of this session.
  if (over() && engrams?.text) {
    const blocks = splitInjection(engrams.text)
    const withoutText = responseChars({ ...assemble(), engrams: { ...engrams, text: '' } })
    // Room for the notice, the omitted ids and the guide line added below.
    const reserve = 600 + blocks.filter(b => b.id).reduce((n, b) => n + b.id!.length + 4, 0)
    const room = Math.max(0, budget - withoutText - reserve)
    const head: Block[] = []
    let i = 0
    for (; i < blocks.length; i++) {
      // JSON escapes newlines and quotes; measure what is sent.
      if (JSON.stringify(joinBlocks([...head, blocks[i]])).length > room) break
      head.push(blocks[i])
    }
    if (head.length === 0 && blocks.length > 0) { head.push(cutBlock(blocks[0], Math.max(200, room - 100))); i = 1 }
    const rest = blocks.slice(i)
    if (rest.length > 0) {
      const later = paginate(rest, budget - PAGE_ENVELOPE)
      const omitted = rest.filter(b => b.id).map(b => b.id!)
      const pages = later.map(p => joinBlocks(p))
      _pages.set(sessionId, { at: now, pages, ids: later.map(p => p.filter(b => b.id).map(b => b.id!)) })
      memory.status = 'paged'
      memory.pages = 1 + pages.length
      memory.engrams_shown = head.filter(b => b.id).length
      memory.omitted_ids = omitted
      memory.next_page = nextPageCall(sessionId, 2)
      engrams.text = joinBlocks(head)
        + `\n\n## MORE ON THE NEXT PAGE\n${omitted.length} more selected engram(s) did not fit this response `
        + `(budget ${budget} characters). They are not loaded yet; get them with ${memory.next_page}.`
      r.guide = `⚠️ MEMORY PAGED: ${memory.engrams_shown} of ${selected} selected engrams are in this response; `
        + `the rest are on ${pages.length} more page(s). Get page 2 with ${memory.next_page} before relying on memory.\n\n${String(r.guide ?? '')}`
    }
  }

  // 3. Last resort: the guide is cut, then optional fields go.
  if (over() && typeof r.guide === 'string') {
    const marker = '\n… [guide cut to fit the session-start budget; plur_status and plur_doctor have the rest]'
    const excess = responseChars(assemble()) - budget
    const g = r.guide as string
    r.guide = g.slice(0, Math.max(0, g.length - excess - marker.length - 50)) + marker
    trimmed.push('guide: cut at the end')
  }
  for (const key of ['remote_scopes', 'discovery', 'store_errors', 'server_status', 'outbox', 'setup_hint', 'follow_up', 'remote_stores']) {
    if (!over()) break
    if (r[key] !== undefined) { delete r[key]; trimmed.push(`${key}: left out to fit`) }
  }

  const out = assemble()
  setChars(out)
  return out
}

/**
 * A later page of a session's injection, or an error when the session has no
 * such page (unknown, expired, or not paged).
 */
export function sessionStartPage(sessionId: string, page: number, opts: { maxChars?: number } = {}): Record<string, unknown> {
  const budget = opts.maxChars ?? SESSION_START_MAX_CHARS
  const stored = _pages.get(sessionId)
  if (!stored) {
    return { error: `No further pages for session ${sessionId}: it was not paged, it expired, or the id is wrong. Call plur_session_start without page to start a session.` }
  }
  const total = stored.pages.length + 1
  if (!Number.isInteger(page) || page < 2 || page > total) {
    return { error: `page must be a whole number from 2 to ${total} for session ${sessionId}.` }
  }
  const text = stored.pages[page - 2]
  const ids = stored.ids[page - 2]
  const later = stored.ids.slice(page - 1).flat()
  const memory: SessionMemoryStatus = {
    status: page < total ? 'paged' : 'loaded',
    engrams_selected: stored.ids.flat().length,
    engrams_shown: ids.length,
    page, pages: total,
    ...(later.length ? { omitted_ids: later, next_page: nextPageCall(sessionId, page + 1) } : {}),
    chars: 0, budget,
  }
  const out: Record<string, unknown> = {
    session_id: sessionId,
    memory,
    engrams: { text, count: ids.length, injected_ids: ids },
    guide: page < total
      ? `Page ${page} of ${total} of this session's memory. Get the next with ${memory.next_page}.`
      : `Page ${page} of ${total}: the last page. Every engram selected at session start has now been returned.`,
  }
  setChars(out)
  return out
}

/** Record the response's own size in `memory.chars` (counted twice: the number has digits too). */
function setChars(out: Record<string, unknown>): void {
  const m = out.memory as SessionMemoryStatus
  m.chars = responseChars(out)
  m.chars = responseChars(out)
}

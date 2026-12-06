/**
 * #1045: plur_session_start stays under a size budget, and the caller can tell
 * "memory loaded" from "memory paged".
 *
 * Observed: a session start returned 102,441 characters (another about
 * 80,000). The host moved the result to a file, the agent read none of it, and
 * the call looked like a normal start. Now the response is held under
 * SESSION_START_MAX_CHARS, `memory.status` says whether every selected engram
 * is in it, and the rest comes back as further pages of the same session.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { Plur } from '@plur-ai/core'
import { getToolDefinitions } from '../src/tools.js'
import { SESSION_START_MAX_CHARS, fitSessionStartResponse, sessionStartPage, collapseFlushWarnings, responseChars } from '../src/session-start-budget.js'

/** What the server sends: server.ts serializes results this way. */
const wire = (x: unknown) => JSON.stringify(x, null, 2).length

describe('plur_session_start size budget (#1045)', () => {
  let dir: string
  let plur: Plur
  const tools = getToolDefinitions('full')
  const call = (args: Record<string, unknown>) =>
    tools.find(t => t.name === 'plur_session_start')!.handler(args, plur) as Promise<Record<string, any>>

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'plur-session-budget-'))
  })
  afterEach(() => { plur?.close?.(); rmSync(dir, { recursive: true, force: true }) })

  function store(injectionBudget: number): void {
    // JSON is valid YAML.
    writeFileSync(join(dir, 'config.yaml'), JSON.stringify({ index: false, embeddings: { enabled: false }, injection_budget: injectionBudget }))
    plur = new Plur({ path: dir })
  }

  it('the budget is well under the 25,000-token tool-result cap even at 2.5 characters per token', () => {
    expect(SESSION_START_MAX_CHARS).toBeLessThanOrEqual(25_000 * 2.5 * 0.5)
    expect(SESSION_START_MAX_CHARS).toBeGreaterThanOrEqual(15_000)
  })

  it('a small injection is reported as loaded, in full', async () => {
    store(2000)
    await plur.learn('Deploy reviews always run the canary first', { type: 'behavioral', domain: 'deploy' })
    const res = await call({ task: 'deploy reviews canary' })
    expect(res.memory).toMatchObject({ status: 'loaded', page: 1, pages: 1, budget: SESSION_START_MAX_CHARS })
    expect(res.memory.engrams_shown).toBe(res.engrams.count)
    expect(res.memory.omitted_ids).toBeUndefined()
    expect(wire(res)).toBeLessThanOrEqual(SESSION_START_MAX_CHARS)
    expect(res.memory.chars).toBe(wire(res))
  })

  it('an injection over the budget is held under it, says it is paged, and every engram comes back on later pages', async () => {
    store(60_000)
    for (let i = 0; i < 40; i++) {
      await plur.learn(
        `Deployment rule ${i}: the release pipeline for service ${i} must run the canary stage, wait for the error budget check, `
        + `and record the rollback command in the release notes before promoting to production (${'operational detail for this service '.repeat(60)})`,
        { type: 'behavioral', domain: 'deploy' },
      )
    }
    const res = await call({ task: 'release pipeline canary deployment rollback production' })
    // Unbounded, this injection alone is far over the budget (each engram is ~2,400 characters).
    expect(res.engrams.count).toBeGreaterThan(8)
    expect(wire(res)).toBeLessThanOrEqual(SESSION_START_MAX_CHARS)
    expect(res.memory.status).toBe('paged')
    expect(res.memory.pages).toBeGreaterThan(1)
    expect(res.memory.engrams_shown).toBeLessThan(res.engrams.count)
    expect(res.memory.omitted_ids.length).toBe(res.engrams.count - res.memory.engrams_shown)
    expect(res.memory.next_page).toContain(`session_id: "${res.session_id}"`)
    // Said where it is read, not only in a field.
    expect(String(res.guide)).toMatch(/^⚠️ MEMORY PAGED/)
    expect(res.engrams.text).toContain('MORE ON THE NEXT PAGE')

    // Walk the pages: each under budget, the last one says loaded, and the
    // ids together are exactly the selected set, in rank order.
    const seen: string[] = [...res.engrams.text.matchAll(/^\[([^\]\s]+)\]/gm)].map((m: RegExpMatchArray) => m[1])
    let page = 2
    let last: Record<string, any> = res
    while (last.memory.status === 'paged') {
      last = await call({ task: 'release pipeline canary deployment rollback production', session_id: res.session_id, page })
      expect(last.error).toBeUndefined()
      expect(wire(last)).toBeLessThanOrEqual(SESSION_START_MAX_CHARS)
      expect(last.memory.page).toBe(page)
      seen.push(...last.engrams.injected_ids)
      page++
      expect(page).toBeLessThan(50)
    }
    expect(last.memory.status).toBe('loaded')
    expect(page - 1).toBe(res.memory.pages)
    expect(seen).toEqual(res.engrams.injected_ids)
    expect(new Set(seen).size).toBe(res.engrams.count)
  })

  it('a page request for an unknown session is an error, not an empty success', async () => {
    store(2000)
    const res = await call({ task: 'x', session_id: 'no-such-session', page: 2 })
    expect(res.error).toMatch(/No further pages/)
  })
})

describe('fitSessionStartResponse (#1045)', () => {
  it('holds an enterprise-sized response under the budget and names what it shortened', () => {
    const response = {
      session_id: 's-1',
      engrams: [],
      guide: 'Session started.\n\n' + 'PLUR → server · saving to group:example/team\n\n'.repeat(400),
      remote_scopes: Array.from({ length: 600 }, (_, i) => ({ scope: `group:example/team-${i}`, url: 'https://store.example/sse', description: 'a team scope with a long description', covers: ['deploy', 'release', 'ops'] })),
      server_status: Array.from({ length: 50 }, (_, i) => `PLUR → server · line ${i}`),
      outbox: { flushed: 0, pending: 300, warnings: Array.from({ length: 300 }, (_, i) => `ENG-2026-01-01-${i}: some other per-write warning ${i}`) },
    }
    expect(wire(response)).toBeGreaterThan(80_000)
    const out = fitSessionStartResponse(response)
    expect(wire(out)).toBeLessThanOrEqual(SESSION_START_MAX_CHARS)
    const memory = out.memory as Record<string, any>
    expect(memory.status).toBe('loaded') // no engrams were selected
    expect(memory.trimmed.join('\n')).toMatch(/remote_scopes: 20 of 600 shown; plur_stores_list/)
    expect(memory.trimmed.join('\n')).toMatch(/outbox\.warnings: 5 of 300/)
    expect((out.remote_scopes as unknown[]).length).toBe(20)
    expect(out.remote_scopes_total).toBe(600)
    expect(responseChars(out)).toBe(memory.chars)
    // memory is the second key: read before anything long.
    expect(Object.keys(out).slice(0, 2)).toEqual(['session_id', 'memory'])
  })

  it('leaves a response under the budget unchanged apart from memory', () => {
    const response = { session_id: 's-2', engrams: { text: '## DIRECTIVES\n\n[ENG-1] a rule', count: 1, injected_ids: ['ENG-1'] }, guide: 'ok' }
    const out = fitSessionStartResponse(response)
    expect(out).toMatchObject(response)
    expect(out.memory).toMatchObject({ status: 'loaded', engrams_shown: 1, engrams_selected: 1 })
    expect((out.memory as any).trimmed).toBeUndefined()
  })
})

describe('session-start paging edge cases (0.24.1 audit)', () => {
  /** Every page of a paged response, page 1 first. */
  const allPages = (sid: string, first: Record<string, any>, now?: number): Array<Record<string, any>> => {
    const out = [first]
    for (let p = 2; p <= first.memory.pages; p++) out.push(sessionStartPage(sid, p, now === undefined ? {} : { now }) as Record<string, any>)
    return out
  }

  it('one engram larger than the budget is split across pages, not left in place or cut', () => {
    const body = 'x'.repeat(30_000)
    const out = fitSessionStartResponse({ session_id: 'big-1', engrams: { text: `## CONSTRAINTS\n[ENG-1] ${body}`, count: 1, injected_ids: ['ENG-1'] }, guide: 'g' }) as Record<string, any>
    expect(out.memory.status).toBe('paged')
    const pages = allPages('big-1', out)
    for (const p of pages) expect(wire(p)).toBeLessThanOrEqual(SESSION_START_MAX_CHARS)
    // Every character of the engram comes back across the pages.
    expect(pages.map(p => (p.engrams.text.match(/x/g) ?? []).length).reduce((a, b) => a + b, 0)).toBe(30_000)
    expect(pages[pages.length - 1].memory.status).toBe('loaded')
  })

  it('later pages stay under the budget when the text is mostly characters JSON escapes', () => {
    const blocks = ['[ENG-A] ' + 'a'.repeat(19_000)]
    for (let i = 0; i < 3; i++) blocks.push(`[ENG-Q${i}] ` + '"'.repeat(5_000))
    const ids = ['ENG-A', 'ENG-Q0', 'ENG-Q1', 'ENG-Q2']
    const out = fitSessionStartResponse({ session_id: 'quotes-1', engrams: { text: blocks.join('\n'), count: 4, injected_ids: ids }, guide: 'g' }) as Record<string, any>
    const pages = allPages('quotes-1', out)
    for (const p of pages) expect(wire(p)).toBeLessThanOrEqual(SESSION_START_MAX_CHARS)
    // Quotes in the engram text only: page 1 also says how to get page 2, with the session id in quotes.
    const memoryText = (p: Record<string, any>) => String(p.engrams.text).split('\n\n## MORE ON THE NEXT PAGE')[0]
    expect(pages.map(p => (memoryText(p).match(/"/g) ?? []).length).reduce((a, b) => a + b, 0)).toBe(15_000)
  })

  it('a page asked for after the session lifetime is an error', () => {
    const t0 = 1_000_000_000_000
    const blocks = Array.from({ length: 6 }, (_, i) => `[ENG-${i}] ` + 'w'.repeat(6_000))
    fitSessionStartResponse({ session_id: 'ttl-1', engrams: { text: blocks.join('\n'), count: 6, injected_ids: blocks.map((_, i) => `ENG-${i}`) }, guide: 'g' }, { now: t0 })
    expect(sessionStartPage('ttl-1', 2, { now: t0 + 60_000 }).error).toBeUndefined()
    expect(sessionStartPage('ttl-1', 2, { now: t0 + 9 * 60 * 60 * 1000 }).error).toMatch(/expired/)
  })
})

describe('collapseFlushWarnings (#1969)', () => {
  it('one line per reason, not one per write', () => {
    const w = [
      ...Array.from({ length: 40 }, (_, i) => `ENG-2026-01-01-${i}: no matching remote store for scope group:example/a`),
      ...Array.from({ length: 3 }, (_, i) => `ENG-2026-01-02-${i} queued 2026-01-02T00:00:00Z (${30 + i}d ago) — consider manual resolution`),
      'https://store.example/sse: skipped — circuit breaker open, retrying in ~30s. Queued engrams stay queued.',
    ]
    const out = collapseFlushWarnings(w)
    expect(out).toEqual([
      'no matching remote store for scope group:example/a (40 writes)',
      'queued more than 7 days ago — consider manual resolution (`plur outbox` lists them) (3 writes)',
      'https://store.example/sse: skipped — circuit breaker open, retrying in ~30s. Queued engrams stay queued.',
    ])
  })
})

// #1988: budgets and guides at the edges.
describe('session-start paging at the edges', () => {
  const response = (guide: string, text: string, ids: string[]) => ({
    session_id: `edge-${guide.length}-${text.length}`, guide, engrams: { text, count: ids.length, injected_ids: ids },
  })

  it('a budget smaller than the page envelope returns, and every character comes back', () => {
    const r = fitSessionStartResponse(response('g', `[ENG-1] ${'x'.repeat(20_000)}`, ['ENG-1']), { maxChars: 1200 }) as any
    expect(r.memory.status).toBe('paged')
    let x = 0
    const count = (t: string) => { x += (t.match(/x/g) ?? []).length - (t.match(/next/g) ?? []).length }
    count(r.engrams.text.split('## MORE ON THE NEXT PAGE')[0])
    for (let p = 2; p <= r.memory.pages; p++) count((sessionStartPage(r.session_id, p) as any).engrams.text)
    expect(x).toBe(20_000)
  })

  it('a response with a 19,500-character guide stays within the budget', () => {
    for (const n of [18_000, 19_500, 19_900, 25_000]) {
      const r = fitSessionStartResponse(response('g'.repeat(n), '[ENG-1] a rule', ['ENG-1']))
      expect(responseChars(r), String(n)).toBeLessThanOrEqual(SESSION_START_MAX_CHARS)
    }
  })

  it('the first constraint is on page 1, whatever the length of the guide', () => {
    const text = `## CONSTRAINTS\n\n[ENG-1] Never deploy on Friday\n${Array.from({ length: 30 }, (_, i) => `[ENG-${i + 2}] ${'y'.repeat(300)}`).join('\n')}`
    const r = fitSessionStartResponse(response('g'.repeat(19_500), text, Array.from({ length: 31 }, (_, i) => `ENG-${i + 1}`))) as any
    expect(r.engrams.text).toContain('[ENG-1] Never deploy on Friday')
    expect(responseChars(r)).toBeLessThanOrEqual(SESSION_START_MAX_CHARS)
  })
})

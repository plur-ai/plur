/**
 * @plur-ai/core holds no provenance-gateway client and gains no new network
 * code (0.23 code review, finding 10; owner decision 2026-10-28: PLUR speaks
 * only HTTP to the provenance gateway, from the CLI and MCP layers, and no
 * PLUR repo carries a Swarm or Bee client).
 *
 * The files below already made network calls before 0.23 (remote stores, the
 * optional OpenAI embedder, the version check, pack downloads, remote recall,
 * opt-in telemetry). Device sign-in (0.24.1, #1979) joined them
 * with the owner's approval: HTTPS to the organisation's own server only, like
 * the remote store. They are
 * pinned so that a new network call anywhere else in core fails here, and so
 * that removing one shrinks the list on purpose.
 *
 * A file can also send a request without naming `fetch`: by calling the shared
 * fetch for requests that carry a team key (`authenticatedFetch`). Until 0.25.1
 * its only callers were files pinned below. The 0.25.1 restructuring moved the
 * paging of a team store and the recall request into files of their own, so the
 * callers of the shared fetch are pinned by name as well.
 */
import { describe, it, expect } from 'vitest'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const SRC = join(fileURLToPath(new URL('.', import.meta.url)), '..', 'src')

const PRE_EXISTING_NETWORK = new Set([
  'version-check.ts',
  'embedders/openai.ts',
  'packs/download.ts',
  'store/remote-store.ts',
  // 0.25: the fetch those three share, for requests that carry a team key.
  'store/authenticated-fetch.ts',
  'remote-recall.ts',
  'telemetry-flush.ts',
  'telemetry-miss-signal.ts',
  'device-sign-in.ts',
])

/**
 * The files that send a request through the shared fetch. `store/remote-pagination.ts` and
 * `remote-recall-dial.ts` hold requests that were in `store/remote-store.ts` and `remote-recall.ts`
 * until 0.25.1: the same requests, in another file.
 */
const SENDS_THROUGH_SHARED_FETCH = new Set([
  'device-sign-in.ts',
  'remote-recall-dial.ts',
  'store/remote-pagination.ts',
  'store/remote-store.ts',
])

function files(dir: string): string[] {
  return readdirSync(dir).flatMap(name => {
    const p = join(dir, name)
    return statSync(p).isDirectory() ? files(p) : p.endsWith('.ts') ? [p] : []
  })
}

const NETWORK = /\bfetch\s*\(|\?\?\s*fetch\b|(?<![=!<>])=\s*fetch\b|globalThis\.fetch\b|from ['"](?:node:)?https?['"]|require\(['"](?:node:)?https?['"]\)|from ['"](?:node:)?net['"]/
const SHARED_FETCH_CALL = /\bauthenticatedFetch\s*\(/
/** Path under src/, with forward slashes on every platform. */
const name = (f: string): string => relative(SRC, f).split(sep).join('/')
const GATEWAY = /provenance-gateway|\/api\/v1\/data\b|\/api\/v1\/pool\b|\/api\/v1\/notary\b|bee-js|@ethersphere/

describe('core carries no provenance-gateway client', () => {
  it('no core source file references the gateway or a Swarm/Bee library', () => {
    const hits = files(SRC).filter(f => GATEWAY.test(readFileSync(f, 'utf8'))).map(f => relative(SRC, f))
    expect(hits, `gateway code in core: ${hits.join(', ')}`).toEqual([])
  })

  it('no new network call in core beyond the pinned pre-0.23 files', () => {
    const hits = files(SRC).filter(f => NETWORK.test(readFileSync(f, 'utf8'))).map(f => relative(SRC, f))
    expect(hits.filter(h => !PRE_EXISTING_NETWORK.has(h)), 'network code added to core').toEqual([])
  })

  it('every pinned file still makes a network call, so a removal shrinks the list on purpose', () => {
    const hits = new Set(files(SRC).filter(f => NETWORK.test(readFileSync(f, 'utf8'))).map(name))
    expect([...PRE_EXISTING_NETWORK].filter(p => !hits.has(p)), 'pinned, but no network call is left in it').toEqual([])
  })

  it('only the pinned files send a request through the shared fetch', () => {
    const all = files(SRC)
    // The helper has to be where this test looks for its callers; a rename or a second helper fails here.
    const definedIn = all.filter(f => /\bexport (?:async )?function authenticatedFetch\b/.test(readFileSync(f, 'utf8'))).map(name)
    expect(definedIn).toEqual(['store/authenticated-fetch.ts'])
    const callers = all.filter(f => name(f) !== definedIn[0] && SHARED_FETCH_CALL.test(readFileSync(f, 'utf8'))).map(name).sort()
    expect(callers, 'the files that send through the shared fetch are not the pinned ones').toEqual([...SENDS_THROUGH_SHARED_FETCH].sort())
  })
})

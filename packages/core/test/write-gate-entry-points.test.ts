/**
 * Every way of saving goes through the one write gate.
 *
 * ENTRY_POINTS lists every write entry point of the engine. For each of them
 * and each input, three things are compared with what `learn()` does with the
 * same input: the bytes that end up stored, the refusal, and the repairs the
 * gate reported (`changes`). The gate's answer is read at the one seam every
 * path calls (`Plur.admitWrite`), so a path that stopped calling the gate
 * fails here, not only a path that stores something different.
 *
 * Credential-shaped text is built by concatenation, so this file holds none.
 */
import { describe, it, expect, afterEach } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import yaml from 'js-yaml'
import { Plur } from '../src/index.js'
import { runImport } from '../../ext-importers/src/index.js'
import { consolidateApply, consolidatePlan } from '../../ext-consolidate/src/index.js'
import type { Engram } from '../src/schemas/engram.js'
import { _setCachedEmbedder, resetEmbedder, setEmbeddingsEnabled } from '../src/embeddings.js'
import { PIN_AUDIT_PROPOSAL_KIND, PIN_AUDIT_PROPOSAL_VERSION, type PinAuditProposal } from '../src/pin-audit.js'
import { MAX_STATEMENT_BYTES, type WriteAdmission, type WriteRequest } from '../src/write-gate.js'
import { axis, near } from './fixtures/consolidate-vectors.js'
import { storeRows } from './queued-rows.js'

const REMOTE_SCOPE = 'group:acme/eng'
const bytes = (s: string) => Buffer.byteLength(s, 'utf8')

/** Plain words padded to exactly `n` bytes. No word here is one the ingest patterns look for. */
function sized(n: number, marker: string): string {
  const filler = ' lorem ipsum dolor sit amet'
  let s = `${marker} runbook detail`
  while (bytes(s) + bytes(filler) <= n) s += filler
  return s + 'x'.repeat(n - bytes(s))
}

const TOKEN = 'gh' + 'p_' + 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8'
const WITH_TOKEN = `The release script pushes with ${TOKEN} from the runner`
const CLEAN = 'Rotate the staging certificates each quarter kestrelmarker'

const INPUTS = {
  'a line break and nothing else': '\n',
  'a NUL character': 'alpha' + String.fromCharCode(0) + 'beta gamma delta',
  'cafe in decomposed (NFD) form': 'The cafe' + String.fromCharCode(0x301) + ' opens at nine each morning',
  'a 20 KiB statement': sized(20 * 1024, 'twentykib'),
  'text that looks like tool-call markup': 'x <parameter name= y',
  'a GitHub-token-shaped string': WITH_TOKEN,
  'exactly 4,096 bytes': sized(4096, 'atcap'),
  '4,097 bytes': sized(4097, 'oneover'),
  '2,000 three-byte characters (6,000 bytes)': String.fromCharCode(0x8a9e).repeat(2000),
} as const
type InputName = keyof typeof INPUTS

/** What `learn()` is expected to do with each input: the reference every other entry point is held to. */
const EXPECTED: Record<InputName, { stored: string | null; refusal: string | null; changes: string[] }> = {
  'a line break and nothing else': { stored: null, refusal: 'empty', changes: [] },
  'a NUL character': { stored: 'alpha\\0beta gamma delta', refusal: null, changes: ['nul_escaped'] },
  'cafe in decomposed (NFD) form': { stored: 'The caf' + String.fromCharCode(0xe9) + ' opens at nine each morning', refusal: null, changes: ['unicode_normalised'] },
  'a 20 KiB statement': { stored: null, refusal: 'too_long', changes: [] },
  'text that looks like tool-call markup': { stored: 'x <parameter name= y', refusal: null, changes: [] },
  'a GitHub-token-shaped string': { stored: null, refusal: 'credential', changes: [] },
  'exactly 4,096 bytes': { stored: INPUTS['exactly 4,096 bytes'], refusal: null, changes: [] },
  '4,097 bytes': { stored: null, refusal: 'too_long', changes: [] },
  '2,000 three-byte characters (6,000 bytes)': { stored: null, refusal: 'too_long', changes: [] },
}

interface Bench {
  dir: string
  plur: Plur
  /** Every answer the gate gave since the last reset. */
  gate: Array<{ request: WriteRequest; answer: WriteAdmission }>
  /** Rows the stubbed team server received. */
  posted: Engram[]
  patched: Array<Record<string, unknown>>
  /** When set, the stubbed team server fails and a save takes the queue. */
  serverDown: boolean
}

async function open(config = ''): Promise<Bench> {
  const dir = mkdtempSync(join(tmpdir(), 'plur-gate-entry-'))
  writeFileSync(join(dir, 'engrams.yaml'), 'engrams: []\n')
  writeFileSync(join(dir, 'config.yaml'),
    `backend: yaml\nconsolidate:\n  apply_enabled: true\n${config}`
    + `stores:\n  - scope: "${REMOTE_SCOPE}"\n    url: "https://example.invalid"\n    token: "t"\n`)
  const plur = new Plur({ path: dir, autoDiscover: false })
  await plur.ready()
  const b: Bench = { dir, plur, gate: [], posted: [], patched: [], serverDown: false }
  ;(plur as unknown as { _getRemoteDriver: () => unknown })._getRemoteDriver = () => ({
    appendAndGetServerId: async (engram: Engram) => {
      if (b.serverDown) throw new Error('Remote store append failed: 503')
      b.posted.push(engram)
      return { id: 'ENG-2026-09-03-777' }
    },
    append: async (engram: Engram) => {
      if (b.serverDown) throw new Error('Remote store append failed: 503')
      b.posted.push(engram)
    },
    patch: async (_id: string, body: Record<string, unknown>) => { b.patched.push(body); return { id: _id, ...body } },
    getById: async () => null,
  })
  // The one seam: `_admitWrite` and the dry-run check both go through it.
  const real = plur.admitWrite.bind(plur)
  plur.admitWrite = (request: WriteRequest) => {
    const answer = real(request)
    b.gate.push({ request, answer })
    return answer
  }
  return b
}

function rowsOnDisk(dir: string): Map<string, string> {
  const rows = storeRows(dir) as Engram[]
  return new Map(rows.filter(r => r.status !== 'retired').map(r => [r.id, r.statement]))
}

interface EntryPoint {
  name: string
  /** Inputs this entry point cannot be handed whole, and why. */
  notApplicable?: Partial<Record<InputName, string>>
  /** Anything the save needs first (a memory to change, a plan). Its gate calls and rows are not the save's. */
  prepare?(b: Bench): Promise<unknown>
  /** The save. May throw for a refusal. */
  save(b: Bench, text: string, prepared: any): Promise<unknown>
  /** Where the statement ends up when it is not a row of the local store. */
  storedElsewhere?(b: Bench): string | null
}

const base = (b: Bench, extra: Record<string, unknown> = {}) =>
  b.plur.learn('Restart the worker after a deploy finishes', { scope: 'global', ...extra })

const DIM = 32
const A = 'Restart the queue worker after each deploy'
const B = 'After each deploy restart the queue worker'

const ENTRY_POINTS: EntryPoint[] = [
  { name: 'learn', save: (b, text) => b.plur.learn(text, { scope: 'global' }) },
  { name: 'learnRouted (local route)', save: (b, text) => b.plur.learnRouted(text, { scope: 'global' }) },
  {
    name: 'learnRouted (sent to a team server)',
    save: (b, text) => b.plur.learnRouted(text, { scope: REMOTE_SCOPE }),
    storedElsewhere: b => b.posted[0]?.statement ?? null,
  },
  {
    name: 'learnRouted (server down, queued)',
    save: (b, text) => { b.serverDown = true; return b.plur.learnRouted(text, { scope: REMOTE_SCOPE }) },
  },
  { name: 'learnAsync', save: (b, text) => b.plur.learnAsync(text, { scope: 'global' }) },
  {
    name: 'learnBatch',
    save: async (b, text) => {
      const r = await b.plur.learnBatch([{ statement: text, context: { scope: 'global' } }])
      if (r.failures.length > 0) throw new Error(r.failures[0].error)
    },
  },
  {
    name: 'updateEngram (changing the text)',
    prepare: b => base(b),
    save: (b, text, row: Engram) => b.plur.updateEngram({ ...row, statement: text }),
  },
  {
    name: 'updateEngramAsync (changing the text)',
    prepare: b => base(b),
    save: (b, text, row: Engram) => b.plur.updateEngramAsync({ ...row, statement: text }),
  },
  {
    name: 'saveMetaEngrams',
    prepare: b => base(b),
    save: (b, text, row: Engram) => b.plur.saveMetaEngrams([
      { ...structuredClone(row), id: 'META-gate-test-1', statement: text, content_hash: undefined } as unknown as Engram,
    ]),
  },
  {
    name: 'reportFailure (the text a model rewrote)',
    notApplicable: { 'a line break and nothing else': 'a blank model reply is not a rewrite, so nothing reaches the gate' },
    prepare: b => base(b, { type: 'procedural' }),
    save: (b, text, row: Engram) => b.plur.reportFailure(row.id, 'the worker did not come back', async () => text),
  },
  {
    name: 'ingest',
    notApplicable: { 'a line break and nothing else': 'the extractor finds no candidate in an empty line, so nothing reaches the gate' },
    save: (b, text) => b.plur.ingest(`Remember: ${text}`, { scope: 'global' }),
  },
  {
    name: 'episodeToEngram',
    // The episode is put in the timeline file by hand: `capture` refuses a credential itself.
    prepare: async b => {
      writeFileSync(join(b.dir, 'episodes.yaml'), yaml.dump([]))
      return 'EP-gate-test-1'
    },
    save: (b, text, id: string) => {
      writeFileSync(join(b.dir, 'episodes.yaml'), yaml.dump([{ id, summary: text, timestamp: '2026-01-01T00:00:00.000Z' }]))
      return b.plur.episodeToEngram(id, { scope: 'global' })
    },
  },
  {
    name: 'importer (real run)',
    save: async (b, text) => {
      const r = await runImport(b.plur, [{ statement: text, scope: 'global' }], { from: 'generic' })
      if (r.errors > 0) throw new Error(r.records[0].error)
    },
  },
  {
    name: 'consolidation (the merged statement of a plan)',
    notApplicable: { 'a line break and nothing else': 'a cluster with a blank merged statement is "not decided" and is skipped before any write' },
    prepare: async b => {
      const vectors = new Map<string, Float32Array>([[A, axis(0, DIM)], [B, near(axis(0, DIM), 5, 0.95)]])
      for (const s of [A, B]) await b.plur.learn(s, { scope: 'global' })
      setEmbeddingsEnabled(true)
      const embed = async (t: string) => [...vectors.entries()].find(([k]) => t.includes(k))?.[1] ?? axis(DIM - 1, DIM)
      _setCachedEmbedder({
        name: 'stub-gate', dim: DIM, modelId: 'stub', embed, embedBatch: async (ts: string[]) => Promise.all(ts.map(embed)),
      } as Parameters<typeof _setCachedEmbedder>[0])
      const plan = await consolidatePlan(b.plur, {
        llm: async () => 'CLUSTER_1:\nDECISION: MERGE\nSTATEMENT: Restart the queue worker after each deploy (merged)\nREASON: same rule',
      })
      expect(plan.clusters.length, 'precondition: the two near-identical rows form one cluster').toBe(1)
      return plan
    },
    save: async (b, text, plan: any) => {
      const edited = { ...plan, clusters: [{ ...plan.clusters[0], decision: 'merge', merged_statement: text }] }
      const r = await consolidateApply(b.plur, edited, { limit: 1 })
      if (r.applied.length === 0) throw new Error(`skipped: ${JSON.stringify(r.skipped)}`)
    },
  },
  {
    name: 'pin audit (a shortened pin)',
    prepare: b => base(b, { pinned: true, actor: 'owner' }),
    save: async (b, text, row: Engram) => {
      const proposal: PinAuditProposal = {
        kind: PIN_AUDIT_PROPOSAL_KIND, version: PIN_AUDIT_PROPOSAL_VERSION, created_at: '2026-01-01T00:00:00.000Z',
        items: [{ id: row.id, statement: row.statement, cost: 10, prohibition: false, classification: 'every-task', short_form: text, action: 'shorten' }],
        unanswered: [],
      } as PinAuditProposal
      const r = await b.plur.applyPinAudit(proposal, { actor: 'owner' })
      if (r.outcomes[0].status !== 'applied') throw new Error(`${r.outcomes[0].status}: ${r.outcomes[0].detail}`)
    },
  },
]

interface Outcome { stored: string | null; refusal: string | null; changes: string[]; reachedGate: boolean; threw: string | null }

async function drive(entry: EntryPoint, text: string, config = ''): Promise<Outcome> {
  setEmbeddingsEnabled(false, 'test: no model')
  const b = await open(config)
  try {
    const prepared = await entry.prepare?.(b)
    const before = rowsOnDisk(b.dir)
    b.gate.length = 0
    let threw: string | null = null
    try { await entry.save(b, text, prepared) } catch (err) { threw = (err as Error).message }
    const after = rowsOnDisk(b.dir)
    const written = [...after].filter(([id, s]) => before.get(id) !== s).map(([, s]) => s)
    const elsewhere = entry.storedElsewhere?.(b) ?? null
    expect(written.length + (elsewhere === null ? 0 : 1), `${entry.name}: one save writes at most one statement`).toBeLessThanOrEqual(1)
    // The gate call that judged the statement (a path may ask again about text already normalised).
    const call = b.gate.find(c => 'statement' in c.request)
    return {
      stored: elsewhere ?? written[0] ?? null,
      refusal: call && !call.answer.ok ? call.answer.code : null,
      changes: call && call.answer.ok ? call.answer.changes.filter(c => c.field === 'statement').map(c => c.kind) : [],
      reachedGate: call !== undefined,
      threw,
    }
  } finally {
    try { b.plur.close() } catch { /* closed */ }
    resetEmbedder()
    setEmbeddingsEnabled(true)
    rmSync(b.dir, { recursive: true, force: true })
  }
}

describe('every write entry point goes through the write gate', () => {
  afterEach(() => { resetEmbedder(); setEmbeddingsEnabled(true) })

  it('the list of entry points is not empty, and the size limit is the one the owner set', () => {
    expect(ENTRY_POINTS.length).toBeGreaterThanOrEqual(15)
    expect(MAX_STATEMENT_BYTES).toBe(4096)
    expect(bytes(INPUTS['exactly 4,096 bytes'])).toBe(4096)
    expect(bytes(INPUTS['4,097 bytes'])).toBe(4097)
    expect(bytes(INPUTS['2,000 three-byte characters (6,000 bytes)'])).toBe(6000)
    expect(INPUTS['2,000 three-byte characters (6,000 bytes)'].length).toBeLessThan(4096)
    expect(TOKEN).toMatch(/^ghp_[A-Za-z0-9]{36}$/)
  })

  for (const entry of ENTRY_POINTS) {
    describe(entry.name, () => {
      it('a clean statement reaches the store, through the gate', async () => {
        const got = await drive(entry, CLEAN)
        expect(got.threw).toBeNull()
        expect(got.reachedGate, 'the save never asked the write gate').toBe(true)
        expect(got.stored).toBe(CLEAN)
      })

      for (const name of Object.keys(INPUTS) as InputName[]) {
        const why = entry.notApplicable?.[name]
        if (why) { it.skip(`${name}: not applicable (${why})`, () => {}); continue }
        it(`${name}: the same stored bytes, refusal and changes as learn()`, async () => {
          const got = await drive(entry, INPUTS[name])
          const want = EXPECTED[name]
          expect({ stored: got.stored, refusal: got.refusal, changes: got.changes }).toEqual(want)
          if (want.refusal !== null) expect(got.stored, 'a refused statement is stored nowhere').toBeNull()
        })
      }

      it('with allow_secrets: true the credential is stored', async () => {
        const got = await drive(entry, WITH_TOKEN, 'allow_secrets: true\n')
        expect(got.refusal).toBeNull()
        expect(got.stored).toBe(WITH_TOKEN)
      })
    })
  }
})

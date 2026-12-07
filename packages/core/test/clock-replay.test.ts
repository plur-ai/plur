/**
 * Replay at a fixed clock: the same saves, ratings and forget, run in two fresh
 * stores with the clock stepped the same way, write the same bytes.
 *
 * Nothing is normalised. For these operations the engine writes no random
 * field: memory ids are the clock day plus a per-day sequence, history events
 * carry no event id, and the chain hashes are a function of the event bytes.
 * (An injection is different: its `INJ-…` id is built from the wall clock, a
 * process salt and a process counter, so it is left out of this replay.)
 */
import { describe, it, expect, afterEach } from 'vitest'
import { mkdtempSync, rmSync, readFileSync, readdirSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { Plur } from '../src/index.js'

const START = Date.parse('2021-03-30T22:00:00.000Z')
const HOUR = 3_600_000

const dirs: string[] = []
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }) })

async function run(): Promise<{ engrams: string; history: Record<string, string> }> {
  const dir = mkdtempSync(join(tmpdir(), 'plur-clock-replay-'))
  dirs.push(dir)
  let ms = START
  const step = (hours: number): void => { ms += hours * HOUR }
  const plur = new Plur({ path: dir, now: () => new Date(ms) })

  const a = await plur.learn('Deploy the billing service with plan alpha', { scope: 'global', domain: 'ops.deploy', tags: ['billing'] })
  step(1)
  const b = await plur.learn('The staging database lives on host bravo', { scope: 'global', rationale: 'moved in March' })
  step(1)
  const c = await plur.learn('Never restart the queue worker during a payout run', { scope: 'global', type: 'procedural' })
  step(5) // into the next clock day
  await plur.feedback(a.id, 'positive')
  step(1)
  await plur.feedback(b.id, 'negative')
  step(30) // into the next clock month: a second history file
  await plur.feedback(c.id, 'positive')
  step(1)
  const d = await plur.learn('Invoices are numbered per calendar year', { scope: 'global' })
  step(1)
  await plur.forget(b.id, 'no longer true')
  step(1)
  await plur.feedback(d.id, 'neutral')

  const history: Record<string, string> = {}
  for (const f of readdirSync(join(dir, 'history')).filter(n => n.endsWith('.jsonl')).sort()) {
    history[f] = readFileSync(join(dir, 'history', f), 'utf8')
  }
  return { engrams: readFileSync(join(dir, 'engrams.yaml'), 'utf8'), history }
}

describe('replay at a fixed clock', () => {
  it('two runs in two fresh stores write byte-identical engrams.yaml and history files', async () => {
    const first = await run()
    const second = await run()

    // The run is what it claims to be: clock-dated ids, both month files, every event.
    expect(first.engrams).toContain('id: ENG-2021-03-30-001')
    expect(first.engrams).toContain('id: ENG-2021-04-01-001')
    expect(Object.keys(first.history)).toEqual(['2021-03.jsonl', '2021-04.jsonl'])
    const events = Object.values(first.history).join('').trim().split('\n').map(l => JSON.parse(l) as { event: string; timestamp: string })
    expect(events.map(e => e.event)).toEqual([
      'engram_created', 'engram_created', 'engram_created', 'feedback_received', 'feedback_received',
      'feedback_received', 'engram_created', 'engram_retired', 'feedback_received',
    ])
    expect(events[0].timestamp).toBe('2021-03-30T22:00:00.000Z')
    expect(events.at(-1)!.timestamp).toBe('2021-04-01T15:00:00.000Z')
    // No real-time stamp anywhere in what was written.
    const thisYear = String(new Date().getUTCFullYear())
    expect(first.engrams).not.toContain(`${thisYear}-`)
    expect(Object.values(first.history).join('')).not.toContain(`"${thisYear}-`)

    expect(second.engrams).toBe(first.engrams)
    expect(second.history).toEqual(first.history)
  })
})

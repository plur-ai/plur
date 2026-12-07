/**
 * Every ACKNOWLEDGED save is in the store (#825): 8 processes each save 25
 * distinct memories to one store, and one of them is killed with SIGKILL at a
 * random point. Also #709's two concurrency criteria.
 * More rounds: PLUR_SOAK_ROUNDS=20 pnpm exec vitest run packages/core/test/store-kill-soak.test.ts
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { spawn } from 'child_process'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'fs'
import { createRequire } from 'module'
import { tmpdir } from 'os'
import { join } from 'path'
import { pathToFileURL } from 'url'
import yaml from 'js-yaml'
import { Plur } from '../src/index.js'

const INDEX = join(__dirname, '..', 'src', 'index.ts')
const TSX = pathToFileURL(createRequire(__filename).resolve('tsx')).href
const ROUNDS = Number(process.env.PLUR_SOAK_ROUNDS ?? 2)
const WRITERS = 8
const SAVES = 25

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'plur-kill-soak-'))
  writeFileSync(join(dir, 'config.yaml'), 'index: false\n')
})
afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

const acks = (w: number): string[] => {
  const f = join(dir, `acks-${w}`)
  return existsSync(f) ? readFileSync(f, 'utf8').split('\n').filter(Boolean) : []
}
const statements = (): string[] =>
  (yaml.load(readFileSync(join(dir, 'engrams.yaml'), 'utf8')) as { engrams: { statement: string }[] }).engrams.map(e => e.statement)

describe('no acknowledged save is lost', () => {
  it.each(Array.from({ length: ROUNDS }, (_, i) => i))('8 processes, one killed at a random point (round %i)', async () => {
    const writer = (w: number) => spawn(process.execPath, ['--import', TSX, '--input-type=module', '-e', `
      import { appendFileSync, existsSync, writeFileSync } from 'node:fs'
      import { Plur } from ${JSON.stringify(INDEX)}
      const plur = new Plur({ path: ${JSON.stringify(dir)} })
      writeFileSync(${JSON.stringify(join(dir, `ready-${w}`))}, '')
      while (!existsSync(${JSON.stringify(join(dir, 'go'))})) await new Promise(r => setTimeout(r, 5))
      for (let i = 0; i < ${SAVES}; i++) {
        const s = 'writer ${w} saves distinct fact number ' + i + ' end'
        await plur.learn(s, { scope: 'global' })
        appendFileSync(${JSON.stringify(join(dir, `acks-${w}`))}, s + '\\n')
      }
    `], { stdio: ['ignore', 'ignore', 'inherit'], env: { ...process.env, PLUR_DISABLE_EMBEDDINGS: '1', HOME: dir, USERPROFILE: dir } })
    const cs = Array.from({ length: WRITERS }, (_, w) => writer(w))
    const exits = cs.map(c => new Promise<number | null>(r => c.on('exit', r)))
    try {
      while (readdirSync(dir).filter(f => f.startsWith('ready-')).length < WRITERS) {
        if (cs.some(c => c.exitCode !== null)) throw new Error('a writer exited before the start')
        await new Promise(r => setTimeout(r, 10))
      }
      writeFileSync(join(dir, 'go'), '')
      // The point is a number of saves plus a few ms, so it lands mid-run on a slow machine too.
      const at = Math.floor(Math.random() * (SAVES - 5))
      while (acks(0).length < at) await new Promise(r => setTimeout(r, 1))
      await new Promise(r => setTimeout(r, Math.random() * 30))
      cs[0].kill('SIGKILL')
      const codes = await Promise.all(exits)
      expect(codes.slice(1)).toEqual(Array(WRITERS - 1).fill(0))
    } finally {
      for (const c of cs) c.kill('SIGKILL')
    }
    const stored = new Set(statements())
    const acked = cs.flatMap((_, w) => acks(w))
    expect(acked.length).toBeGreaterThanOrEqual((WRITERS - 1) * SAVES)
    expect(acked.filter(s => !stored.has(s))).toEqual([])
    // Only the killed writer can have left a lock file (when it was the last to hold it), and the next save clears it.
    const lock = join(dir, 'engrams.yaml.lock')
    if (existsSync(lock)) expect(readFileSync(lock, 'utf8').split(':')[1]).toBe(String(cs[0].pid))
    await new Plur({ path: dir }).learn('one more fact after the kill', { scope: 'global' })
    expect(readdirSync(dir).filter(f => f === 'engrams.yaml.lock' || f.includes('.guard-'))).toEqual([])
  }, 180_000)
})

describe('concurrent use in one process (#709)', () => {
  it('interleaved saves with different scopes on one Plur each land in their own scope', async () => {
    const plur = new Plur({ path: dir })
    await Promise.all(Array.from({ length: 20 }, (_, i) =>
      plur.learn(`interleaved fact ${i} about topic ${i * 7}`, { scope: i % 2 ? 'project:odd' : 'project:even' })))
    const rows = (yaml.load(readFileSync(join(dir, 'engrams.yaml'), 'utf8')) as { engrams: { statement: string; scope: string }[] }).engrams
    expect(rows).toHaveLength(20)
    for (const r of rows) expect(r.scope).toBe(Number(/fact (\d+)/.exec(r.statement)![1]) % 2 ? 'project:odd' : 'project:even')
  })

  it('an entry registered while another registration is being decided is kept', () => {
    const a = new Plur({ path: dir }), b = new Plur({ path: dir })
    // `b` registers after `a` has read the stores and before it writes.
    const decide = (a as any)._pinDecisionFor.bind(a)
    let done = false
    ;(a as any)._pinDecisionFor = (actor: unknown) => {
      if (!done) { done = true; b.addStore(join(dir, 'b.yaml'), 'project:b') }
      return decide(actor)
    }
    a.addStore(join(dir, 'a.yaml'), 'project:a')
    const cfg = yaml.load(readFileSync(join(dir, 'config.yaml'), 'utf8')) as { stores: { scope: string }[] }
    expect(cfg.stores.map(s => s.scope).sort()).toEqual(['project:a', 'project:b'])
  })

  it('processes constructing Plur and registering stores at once keep every entry in config.yaml', async () => {
    const codes = await Promise.all(Array.from({ length: 6 }, (_, n) => new Promise(r => spawn(process.execPath, ['--import', TSX, '--input-type=module', '-e', `
      import { Plur } from ${JSON.stringify(INDEX)}
      const a = new Plur({ path: ${JSON.stringify(dir)} }), b = new Plur({ path: ${JSON.stringify(dir)} })
      a.addStore(${JSON.stringify(join(dir, 'a'))} + ${n} + '.yaml', 'project:a${n}')
      b.addStore(${JSON.stringify(join(dir, 'b'))} + ${n} + '.yaml', 'project:b${n}')
    `], { stdio: ['ignore', 'ignore', 'inherit'], env: { ...process.env, HOME: dir, USERPROFILE: dir } }).on('exit', r))))
    expect(codes).toEqual(Array(6).fill(0))
    const cfg = yaml.load(readFileSync(join(dir, 'config.yaml'), 'utf8')) as { index: boolean; stores: { scope: string }[] }
    expect(cfg.index).toBe(false)
    expect(cfg.stores.map(s => s.scope).sort()).toEqual(['a', 'b'].flatMap(x => Array.from({ length: 6 }, (_, n) => `project:${x}${n}`)))
  }, 60_000)
})

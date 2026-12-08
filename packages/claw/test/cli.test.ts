import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Plur } from '@plur-ai/core'
import { runLearn, runRecall, runForget } from '../src/cli.js'

function newPlurDir(): string {
  return mkdtempSync(join(tmpdir(), 'plur-cli-test-'))
}

describe('claw CLI — learn/recall/forget subcommands (item 5)', () => {
  let plurPath: string

  beforeEach(() => {
    plurPath = newPlurDir()
  })

  afterEach(() => {
    rmSync(plurPath, { recursive: true, force: true })
  })

  it.skipIf(process.platform === 'win32')('runs when started through the link npm makes in .bin', () => {
    const link = join(plurPath, 'claw')
    symlinkSync(join(__dirname, '..', 'dist', 'cli.js'), link)
    expect(spawnSync(process.execPath, [link, 'help'], { encoding: 'utf8', env: { ...process.env, HOME: plurPath, PLUR_PATH: plurPath } }).stdout).toContain('Usage: npx @plur-ai/claw')
  })

  describe('learn', () => {
    it('stores an engram and outputs the id', async () => {
      const lines: string[] = []
      const code = await runLearn(['The sky is blue'], {
        plurPath,
        out: (s) => lines.push(s),
      })
      expect(code).toBe(0)
      const output = lines.join('')
      expect(output).toContain('Learned:')
      expect(output).toContain('The sky is blue')
    })

    it('outputs engram id that starts with ENG-', async () => {
      const lines: string[] = []
      await runLearn(['TypeScript is used for this project'], {
        plurPath,
        out: (s) => lines.push(s),
      })
      const output = lines.join('')
      expect(output).toMatch(/ENG-\d{4}/)
    })

    it('returns exit code 1 with usage message when no text provided', async () => {
      const errLines: string[] = []
      const code = await runLearn([], {
        plurPath,
        err: (s) => errLines.push(s),
      })
      expect(code).toBe(1)
      expect(errLines.join('')).toContain('Usage: claw learn')
    })

    it('joins multi-word args into a single statement', async () => {
      const lines: string[] = []
      const code = await runLearn(['use', 'PostgreSQL', 'on', 'port', '5432'], {
        plurPath,
        out: (s) => lines.push(s),
      })
      expect(code).toBe(0)
      expect(lines.join('')).toContain('PostgreSQL')
    })
  })

  describe('recall', () => {
    it('returns matching engrams after learning', async () => {
      // Seed a known engram
      await runLearn(['Database runs on PostgreSQL port 5432'], { plurPath, out: () => {} })

      const lines: string[] = []
      const code = await runRecall(['PostgreSQL'], {
        plurPath,
        out: (s) => lines.push(s),
      })
      expect(code).toBe(0)
      const output = lines.join('')
      expect(output).toContain('PostgreSQL')
    })

    it('says which memory waits for review and which was replaced', async () => {
      const plur = new Plur({ path: plurPath })
      await plur.learn('Greenhouse vents open at dawn', { scope: 'global', commitment: 'draft' })
      const old = await plur.learn('Greenhouse lamps go off at nine', { scope: 'global' })
      const fix = await plur.learn('Greenhouse lamps go off at ten', { scope: 'global', supersedes: [old.id] })
      let output = ''
      await runRecall(['greenhouse'], { plurPath, out: s => { output += s } })
      expect(output).toContain('Greenhouse vents open at dawn [waiting for review]\n')
      expect(output).not.toContain('Greenhouse lamps go off at nine')
      expect(output).toContain('Greenhouse lamps go off at ten\n')
    })

    it('reports no engrams when store is empty', async () => {
      const lines: string[] = []
      const code = await runRecall(['anything'], {
        plurPath,
        out: (s) => lines.push(s),
      })
      expect(code).toBe(0)
      expect(lines.join('')).toContain('No engrams found')
    })

    it('returns exit code 1 with usage message when no query provided', async () => {
      const errLines: string[] = []
      const code = await runRecall([], {
        plurPath,
        err: (s) => errLines.push(s),
      })
      expect(code).toBe(1)
      expect(errLines.join('')).toContain('Usage: claw recall')
    })

    it('outputs lines prefixed with [engram-id]', async () => {
      await runLearn(['Redis is used for caching'], { plurPath, out: () => {} })
      const lines: string[] = []
      await runRecall(['Redis'], { plurPath, out: (s) => lines.push(s) })
      const output = lines.join('')
      expect(output).toMatch(/\[ENG-/)
    })
  })

  describe('forget', () => {
    it('retires an engram by id', async () => {
      // Learn and capture the id
      let engId = ''
      await runLearn(['Temporary fact to forget'], {
        plurPath,
        out: (s) => {
          const m = s.match(/Learned: (ENG-\S+)/)
          if (m) engId = m[1]
        },
      })
      expect(engId).toBeTruthy()

      const lines: string[] = []
      const code = await runForget([engId], {
        plurPath,
        out: (s) => lines.push(s),
      })
      expect(code).toBe(0)
      expect(lines.join('')).toContain(`Forgot: ${engId}`)
    })

    it('refuses a locked memory without the owner at a terminal', async () => {
      const plur = new Plur({ path: plurPath })
      const { id } = await plur.learn('Never push to main', { scope: 'global', commitment: 'locked' })
      const errors: string[] = []
      expect(await runForget([id], { plurPath, out: () => {}, err: s => errors.push(s) })).toBe(1)
      expect(errors.join('')).toContain(`forget ${id}`)
      expect((await new Plur({ path: plurPath }).getById(id))?.status).toBe('active')
    })

    it('one forget removes a memory that was saved several times', async () => {
      const fact = 'Staging deploys go through the blue pipeline'
      let engId = ''
      for (let i = 0; i < 3; i++) {
        await runLearn([fact], { plurPath, out: (s) => { const m = s.match(/Learned: (ENG-\S+)/); if (m) engId = m[1] } })
      }
      expect(engId, 'precondition: the memory was saved').toBeTruthy()
      const before: string[] = []
      await runRecall(['blue pipeline'], { plurPath, out: (s) => before.push(s) })
      expect(before.join(''), 'precondition: the memory is found before the forget').toContain('blue pipeline')

      expect(await runForget([engId], { plurPath, out: () => {} })).toBe(0)

      const after: string[] = []
      await runRecall(['blue pipeline'], { plurPath, out: (s) => after.push(s) })
      expect(after.join(''), 'the memory is still found after one forget').not.toContain('blue pipeline')
    })

    it('returns exit code 1 with usage message when no id provided', async () => {
      const errLines: string[] = []
      const code = await runForget([], {
        plurPath,
        err: (s) => errLines.push(s),
      })
      expect(code).toBe(1)
      expect(errLines.join('')).toContain('Usage: claw forget')
    })
  })
})

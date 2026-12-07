import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { execSync } from 'child_process'
import { builtCliPath } from './helpers/built-cli.js'

const CLI = builtCliPath(join(__dirname, '..'))

describe('plur feedback', () => {
  let dir: string
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'plur-cli-test-')) })
  afterEach(() => { rmSync(dir, { recursive: true }) })

  function run(args: string): string {
    return execSync(`node ${CLI} ${args} --path ${dir} --json`, {
      encoding: 'utf-8',
      timeout: 10000,
    }).trim()
  }

  function learn(statement: string): string {
    const output = execSync(`node ${CLI} learn "${statement}" --path ${dir} --json`, {
      encoding: 'utf-8',
      timeout: 10000,
    }).trim()
    return JSON.parse(output).id as string
  }

  it('records positive feedback and returns JSON', async () => {
    const id = await learn('always use TypeScript')
    const output = JSON.parse(run(`feedback ${id} positive`))
    expect(output.id).toBe(id)
    expect(output.signal).toBe('positive')
    expect(output.status).toBe('recorded')
  })

  it('a rating names the recall or injection it is about, and inject --json lists what it gave', async () => {
    const id = await learn('always use TypeScript')
    const recalled = JSON.parse(run('recall TypeScript --fast'))
    expect(recalled.injection_id).toMatch(/^INJ-/)
    const injected = JSON.parse(run('inject "use TypeScript always" --fast'))
    expect(injected.injected_ids).toEqual([id])
    const rated = JSON.parse(run(`feedback ${id} positive --injection-id ${injected.injection_id}`))
    expect(rated).toMatchObject({ status: 'recorded', injection_id: injected.injection_id })
    expect(() => run(`feedback ${id} positive --injection-id nonsense`)).toThrow()
  }, 30_000)

  it('takes a store, and an automatic rating leaves the commitment as it is', () => {
    const id = learn('always use TypeScript')
    const commitment = () => JSON.parse(run('list')).engrams.find((e: { id: string }) => e.id === id).commitment
    const before = commitment()
    for (let i = 0; i < 3; i++) run(`feedback ${id} positive --source auto`)
    run(`feedback --batch '[{"id":"${id}","signal":"positive"}]' --source auto --store primary`)
    expect(commitment()).toBe(before)
    expect(JSON.parse(run(`feedback ${id} positive --store primary`))).toMatchObject({ status: 'recorded', scope: 'primary' })
    expect(() => run(`feedback ${id} positive --source other`)).toThrow()
    expect(() => run(`feedback ${id} positive --store primary --scope group:x`)).toThrow()
  }, 60_000)

  it('records negative feedback', async () => {
    const id = await learn('always use JavaScript')
    const output = JSON.parse(run(`feedback ${id} negative`))
    expect(output.signal).toBe('negative')
    expect(output.status).toBe('recorded')
  })

  it('records neutral feedback', async () => {
    const id = await learn('some statement')
    const output = JSON.parse(run(`feedback ${id} neutral`))
    expect(output.signal).toBe('neutral')
    expect(output.status).toBe('recorded')
  })

  it('exits 1 with invalid signal', async () => {
    const id = await learn('test engram')
    expect(() => run(`feedback ${id} excellent`)).toThrow()
  })

  it('exits 1 with missing args', () => {
    expect(() => run('feedback')).toThrow()
  })

  it('throws when engram not found', () => {
    expect(() => run('feedback ENG-9999 positive')).toThrow()
  })
})

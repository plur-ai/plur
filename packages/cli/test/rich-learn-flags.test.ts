/**
 * Zero-drift CLI `plur learn` tests:
 *  - --commitment, --locked-reason, --contraindications (JSON & semicolon),
 *    --measured-under, --verticals, --epistemic, --reconsider-when (JSON & semicolon), --strict
 *  - Completeness feedback on bare and rich writes (JSON + text output)
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { Plur } from '@plur-ai/core'
import { run as runLearn } from '../src/commands/learn.js'
import { builtCliPath } from './helpers/built-cli.js'

const CLI = builtCliPath(join(__dirname, '..'))

describe('plur learn rich v2.1 flags and completeness', () => {
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'plur-cli-rich-learn-'))
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  function runCli(args: string[]) {
    return spawnSync('node', [CLI, ...args, '--path', dir], {
      encoding: 'utf-8',
      timeout: 15_000,
    })
  }

  it('persists commitment, locked-reason, contraindications, measured-under, verticals, epistemic, and reconsider-when', async () => {
    const res = runCli([
      'learn', 'Fixed-grid martingale fails on trending SOL markets',
      '--scope', 'global',
      '--domain', 'trading.backtest',
      '--rationale', '41% max drawdown observed in Q4 backtest',
      '--claim-class', 'observed',
      '--kind', 'failure_lesson',
      '--outcome', 'failure',
      '--body', 'When: designing SOL grid bots. Do: cap drawdown. Why: trends blow out martingale.',
      '--source', 'backtest://sol-2026q4',
      '--tags', 'sol,grid,martingale',
      '--commitment', 'locked',
      '--locked-reason', 'Confirmed loss across 3 quarters',
      '--contraindications', 'Does not apply to mean-reverting stablecoin pairs;Skip in paper mode',
      '--measured-under', JSON.stringify({ dataset: 'SOL-PERP-2026Q4', source_type: 'bench' }),
      '--verticals', JSON.stringify({ trading: { pair: 'SOL-PERP', max_dd_pct: 41.2 } }),
      '--epistemic', JSON.stringify({
        status: 'falsified',
        failure_cause: 'hypothesis_false',
        contradictory_refs: ['backtest://sol-2026q4'],
      }),
      '--reconsider-when', 'Maker rebates exceed 5 bps;Annualized vol drops below 30%',
      '--strict',
      '--json',
    ])

    expect(res.status, res.stderr).toBe(0)
    const out = JSON.parse(res.stdout)
    expect(out.completeness).toEqual({
      score: 1,
      tier: 'rich',
      missing_recommended: [],
      warnings: [],
    })

    const plur = new Plur({ path: dir, autoDiscover: false })
    const stored = await plur.getById(out.id)
    expect(stored).not.toBeNull()
    expect(stored!.commitment).toBe('locked')
    expect(stored!.locked_reason).toBe('Confirmed loss across 3 quarters')
    expect(stored!.contraindications).toEqual([
      'Does not apply to mean-reverting stablecoin pairs',
      'Skip in paper mode',
    ])
    expect(stored!.measured_under).toEqual({ dataset: 'SOL-PERP-2026Q4', source_type: 'bench' })
    expect(stored!.verticals).toEqual({ trading: { pair: 'SOL-PERP', max_dd_pct: 41.2 } })
    expect(stored!.epistemic).toEqual({
      status: 'falsified',
      failure_cause: 'hypothesis_false',
      contradictory_refs: ['backtest://sol-2026q4'],
    })
    expect(stored!.reconsider_when).toEqual([
      'Maker rebates exceed 5 bps',
      'Annualized vol drops below 30%',
    ])
  })

  it('accepts JSON array syntax for --contraindications and --reconsider-when', async () => {
    const res = runCli([
      'learn', 'Prefer streaming parsers for large JSONL dumps',
      '--scope', 'global',
      '--contraindications', JSON.stringify(['Small files under 1 MB', 'Browser-only builds']),
      '--reconsider-when', JSON.stringify(['When heap limit exceeds 16 GB']),
      '--json',
    ])
    expect(res.status, res.stderr).toBe(0)
    const out = JSON.parse(res.stdout)
    const plur = new Plur({ path: dir, autoDiscover: false })
    const stored = await plur.getById(out.id)
    expect(stored?.contraindications).toEqual(['Small files under 1 MB', 'Browser-only builds'])
    expect(stored?.reconsider_when).toEqual(['When heap limit exceeds 16 GB'])
  })

  it('surfaces completeness feedback on bare writes in both JSON and text modes without failing', async () => {
    const jsonRes = runCli(['learn', 'Bare json rule', '--scope', 'global', '--json'])
    expect(jsonRes.status, jsonRes.stderr).toBe(0)
    const jsonOut = JSON.parse(jsonRes.stdout)
    expect(jsonOut.completeness.tier).toBe('bare')
    expect(jsonOut.completeness.score).toBe(0)
    expect(jsonOut.completeness.missing_recommended).toContain('rationale')
    expect(jsonOut.completeness.warnings.length).toBeGreaterThan(0)

    const chunks: string[] = []
    const writeSpy = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'))
      return true
    }) as typeof process.stdout.write)
    try {
      await runLearn(['Bare text rule', '--scope', 'global'], { path: dir, json: false })
    } finally {
      writeSpy.mockRestore()
    }
    const textOut = chunks.join('')
    expect(textOut).toContain('Completeness:')
    expect(textOut).toContain('bare')
  })

  it('rejects bare writes when --strict is passed and writes nothing', async () => {
    const res = runCli(['learn', 'Incomplete strict rule', '--scope', 'global', '--strict'])
    expect(res.status).toBe(1)
    expect(res.stderr + res.stdout).toContain('Strict learn rejected')
    expect(res.stderr + res.stdout).toContain('rationale')
    expect(res.stderr + res.stdout).toContain('claim_class')
    expect(res.stderr + res.stdout).toContain('kind')
    expect(res.stderr + res.stdout).toContain('domain')

    const plur = new Plur({ path: dir, autoDiscover: false })
    expect(await plur.list()).toHaveLength(0)
  })

  it('rejects invalid --commitment and malformed --verticals JSON cleanly', () => {
    const badCommit = runCli(['learn', 'Bad commit', '--commitment', 'forever'])
    expect(badCommit.status).toBe(1)
    expect(badCommit.stderr + badCommit.stdout).toContain('Unknown --commitment')

    const badVert = runCli(['learn', 'Bad verticals', '--verticals', '{not-json'])
    expect(badVert.status).toBe(1)
    expect(badVert.stderr + badVert.stdout).toContain('--verticals expects valid JSON')
  })
})

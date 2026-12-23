/**
 * MCP surface for Open Engram Standard v2.1:
 *  - `plur_learn` accepts custom `structured_data` keys, `verticals`, `epistemic`, and `reconsider_when`
 *  - `plur_recall` returns `verticals`, `epistemic`, `reconsider_when`, and explicit epistemic markers
 *  - Falsified claims remain active and recallable
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Plur } from '@plur-ai/core'
import { getToolDefinitions } from '../src/tools.js'

describe('MCP Open Engram Standard v2.1 surface', () => {
  let dir: string
  let plur: Plur
  let tools: ReturnType<typeof getToolDefinitions>

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'plur-mcp-spec-v21-'))
    plur = new Plur({ path: dir, autoDiscover: false })
    tools = getToolDefinitions('full')
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  const callTool = async (name: string, args: Record<string, unknown>) => {
    const tool = tools.find(t => t.name === name)!
    return tool.handler(args, plur) as Promise<any>
  }

  it('persists and recalls verticals, epistemic, reconsider_when, and custom structured_data', async () => {
    const learned = await callTool('plur_learn', {
      statement: 'High-frequency grid rebalancing beats buy-and-hold on SOL',
      scope: 'global',
      domain: 'trading.backtest',
      tags: ['grid', 'rebalancing', 'sol'],
      structured_data: {
        kind: 'failure_lesson',
        outcome: 'failure',
        run_id: 'bt-9001',
      },
      verticals: {
        trading: { pair: 'SOL-USDC', fee_bps: 10 },
      },
      epistemic: {
        status: 'falsified',
        failure_cause: 'hypothesis_false',
        contradictory_refs: ['backtest://bt-9001'],
      },
      reconsider_when: ['when maker fees drop to 0 bps'],
    })

    expect(learned.id).toBeTruthy()
    const stored = await plur.getById(learned.id)
    expect(stored?.verticals).toEqual({ trading: { pair: 'SOL-USDC', fee_bps: 10 } })
    expect((stored?.structured_data as Record<string, unknown>)?.run_id).toBe('bt-9001')

    const recalled = await callTool('plur_recall', {
      query: 'grid rebalancing SOL',
      mode: 'keyword',
    })
    const hit = recalled.results.find((r: any) => r.id === learned.id)
    expect(hit).toBeDefined()
    expect(hit.statement).toContain('[FALSIFIED: hypothesis_false]')
    expect(hit.verticals).toEqual({ trading: { pair: 'SOL-USDC', fee_bps: 10 } })
    expect(hit.epistemic).toEqual({
      status: 'falsified',
      failure_cause: 'hypothesis_false',
      contradictory_refs: ['backtest://bt-9001'],
    })
    expect(hit.reconsider_when).toEqual(['when maker fees drop to 0 bps'])
  })

  it('exposes additionalProperties: true on plur_learn structured_data and documents v2.1 fields', () => {
    const learn = tools.find(t => t.name === 'plur_learn')!
    const props = learn.inputSchema.properties as Record<string, any>
    expect(props.structured_data.additionalProperties).toBe(true)
    expect(props.verticals).toBeDefined()
    expect(props.epistemic).toBeDefined()
    expect(props.reconsider_when).toBeDefined()
  })
})

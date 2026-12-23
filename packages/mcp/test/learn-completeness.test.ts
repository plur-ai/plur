/**
 * MCP `plur_learn` & `plur_learn_batch` parity for `contraindications`, `strict`,
 * and non-silent `completeness` feedback, plus `plur_recall` surfacing `contraindications`.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Plur, StrictLearnError } from '@plur-ai/core'
import { getToolDefinitions } from '../src/tools.js'

describe('MCP plur_learn completeness, strict, and contraindications parity', () => {
  let dir: string
  let plur: Plur
  let tools: ReturnType<typeof getToolDefinitions>

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'plur-mcp-completeness-'))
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

  it('exposes contraindications and strict on both plur_learn and plur_learn_batch schemas', () => {
    const learn = tools.find(t => t.name === 'plur_learn')!
    const props = learn.inputSchema.properties as Record<string, any>
    expect(props.contraindications).toBeDefined()
    expect(props.strict).toBeDefined()
    expect(props.verticals).toBeDefined()
    expect(props.epistemic).toBeDefined()
    expect(props.reconsider_when).toBeDefined()

    const batch = tools.find(t => t.name === 'plur_learn_batch')!
    const itemProps = (batch.inputSchema.properties as any).engrams.items.properties
    expect(itemProps.contraindications).toBeDefined()
    expect(itemProps.strict).toBeDefined()
    expect(itemProps.claim_class).toBeDefined()
    expect(itemProps.structured_data).toBeDefined()
  })

  it('returns bare completeness feedback on minimal plur_learn without breaking the write', async () => {
    const res = await callTool('plur_learn', {
      statement: 'Minimal MCP learn stays backward-compatible',
      scope: 'global',
    })
    expect(res.id).toMatch(/^ENG-/)
    expect(res.completeness).toBeDefined()
    expect(res.completeness.tier).toBe('bare')
    expect(res.completeness.score).toBe(0)
    expect(res.completeness.missing_recommended).toEqual(
      expect.arrayContaining(['kind', 'body', 'rationale', 'claim_class', 'domain']),
    )
    expect(res.completeness.warnings.length).toBeGreaterThan(0)
  })

  it('persists contraindications and surfaces them in plur_recall alongside rich completeness', async () => {
    const res = await callTool('plur_learn', {
      statement: 'Use connection pooling for Postgres workers',
      scope: 'global',
      domain: 'infra.postgres',
      rationale: 'Opening per-request sockets exhausts max_connections under burst load.',
      claim_class: 'observed',
      source: 'incident-2026-12-18',
      tags: ['postgres', 'pooling'],
      contraindications: ['Skip for one-shot migration scripts'],
      structured_data: {
        kind: 'rule',
        body: 'When: adding Postgres workers. Do: route via PgBouncer. Why: prevents connection storms.',
      },
      strict: true,
    })

    expect(res.completeness).toEqual({
      score: 1,
      tier: 'rich',
      missing_recommended: [],
      warnings: [],
    })

    const stored = await plur.getById(res.id)
    expect(stored?.contraindications).toEqual(['Skip for one-shot migration scripts'])

    const recalled = await callTool('plur_recall', {
      query: 'connection pooling Postgres workers',
      mode: 'keyword',
    })
    const hit = recalled.results.find((r: any) => r.id === res.id)
    expect(hit).toBeDefined()
    expect(hit.contraindications).toEqual(['Skip for one-shot migration scripts'])
  })

  it('rejects strict: true writes missing core richness without falling back to local learn', async () => {
    await expect(callTool('plur_learn', {
      statement: 'Incomplete strict MCP write',
      scope: 'global',
      strict: true,
    })).rejects.toThrow(StrictLearnError)
    expect(await plur.list()).toHaveLength(0)
  })

  it('surfaces completeness on plur_learn_batch items and isolates strict failures', async () => {
    const batch = await callTool('plur_learn_batch', {
      engrams: [
        { statement: 'Bare batch item', scope: 'global' },
        { statement: 'Strict failing batch item', scope: 'global', strict: true },
        {
          statement: 'Rich batch item',
          scope: 'global',
          domain: 'eng.batch',
          rationale: 'Documented in runbook.',
          claim_class: 'documented',
          source: 'runbook.md',
          tags: ['batch'],
          contraindications: ['Not for single-shot scripts'],
          structured_data: { kind: 'rule', body: 'When: batching writes. Do: validate per item.' },
          strict: true,
        },
      ],
    })

    expect(batch.failures).toHaveLength(1)
    expect(batch.failures[0].index).toBe(1)
    expect(batch.failures[0].error).toContain('Strict learn rejected')
    expect(batch.results).toHaveLength(2)

    const bare = batch.results.find((r: any) => r.input_index === 0)
    const rich = batch.results.find((r: any) => r.input_index === 2)
    expect(bare.completeness.tier).toBe('bare')
    expect(rich.completeness.tier).toBe('rich')
    expect(rich.completeness.score).toBe(1)
  })
})

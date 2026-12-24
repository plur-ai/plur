import { describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Plur } from '../src/index.js'
import { buildProjectedEngram, projectPackEngramsIntoRows } from '../src/packs/projection.js'
import { EngramSchema, type Engram } from '../src/schemas/engram.js'
import { lacksContent, unsentContent } from '../src/unsent-content.js'

const makeEngram = (extra: Record<string, unknown> = {}): Engram =>
  EngramSchema.parse({
    id: 'ENG-2026-12-23-001',
    status: 'active',
    type: 'behavioral',
    scope: 'project:alpha',
    statement: 'Always verify migrations before release',
    ...extra,
  }) as Engram

describe('0.26 pre-release audit fixes', () => {
  it('inferred captures with extra rationale do not credit recurrence or promote a global memory', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'plur-audit-f3-'))
    try {
      const plur = new Plur({ path: dir, autoDiscover: false })
      const base = await plur.learn('Use deterministic clocks in tests', {
        scope: 'global',
        commitment: 'leaning',
      })
      expect(base.commitment).toBe('leaning')
      const beforeCount = base.recurrence_count ?? 1

      for (const scope of ['project:a', 'project:b', 'project:c']) {
        await plur.learn('Use deterministic clocks in tests', {
          scope,
          claim_class: 'inferred',
          rationale: `Observed automatically in ${scope}`,
        })
      }

      const after = await plur.getById(base.id)
      expect(after?.commitment).toBe('leaning')
      expect(after?.recurrence_count ?? 1).toBe(beforeCount)
      plur.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('pack projection drops publisher-removed structured_data keys while keeping host metadata', () => {
    const v1 = makeEngram({
      id: 'ENG-2026-12-23-101',
      scope: 'project:pack',
      structured_data: { body: 'OBSOLETE STEPS', outcome: 'success', custom_note: 'old' },
    })
    const first = projectPackEngramsIntoRows([], 'Demo Pack', [v1], {
      packDir: 'demo-pack',
      nowIso: '2026-12-23T00:00:00.000Z',
    })
    // Simulate host-added _rescoped metadata + extension slot on the projected row
    const withHostState: Engram = {
      ...first.rows[0],
      structured_data: {
        ...(first.rows[0].structured_data ?? {}),
        _rescoped: true,
        'plur-meta': { confidence: 0.9 },
      },
    }

    const v2 = makeEngram({
      id: 'ENG-2026-12-23-101',
      scope: 'project:pack',
      // publisher withdrew body, outcome, and custom_note
    })
    const second = projectPackEngramsIntoRows([withHostState], 'Demo Pack', [v2], {
      packDir: 'demo-pack',
      nowIso: '2026-12-23T01:00:00.000Z',
      extraReservedKeys: new Set(['plur-meta']),
    })

    expect(second.diff.modified).toHaveLength(1)
    expect(second.diff.unchanged).toHaveLength(0)
    const sd = second.rows[0].structured_data as Record<string, unknown> | undefined
    expect(sd?.body).toBeUndefined()
    expect(sd?.outcome).toBeUndefined()
    expect(sd?.custom_note).toBeUndefined()
    expect(sd?._rescoped).toBe(true)
    expect(sd?._pack_dir).toBe('demo-pack')
    expect(sd?.['plur-meta']).toEqual({ confidence: 0.9 })

    // Direct buildProjectedEngram check when v2 replaces custom keys cleanly
    const v3 = makeEngram({
      id: 'ENG-2026-12-23-101',
      scope: 'project:pack',
      structured_data: { fresh_key: 'v3' },
    })
    const built = buildProjectedEngram(v3, 'Demo Pack', 'project:pack', first.rows[0], { packDir: 'demo-pack' })
    expect((built.row.structured_data as Record<string, unknown>)?.body).toBeUndefined()
    expect((built.row.structured_data as Record<string, unknown>)?.fresh_key).toBe('v3')
  })

  it('unsentContent and lacksContent report colliding and numeric/boolean custom structured_data keys', () => {
    const rich = makeEngram({
      structured_data: {
        statement: 'Replacement allowed for 24 months',
        score: 42,
        approved: false,
      },
    })
    expect(unsentContent(rich)).toEqual([
      'structured_data.statement',
      'structured_data.score',
      'structured_data.approved',
    ])

    const plain = makeEngram()
    expect(lacksContent(plain, rich)).toEqual([
      'structured_data.statement',
      'structured_data.score',
      'structured_data.approved',
    ])
    expect(lacksContent(rich, rich)).toEqual([])
  })
})

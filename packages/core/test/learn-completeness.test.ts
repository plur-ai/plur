/**
 * Non-silent optionality (`assessLearnCompleteness` + `strict: true` / `StrictLearnError`)
 * and `contraindications` learn-pipeline persistence & validation.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  Plur,
  StrictLearnError,
  assessLearnCompleteness,
  assertStrictLearnContext,
  validateContraindications,
  RECOMMENDED_RICHNESS_FIELDS,
  STRICT_REQUIRED_FIELDS,
  type Engram,
} from '../src/index.js'

describe('assessLearnCompleteness', () => {
  const base = (): Engram => ({
    id: 'ENG-2026-12-23-001',
    version: 2,
    status: 'active',
    consolidated: false,
    type: 'behavioral',
    scope: 'global',
    statement: 'Keep tests deterministic.',
    tags: [],
    activation: { retrieval_strength: 0.7, storage_strength: 1, frequency: 0, last_accessed: '2026-12-23' },
    feedback_signals: { positive: 0, negative: 0, neutral: 0 },
    associations: [],
    knowledge_anchors: [],
    derivation_count: 1,
    pack: null,
    abstract: null,
    derived_from: null,
    polarity: null,
    write_count: 1,
    injection_count: 0,
    sources: [],
    recurrence_count: 0,
    engram_version: 1,
    episode_ids: [],
  })

  it('scores a bare engram as 0 / bare with all recommended fields missing and actionable warnings', () => {
    const c = assessLearnCompleteness(base())
    expect(c.score).toBe(0)
    expect(c.tier).toBe('bare')
    expect(c.missing_recommended).toEqual([...RECOMMENDED_RICHNESS_FIELDS])
    expect(c.warnings.length).toBeGreaterThanOrEqual(2)
    expect(c.warnings[0]).toContain('bare')
    for (const f of STRICT_REQUIRED_FIELDS) expect(c.warnings[0]).toContain(f)
  })

  it('scores a partial engram (4/8 fields) as 0.5 / partial', () => {
    const c = assessLearnCompleteness({
      ...base(),
      rationale: 'Flaky tests hide regressions.',
      claim_class: 'asserted',
      domain: 'engineering.testing',
      structured_data: { kind: 'rule' },
    })
    expect(c.score).toBe(0.5)
    expect(c.tier).toBe('partial')
    expect(c.missing_recommended).toEqual(['body', 'source', 'tags', 'contraindications'])
    expect(c.warnings).toHaveLength(1)
    expect(c.warnings[0]).toContain('body, source, tags, contraindications')
  })

  it('scores a fully populated engram as 1 / rich with zero warnings', () => {
    const c = assessLearnCompleteness({
      ...base(),
      rationale: 'Flaky tests hide regressions.',
      claim_class: 'asserted',
      source: 'postmortem-2026-12',
      domain: 'engineering.testing',
      tags: ['testing', 'ci'],
      contraindications: ['Not applicable to fuzz benchmarks'],
      structured_data: { kind: 'rule', body: 'When: adding unit tests. Do: pin clocks.' },
    })
    expect(c.score).toBe(1)
    expect(c.tier).toBe('rich')
    expect(c.missing_recommended).toEqual([])
    expect(c.warnings).toEqual([])
  })
})

describe('strict learn & contraindications pipeline', () => {
  let dir: string
  let plur: Plur

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'plur-strict-learn-'))
    plur = new Plur({ path: dir, autoDiscover: false })
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('keeps bare learn() backward-compatible by default when strict is omitted', async () => {
    const saved = await plur.learn('Bare write remains non-breaking', { scope: 'global' })
    expect(saved.id).toMatch(/^ENG-/)
    expect(assessLearnCompleteness(saved).tier).toBe('bare')
  })

  it('rejects bare writes with StrictLearnError naming all missing fields when strict: true', async () => {
    let caught: unknown
    try {
      await plur.learn('Strict bare write', { scope: 'global', strict: true })
    } catch (err) {
      caught = err
    }
    expect(caught).toBeInstanceOf(StrictLearnError)
    const err = caught as StrictLearnError
    expect(err.code).toBe('strict_learn_incomplete')
    expect(err.missing).toEqual(['rationale', 'claim_class', 'kind', 'domain'])
    expect(err.message).toContain('rationale')
    expect(err.message).toContain('claim_class')
    expect(err.message).toContain('kind')
    expect(err.message).toContain('domain')
    expect(await plur.list()).toHaveLength(0)
  })

  it('accepts strict: true writes when rationale, claim_class, kind, and domain are present', async () => {
    const saved = await plur.learn('Use explicit file paths on git commit', {
      scope: 'global',
      rationale: 'Prevents accidentally sweeping unrelated staged changes.',
      claim_class: 'asserted',
      domain: 'engineering.git',
      structured_data: { kind: 'rule' },
      strict: true,
    })
    expect(saved.id).toMatch(/^ENG-/)
    expect(assessLearnCompleteness(saved).tier).toBe('partial')
  })

  it('assertStrictLearnContext reports only the subset of missing fields', () => {
    expect(() => assertStrictLearnContext({
      rationale: 'Reason',
      domain: 'eng.ci',
      strict: true,
    })).toThrow(StrictLearnError)
    try {
      assertStrictLearnContext({ rationale: 'Reason', domain: 'eng.ci', strict: true })
    } catch (err) {
      expect((err as StrictLearnError).missing).toEqual(['claim_class', 'kind'])
    }
  })

  it('validates and persists contraindications across reloads and treats new contraindications as new content', async () => {
    expect(validateContraindications(['Skip in dry runs', '  '])).toEqual(['Skip in dry runs'])
    expect(() => validateContraindications('not-an-array')).toThrow(/contraindications/)
    expect(() => validateContraindications([42])).toThrow(/contraindications/)

    const first = await plur.learn('Enable WAL mode on SQLite databases', {
      scope: 'global',
      contraindications: ['Do not enable on NFS mounts'],
    })
    expect(first.contraindications).toEqual(['Do not enable on NFS mounts'])

    const reloaded = new Plur({ path: dir, autoDiscover: false })
    const fetched = await reloaded.getById(first.id)
    expect(fetched?.contraindications).toEqual(['Do not enable on NFS mounts'])

    // Re-learning with different contraindications must not silently swallow the new caveat
    const second = await plur.learn('Enable WAL mode on SQLite databases', {
      scope: 'global',
      contraindications: ['Do not enable on NFS mounts', 'Avoid on read-only media'],
    })
    expect(second.id).not.toBe(first.id)
    expect(second.contraindications).toEqual(['Do not enable on NFS mounts', 'Avoid on read-only media'])
  })

  it('attaches completeness on learnAsync and isolates strict failures in learnBatch', async () => {
    const single = await plur.learnAsync('Single async bare rule', { scope: 'global' })
    expect(single.completeness?.tier).toBe('bare')

    const batch = await plur.learnBatch([
      { statement: 'Strict failing item', context: { scope: 'global', strict: true } },
      {
        statement: 'Strict passing item',
        context: {
          scope: 'global',
          rationale: 'Required for determinism.',
          claim_class: 'observed',
          domain: 'eng.testing',
          structured_data: { kind: 'rule' },
          strict: true,
        },
      },
    ])
    expect(batch.failures).toHaveLength(1)
    expect(batch.failures[0].index).toBe(0)
    expect(batch.failures[0].error).toContain('Strict learn rejected')
    expect(batch.results).toHaveLength(1)
    expect(batch.results[0].input_index).toBe(1)
    expect(batch.results[0].completeness?.tier).toBe('partial')
  })
})

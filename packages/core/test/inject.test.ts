import { describe, it, expect, vi } from 'vitest'
import { scoreEngram, selectAndSpread, estimateTokens, fillTokenBudget, formatWithLayer, assignLayer, formatLayer1, formatLayer2, formatLayer3 } from '../src/inject.js'
import { EngramSchema } from '../src/schemas/engram.js'
import { daysSince } from '../src/decay.js'

describe('injection engine', () => {
  const makeEngram = (overrides: Partial<any> = {}) => EngramSchema.parse({
    id: 'ENG-2026-0319-001',
    statement: 'API uses snake_case',
    type: 'behavioral',
    scope: 'global',
    status: 'active',
    ...overrides,
  })

  it('scores engrams by keyword relevance', () => {
    const engram = makeEngram({ statement: 'Always deploy using blue-green strategy' })
    const promptLower = 'deploy the app'
    const promptWords = new Set(promptLower.split(/\W+/).filter(w => w.length > 2))
    const score = scoreEngram(engram, promptLower, promptWords, [], undefined, false)
    expect(score).toBeGreaterThan(0)
  })

  it('filters by scope', () => {
    const engram = makeEngram({ scope: 'project:other' })
    const promptLower = 'fix myapp'
    const promptWords = new Set(promptLower.split(/\W+/).filter(w => w.length > 2))
    const score = scoreEngram(engram, promptLower, promptWords, [], 'project:myapp', false)
    expect(score).toBe(0)
  })

  it('global engrams pass any scope filter', () => {
    const engram = makeEngram({ scope: 'global', statement: 'always test before deploy' })
    const promptLower = 'deploy test'
    const promptWords = new Set(promptLower.split(/\W+/).filter(w => w.length > 2))
    const score = scoreEngram(engram, promptLower, promptWords, [], 'project:myapp', false)
    expect(score).toBeGreaterThan(0)
  })

  it('selectAndSpread produces directives within budget', () => {
    const engrams = Array.from({ length: 20 }, (_, i) => makeEngram({
      id: `ENG-2026-0319-${String(i + 1).padStart(3, '0')}`,
      statement: `Rule ${i}: always deploy carefully`,
    }))
    const result = selectAndSpread(
      { prompt: 'deploy the app', maxTokens: 500 },
      engrams, []
    )
    expect(result.tokens_used.directives).toBeLessThanOrEqual(500)
    expect(result.directives.length).toBeGreaterThan(0)
    expect(result.constraints).toBeDefined()
  })

  it('reserves a budget floor for constraints under heavy directive competition', () => {
    // The 2026-09-07 regression. Selection used to be one pool split by
    // polarity afterwards, so constraints competed with every other engram on
    // task similarity. Long, keyword-dense directives crowded them out and a
    // "never name a customer" rule landed 45,000 chars into the payload.
    // Here 60 fat, perfectly on-topic directives swamp 3 short constraints.
    const noise = Array.from({ length: 60 }, (_, i) => makeEngram({
      id: `ENG-2026-0319-${String(i + 10).padStart(3, '0')}`,
      statement: `Deploy runbook ${i}: always deploy carefully. ${'deploy '.repeat(60)}`,
    }))
    const rules = [
      makeEngram({ id: 'ENG-2026-0319-001', statement: 'Never deploy on a Friday' }),
      makeEngram({ id: 'ENG-2026-0319-002', statement: 'Do not deploy without a rollback' }),
      makeEngram({ id: 'ENG-2026-0319-003', statement: 'Never deploy unreviewed code' }),
    ]
    const result = selectAndSpread(
      { prompt: 'deploy the app', maxTokens: 2000 },
      [...noise, ...rules], []
    )
    // Every constraint survives: they are filled first, from a reserved floor.
    expect(result.constraints.length).toBe(3)
    // And they lead the payload, so a head-first truncation keeps them.
    const ids = [...result.constraints, ...result.directives].map(e => e.id)
    expect(ids.slice(0, 3).sort()).toEqual([
      'ENG-2026-0319-001', 'ENG-2026-0319-002', 'ENG-2026-0319-003',
    ])
    // The floor is a floor, not a cap — directives still get the rest.
    expect(result.directives.length).toBeGreaterThan(0)
    expect(result.tokens_used.directives).toBeLessThanOrEqual(2000)
  })

  it('gives unused constraint floor back to directives', () => {
    // The reservation must cost nothing when there are few constraints.
    const many = Array.from({ length: 40 }, (_, i) => makeEngram({
      id: `ENG-2026-0319-${String(i + 10).padStart(3, '0')}`,
      statement: `Rule ${i}: always deploy carefully`,
    }))
    const withFloor = selectAndSpread({ prompt: 'deploy the app', maxTokens: 2000 }, many, [])
    // No constraints at all → the 40% floor must not be stranded: every
    // directive the per-domain cap allows still gets selected.
    //
    // This asserted tokens_used > 60% of budget until #1145 made engrams
    // ~4x cheaper by estimating the rendered form instead of the serialised
    // record. Everything now fits well inside the budget, so an absolute
    // token floor tested the old inflated cost rather than the reservation.
    expect(withFloor.constraints.length).toBe(0)
    expect(withFloor.directives.length).toBe(10)   // MAX_PER_DOMAIN, not the budget
    expect(withFloor.tokens_used.directives).toBeLessThanOrEqual(2000)
  })

  it('splits dont-pattern engrams into constraints', () => {
    const engrams = [
      makeEngram({ id: 'ENG-2026-0319-001', statement: 'Always deploy using blue-green strategy' }),
      makeEngram({ id: 'ENG-2026-0319-002', statement: 'Never deploy directly to production' }),
      makeEngram({ id: 'ENG-2026-0319-003', statement: 'Avoid deploy on Fridays at all costs' }),
    ]
    const result = selectAndSpread(
      { prompt: 'deploy the app', maxTokens: 5000 },
      engrams, []
    )
    // dont-patterns go to constraints, rest to directives
    expect(result.constraints.length).toBe(2)
    expect(result.directives.length).toBe(1)
    expect(result.constraints.every(c => c.confidence_score >= 0)).toBe(true)
    expect(result.directives.every(d => d.confidence_score >= 0)).toBe(true)
  })

  it('adds confidence_score to all wire engrams', () => {
    const engrams = [
      makeEngram({
        id: 'ENG-2026-0319-001',
        statement: 'Always deploy using blue-green strategy',
        feedback_signals: { positive: 5, negative: 0, neutral: 1 },
      }),
    ]
    const result = selectAndSpread(
      { prompt: 'deploy the app', maxTokens: 5000 },
      engrams, []
    )
    const all = [...result.directives, ...result.constraints, ...result.consider]
    expect(all.length).toBeGreaterThan(0)
    for (const wire of all) {
      expect(typeof wire.confidence_score).toBe('number')
      expect(wire.confidence_score).toBeGreaterThanOrEqual(0)
      expect(wire.confidence_score).toBeLessThanOrEqual(1)
    }
    // Engram with positive feedback should have confidence > 0.5
    expect(result.directives[0].confidence_score).toBeGreaterThan(0.5)
  })

  it('selectAndSpread excludes expired engrams', () => {
    const expired = makeEngram({
      id: 'ENG-2026-0330-001',
      statement: 'Deploy to staging server first',
      temporal: { learned_at: '2026-01-01', valid_until: '2026-01-31' },
    })
    const valid = makeEngram({
      id: 'ENG-2026-0330-002',
      statement: 'Deploy using blue-green strategy',
    })
    const result = selectAndSpread(
      { prompt: 'deploy the app', maxTokens: 5000 },
      [expired, valid], []
    )
    const allIds = [
      ...result.directives.map(d => d.id),
      ...result.constraints.map(c => c.id),
      ...result.consider.map(c => c.id),
    ]
    expect(allIds).not.toContain('ENG-2026-0330-001')
  })

  // #347 — soft-expiry mode: recently-expired engrams inject with a loud
  // marker for a grace window instead of being hard-skipped. Hard remains
  // the default.
  describe('soft-expiry mode (#347)', () => {
    const isoDaysAgo = (days: number) => new Date(Date.now() - days * 86400000).toISOString().slice(0, 10)

    const recentlyExpired = () => makeEngram({
      id: 'ENG-2026-0347-001',
      statement: 'Deploy to staging server first',
      temporal: { learned_at: '2026-01-01', valid_until: isoDaysAgo(5) },
    })

    it('hard mode (default) skips recently-expired engrams', () => {
      const result = selectAndSpread(
        { prompt: 'deploy the app', maxTokens: 5000 },
        [recentlyExpired()], [],
      )
      const allIds = [...result.directives, ...result.constraints, ...result.consider].map(e => e.id)
      expect(allIds).not.toContain('ENG-2026-0347-001')
    })

    it('soft mode injects a recently-expired engram (within grace window)', () => {
      const result = selectAndSpread(
        { prompt: 'deploy the app', maxTokens: 5000 },
        [recentlyExpired()], [],
        { expiry: { mode: 'soft', grace_days: 30 } },
      )
      const allIds = [...result.directives, ...result.constraints, ...result.consider].map(e => e.id)
      expect(allIds).toContain('ENG-2026-0347-001')
    })

    it('soft mode still skips engrams expired beyond the grace window', () => {
      const longExpired = makeEngram({
        id: 'ENG-2026-0347-002',
        statement: 'Deploy to staging server first',
        temporal: { learned_at: '2026-01-01', valid_until: isoDaysAgo(60) },
      })
      const result = selectAndSpread(
        { prompt: 'deploy the app', maxTokens: 5000 },
        [longExpired], [],
        { expiry: { mode: 'soft', grace_days: 30 } },
      )
      const allIds = [...result.directives, ...result.constraints, ...result.consider].map(e => e.id)
      expect(allIds).not.toContain('ENG-2026-0347-002')
    })

    it('soft mode still skips not-yet-valid engrams (valid_from in the future)', () => {
      const notYet = makeEngram({
        id: 'ENG-2026-0347-003',
        statement: 'Deploy to staging server first',
        temporal: { learned_at: '2026-01-01', valid_from: '2099-01-01' },
      })
      const result = selectAndSpread(
        { prompt: 'deploy the app', maxTokens: 5000 },
        [notYet], [],
        { expiry: { mode: 'soft', grace_days: 30 } },
      )
      const allIds = [...result.directives, ...result.constraints, ...result.consider].map(e => e.id)
      expect(allIds).not.toContain('ENG-2026-0347-003')
    })

    it('formats an expired engram with the ⚠ EXPIRED marker at every layer', () => {
      const until = isoDaysAgo(5)
      const result = selectAndSpread(
        { prompt: 'deploy the app', maxTokens: 5000 },
        [recentlyExpired()], [],
        { expiry: { mode: 'soft', grace_days: 30 } },
      )
      const wire = [...result.directives, ...result.constraints, ...result.consider]
        .find(e => e.id === 'ENG-2026-0347-001')!
      for (const layer of [1, 2, 3] as const) {
        const text = formatWithLayer([wire], layer)
        expect(text).toContain(`⚠ EXPIRED ${until} — verify before use`)
      }
    })

    it('does not mark non-expired engrams', () => {
      const valid = makeEngram({
        id: 'ENG-2026-0347-004',
        statement: 'Deploy using blue-green strategy',
        temporal: { learned_at: '2026-01-01', valid_until: '2099-12-31' },
      })
      const result = selectAndSpread(
        { prompt: 'deploy the app', maxTokens: 5000 },
        [valid], [],
        { expiry: { mode: 'soft', grace_days: 30 } },
      )
      const wire = [...result.directives, ...result.constraints, ...result.consider]
        .find(e => e.id === 'ENG-2026-0347-004')!
      expect(formatWithLayer([wire], 3)).not.toContain('EXPIRED')
    })
  })

  describe('contraindications reach the agent (#1140)', () => {
    const qualified = () => makeEngram({
      id: 'ENG-2026-1140-001',
      statement: 'Retry order creation after a timeout',
      contraindications: ['Do not replay after the idempotency retention window expires'],
    })

    const wireFor = (e: any) => {
      const r = selectAndSpread({ prompt: 'retry order creation timeout', maxTokens: 5000 }, [e], [])
      return [...r.directives, ...r.constraints, ...r.consider].find(x => x.id === e.id)!
    }

    // A rule delivered without its condition is not a shorter rule, it is a
    // different and wronger one. The field existed, was populated, and no
    // formatter read it — so a qualified record arrived as unconditional.
    for (const layer of [2, 3] as const) {
      it(`layer ${layer} carries the condition, not just the instruction`, () => {
        const text = formatWithLayer([wireFor(qualified())], layer)
        expect(text).toContain('Retry order creation after a timeout')
        expect(text).toContain('idempotency retention window')
      })
    }

    it('says nothing extra when there are no contraindications', () => {
      const plain = makeEngram({ id: 'ENG-2026-1140-002', statement: 'Retry order creation after a timeout' })
      expect(formatWithLayer([wireFor(plain)], 2)).not.toContain('Does NOT apply')
    })
  })

  describe('recency is not a verification claim (#1139)', () => {
    // activation.last_accessed is re-anchored by applyFeedback() on ANY signal,
    // including negative. Rendering it as "Last verified" turned disputing a
    // claim into evidence that the claim had just been confirmed.
    it('labels activation recency as activity, never as verification', () => {
      // A fixed clock: against the real one, the fixed last_accessed date
      // decays below selection as the days pass (it began failing 2026-11-30).
      vi.useFakeTimers({ now: new Date('2026-09-08T12:00:00Z'), toFake: ['Date'] })
      try {
      const e = makeEngram({
        id: 'ENG-2026-1139-001',
        statement: 'Deploy using blue-green strategy',
        activation: { retrieval_strength: 0.7, storage_strength: 1, frequency: 0, last_accessed: '2026-09-07' },
      })
      const r = selectAndSpread({ prompt: 'deploy the app', maxTokens: 5000 }, [e], [])
      const wire = [...r.directives, ...r.constraints, ...r.consider].find(x => x.id === e.id)!
      const text = formatWithLayer([wire], 3)
      expect(text).toContain('Last active: 2026-09-07')
      expect(text).not.toContain('Last verified')
      } finally { vi.useRealTimers() }
    })
  })

  describe('the pinned sub-budget binds ACROSS section passes', () => {
    // selectAndSpread splits selection into three passes over one budget:
    // constraints floor, directives, constraints slack. Each was handed
    // `pinnedBudgetBase = maxTokens`, so the 50% pinned cap was granted afresh
    // per pass — three passes, 150% of the budget available to pinned.
    //
    // Measured A/B at maxTokens 2000 with 40 pinned and 40 unpinned candidates:
    // main selected 5 pinned / 5 unpinned; the split selected 27 pinned and
    // ZERO unpinned, filling 1998 of 2000 tokens. Pinned had eaten the whole
    // injection and no relevance-scored engram reached the agent — the exact
    // failure the sub-budget exists to prevent, arrived at from the other side.
    //
    // Fixed by sharing one spend ledger across the passes. Asserted on the
    // COMBINED share, because per-pass assertions are what missed it.
    const fat = (n: number, extra: Record<string, unknown>) => EngramSchema.parse({
      id: `ENG-2026-0808-${String(n).padStart(3, '0')}`,
      statement: `Never deploy on a Friday, rule ${n}. ${'deploy '.repeat(40)}`,
      type: 'behavioral', scope: 'global', status: 'active', ...extra,
    })

    const scenario = () => {
      const engrams = [
        // Pinned, and phrased as prohibitions so they route to constraints.
        ...Array.from({ length: 40 }, (_, i) => fat(i + 1, { pinned: true, polarity: 'dont' })),
        // Unpinned, relevance-scored, matching the prompt.
        ...Array.from({ length: 40 }, (_, i) => fat(i + 100, {})),
      ]
      return selectAndSpread({ prompt: 'deploy the app on friday', maxTokens: 2000 }, engrams, [])
    }

    it('never lets pinned exceed its share of the whole budget', () => {
      const r = scenario()
      const all = [...r.directives, ...r.constraints]
      const pinnedCost = all
        .filter(e => (e as { pinned?: boolean }).pinned === true)
        .reduce((acc, e) => acc + estimateTokens(e as never), 0)

      // 50% of 2000. Before the fix this reached 1998.
      expect(pinnedCost).toBeLessThanOrEqual(2000 * 0.5)
    })

    it('still admits relevance-scored engrams — pinned must not starve recall', () => {
      const r = scenario()
      const all = [...r.directives, ...r.constraints]
      const unpinned = all.filter(e => (e as { pinned?: boolean }).pinned !== true)

      // This was ZERO. A budget entirely consumed by pins is not an injection,
      // it is a fixed prompt.
      expect(unpinned.length).toBeGreaterThan(0)
    })
  })

  describe('omitted pinned engrams are reported (#1142)', () => {
    // fillTokenBudget takes ScoredEngram[] = Engram + keyword_match/raw_score/
    // score, the same shape the sub-cap test below builds. selectAndSpread
    // stamps all three from one raw score; mirror that. estimateTokens strips
    // them before serializing, so they do not affect the token math here.
    const pinnedOf = (n: number, statement: string) => ({
      ...makeEngram({
        id: `ENG-2026-1142-${String(n).padStart(3, '0')}`,
        statement,
        pinned: true,
      }),
      keyword_match: 1.0,
      raw_score: 1.0,
      score: 1.0,
    })

    it('names the pinned engrams that did not fit, and why', () => {
      // The reported repro: pinned records competing for a 50% sub-budget while
      // overall capacity remains. Silence here is what let 36 of 46 pinned
      // engrams vanish from a real store with nothing in the output saying so.
      const many = Array.from({ length: 12 }, (_, i) =>
        pinnedOf(i + 1, `Never deploy on a Friday, rule ${i}. ${'deploy '.repeat(40)}`))
      const out = fillTokenBudget(many, 1000)

      expect(out.omitted_pinned.length).toBeGreaterThan(0)
      expect(out.selected.length + out.omitted_pinned.length).toBe(many.length)
      for (const o of out.omitted_pinned) {
        expect(o.id).toMatch(/^ENG-2026-1142-/)
        expect(o.cost).toBeGreaterThan(0)
        expect(['pinned-sub-budget', 'total-budget']).toContain(o.reason)
      }
    })

    it('reports nothing when the whole pinned set fits', () => {
      const out = fillTokenBudget([pinnedOf(1, 'Never force-push to main')], 5000)
      expect(out.selected).toHaveLength(1)
      expect(out.omitted_pinned).toEqual([])
    })
  })

  // === formatLayer3 commitment tier rendering (SP1 Idea 6) ===

  describe('formatLayer3 commitment rendering', () => {
    const makeWire = (overrides: Partial<any> = {}): any => ({
      id: 'ENG-2026-0704-001',
      statement: 'Always deploy using blue-green strategy',
      confidence_score: 0.73,
      ...overrides,
    })

    // #348: commitment and confidence are distinct fields. These used to assert
    // `Confidence: <commitment>` with the numeric score HIDDEN — encoding the bug
    // where a low-confidence engram read as maximally certain. Now both show.
    for (const level of ['exploring', 'leaning', 'decided', 'locked', 'draft'] as const) {
      it(`renders "Commitment: ${level}" ALONGSIDE the confidence float`, () => {
        const wire = makeWire({ commitment: level })
        const text = formatWithLayer([wire], 3)
        expect(text).toContain(`Commitment: ${level}`)
        expect(text).toContain('Confidence: 0.73') // the number is NOT discarded
        expect(text).not.toContain(`Confidence: ${level}`) // commitment never masquerades as confidence
      })
    }

    it('renders only the float when commitment is not set', () => {
      const wire = makeWire()
      const text = formatWithLayer([wire], 3)
      expect(text).toContain('Confidence: 0.73')
      expect(text).not.toContain('Confidence: exploring')
      expect(text).not.toContain('Confidence: leaning')
      expect(text).not.toContain('Confidence: decided')
      expect(text).not.toContain('Confidence: locked')
    })
  })

  it('emotional weight boosts scoring for high-weight engrams', () => {
    const neutral = makeEngram({
      id: 'ENG-2026-0330-001',
      statement: 'Always deploy using blue-green strategy',
    })
    const highEmotion = makeEngram({
      id: 'ENG-2026-0330-002',
      statement: 'Always deploy using blue-green strategy',
      episodic: { emotional_weight: 10, confidence: 5 },
    })
    const promptLower = 'deploy the app'
    const promptWords = new Set(promptLower.split(/\W+/).filter(w => w.length > 2))
    const scoreNeutral = scoreEngram(neutral, promptLower, promptWords, [], undefined, false)
    const scoreHigh = scoreEngram(highEmotion, promptLower, promptWords, [], undefined, false)
    expect(scoreHigh).toBeGreaterThan(scoreNeutral)
    expect(scoreHigh).toBeCloseTo(scoreNeutral * 1.2, 5)
  })

  it('low emotional weight reduces score', () => {
    const neutral = makeEngram({
      id: 'ENG-2026-0330-001',
      statement: 'Always deploy using blue-green strategy',
    })
    const lowEmotion = makeEngram({
      id: 'ENG-2026-0330-002',
      statement: 'Always deploy using blue-green strategy',
      episodic: { emotional_weight: 1, confidence: 5 },
    })
    const promptLower = 'deploy the app'
    const promptWords = new Set(promptLower.split(/\W+/).filter(w => w.length > 2))
    const scoreNeutral = scoreEngram(neutral, promptLower, promptWords, [], undefined, false)
    const scoreLow = scoreEngram(lowEmotion, promptLower, promptWords, [], undefined, false)
    expect(scoreLow).toBeLessThan(scoreNeutral)
    expect(scoreLow).toBeCloseTo(scoreNeutral * 0.84, 5)
  })

  // === Pinned engram tests ===

  it('pinned engram with zero keyword overlap still scores > 0', () => {
    const pinned = makeEngram({
      id: 'ENG-PIN-001',
      pinned: true,
      statement: 'For coding tasks, verify the artifact, not the narrative',
      tags: ['verification', 'artifact-first'],
    })
    const promptLower = 'help me write a poem about clouds'
    const promptWords = new Set(promptLower.split(/\W+/).filter(w => w.length > 2))
    const score = scoreEngram(pinned, promptLower, promptWords, [], undefined, false)
    expect(score).toBeGreaterThan(0)
  })

  it('non-pinned engram with zero keyword overlap returns 0', () => {
    const unpinned = makeEngram({
      id: 'ENG-NOPIN-001',
      statement: 'For coding tasks, verify the artifact, not the narrative',
      tags: ['verification', 'artifact-first'],
    })
    const promptLower = 'help me write a poem about clouds'
    const promptWords = new Set(promptLower.split(/\W+/).filter(w => w.length > 2))
    const score = scoreEngram(unpinned, promptLower, promptWords, [], undefined, false)
    expect(score).toBe(0)
  })

  it('pinned engram with keyword overlap is boosted over non-pinned', () => {
    const pinned = makeEngram({
      id: 'ENG-PIN-002',
      pinned: true,
      statement: 'Always deploy using blue-green strategy',
    })
    const unpinned = makeEngram({
      id: 'ENG-NOPIN-002',
      statement: 'Always deploy using blue-green strategy',
    })
    const promptLower = 'deploy the app'
    const promptWords = new Set(promptLower.split(/\W+/).filter(w => w.length > 2))
    const scorePinned = scoreEngram(pinned, promptLower, promptWords, [], undefined, false)
    const scoreUnpinned = scoreEngram(unpinned, promptLower, promptWords, [], undefined, false)
    expect(scorePinned).toBeCloseTo(scoreUnpinned * 2.0, 5)
  })

  // === Pinned engram budget cap (0.9.4) ===

  it('pinned engrams cannot consume more than 50% of the token budget', () => {
    // Carefully sized so that the OUTER maxTokens guard cannot be the binding
    // constraint — the pinned sub-cap (50% of maxTokens) must do the work.
    // Each engram is short (~50-token JSON serialization). With maxTokens=10000,
    // the outer guard would let all 30 pinned engrams through (30*50=1500 < 10000).
    // The pinnedBudget=5000 lets in ~100 engrams worth — but we have 30, so all 30
    // would fit IF the cap were broken. Instead, we expect the cap to bind under
    // a tighter budget. So: maxTokens=600 → pinnedBudget=300. 30 short engrams
    // with cost ~50 each → only 6 fit under the 300-token sub-cap, with the
    // outer maxTokens (600) leaving headroom that proves the sub-cap is binding.
    const shortStatement = 'X'.repeat(80)
    const pinned = Array.from({ length: 30 }, (_, i) => ({
      ...EngramSchema.parse({
        id: `ENG-PIN-${String(i).padStart(3, '0')}`,
        statement: shortStatement,
        type: 'behavioral',
        scope: 'global',
        status: 'active',
        pinned: true,
      }),
      pinned: true,
      // fillTokenBudget takes ScoredEngram[] = Engram + keyword_match/raw_score/
      // score. selectAndSpread stamps all three from the same raw score; mirror
      // that. estimateTokens strips them before serializing, so they do not
      // affect the token math the comment above works through.
      keyword_match: 1.0,
      raw_score: 1.0,
      score: 1.0,
    }))
    const maxTokens = 600
    const { selected, tokens_used } = fillTokenBudget(pinned, maxTokens)
    // Sub-cap binds: tokens_used must respect the 50%-of-budget sub-cap.
    expect(tokens_used).toBeLessThanOrEqual(maxTokens * 0.5)
    // And there must be headroom under maxTokens — i.e. the outer guard isn't
    // the reason we stopped. Without this we'd be testing the same thing twice.
    expect(tokens_used).toBeLessThan(maxTokens)
    // Some engrams must have been selected (proving the cap is "binding by
    // sub-budget", not "nothing fit at all").
    expect(selected.length).toBeGreaterThan(0)
    expect(selected.length).toBeLessThan(30)
  })

  // === Pinned engram bypasses minRelevance (0.9.4) ===

  it('pinned engram with no keyword overlap survives the minRelevance filter', async () => {
    const { Plur } = await import('../src/index.js')
    const { mkdtempSync, rmSync } = await import('fs')
    const { join } = await import('path')
    const { tmpdir } = await import('os')
    const dir = mkdtempSync(join(tmpdir(), 'plur-pinned-relevance-'))
    try {
      const plur = new Plur({ path: dir })
      // High-relevance unpinned engrams to push the normalized score of the
      // pinned engram down toward zero — without the bypass at inject.ts:352,
      // its normalized score falls below DEFAULT_MIN_RELEVANCE (0.3) and the
      // pinned engram is silently dropped before fillTokenBudget sees it.
      for (let i = 0; i < 5; i++) {
        await plur.learn(`The deployment script is at scripts/deploy-${i}.sh and runs deploy daily`, { type: 'procedural' })
      }
      const pinned = await plur.learn('Never type a day-of-week from memory', {
        type: 'behavioral',
        pinned: true,
      })
      const result = await plur.inject('deploy', { budget: 8000 })
      expect(result.injected_ids).toContain(pinned.id)
    } finally {
      rmSync(dir, { recursive: true })
    }
  })
})

describe('an inferred memory does not look like a stated one (#963, #958)', () => {
  // Reported from outside on the epic: "a memory surfaced in context with
  // nothing distinguishing something the user explicitly stated from something
  // an earlier consolidation pass inferred, and the agent treated both as
  // equally authoritative because nothing in the record said otherwise."
  //
  // That was true here. claim_class was captured at learn time and read only by
  // the provenance record — an artifact nobody consults mid-session.
  const wire = (over: Record<string, unknown> = {}) => ({
    id: 'ENG-2026-08-26-001',
    statement: 'The team probably prefers squash merges',
    type: 'behavioral',
    ...over,
  }) as any

  it('marks a model-inferred memory in the compact layers, which carry no metadata', () => {
    expect(formatLayer2(wire({ claim_class: 'inferred' }))).toContain('(inferred)')
    expect(formatLayer1(wire({ claim_class: 'inferred' }))).toContain('(inferred)')
  })

  it('leaves a stated memory unmarked, so the marker keeps meaning something', () => {
    expect(formatLayer2(wire({ claim_class: 'asserted' }))).not.toContain('(inferred)')
    expect(formatLayer2(wire())).not.toContain('(inferred)')
  })

  it('does not mark what was extracted from something real and checkable', () => {
    // documented and structural came from a document or an artifact. Marking
    // all six would be noise on statements needing no caveat, and noise is how
    // a marker stops being read.
    for (const kind of ['documented', 'structural', 'observed', 'revised']) {
      expect(formatLayer2(wire({ claim_class: kind }))).not.toContain('(inferred)')
    }
  })

  it('names the kind in full where there is a metadata line for it', () => {
    const out = formatLayer3(wire({ claim_class: 'inferred', domain: 'ops' }))
    expect(out).toContain('Kind: inferred')
  })
})

describe('spread_drops counter', () => {
  const makeEngram = (overrides: Partial<any> = {}) => EngramSchema.parse({
    id: 'ENG-2026-0319-001',
    statement: 'deploy the system carefully',
    type: 'behavioral',
    scope: 'global',
    status: 'active',
    ...overrides,
  })

  it('absent when no associations exist', () => {
    const e = makeEngram({ id: 'ENG-2026-0319-001', statement: 'always deploy carefully on every deploy' })
    const result = selectAndSpread({ prompt: 'deploy', maxTokens: 5000 }, [e], [])
    expect(result.spread_drops).toBeUndefined()
  })

  it('counts dropped_unresolvable for association targets not in engramMap', () => {
    const e = makeEngram({
      id: 'ENG-2026-0319-001',
      statement: 'always deploy carefully on every deploy',
      associations: [{ target_type: 'engram', target: 'ENG-GHOST-001', type: 'semantic', strength: 0.8 }],
    })
    const result = selectAndSpread({ prompt: 'deploy', maxTokens: 5000 }, [e], [])
    expect(result.spread_drops?.dropped_unresolvable).toBe(1)
    expect(result.spread_drops?.dropped_retired).toBe(0)
  })

  it('counts dropped_retired for association targets with non-active status', () => {
    const directive = makeEngram({
      id: 'ENG-2026-0319-001',
      statement: 'always deploy carefully on every deploy',
      associations: [{ target_type: 'engram', target: 'ENG-2026-0319-002', type: 'semantic', strength: 0.8 }],
    })
    const retired = makeEngram({
      id: 'ENG-2026-0319-002',
      statement: 'old deploy rule',
      status: 'retired',
    })
    const result = selectAndSpread({ prompt: 'deploy', maxTokens: 5000 }, [directive, retired], [])
    expect(result.spread_drops?.dropped_retired).toBe(1)
    expect(result.spread_drops?.dropped_unresolvable).toBe(0)
  })

  it('counts both kinds independently when both occur', () => {
    const directive = makeEngram({
      id: 'ENG-2026-0319-001',
      statement: 'always deploy carefully on every deploy',
      associations: [
        { target_type: 'engram', target: 'ENG-GHOST-001', type: 'semantic', strength: 0.8 },
        { target_type: 'engram', target: 'ENG-2026-0319-002', type: 'semantic', strength: 0.7 },
      ],
    })
    const retired = makeEngram({
      id: 'ENG-2026-0319-002',
      statement: 'old deploy rule',
      status: 'retired',
    })
    const result = selectAndSpread({ prompt: 'deploy', maxTokens: 5000 }, [directive, retired], [])
    expect(result.spread_drops?.dropped_unresolvable).toBe(1)
    expect(result.spread_drops?.dropped_retired).toBe(1)
  })

  it('does not count non-engram association targets', () => {
    const e = makeEngram({
      id: 'ENG-2026-0319-001',
      statement: 'always deploy carefully on every deploy',
      associations: [{ target_type: 'document', target: '/docs/deploy.md', type: 'semantic', strength: 0.8 }],
    })
    const result = selectAndSpread({ prompt: 'deploy', maxTokens: 5000 }, [e], [])
    expect(result.spread_drops).toBeUndefined()
  })
})

describe('estimateTokens measures the rendered form (#1145)', () => {
  const mk = (o: Record<string, unknown> = {}) => EngramSchema.parse({
    id: 'ENG-2026-1145-001',
    statement: 'Never force-push to a protected branch',
    type: 'behavioral', scope: 'global', status: 'active',
    ...o,
  }) as never

  it('does not charge for runtime state the model never receives', () => {
    // The defect: serialising the whole record billed activation, usage,
    // feedback_signals, injection_count and sources[] against the injection
    // budget. None of them reach any layer. Two engrams with identical
    // delivered text must cost the same however much history one carries.
    const fresh = mk()
    const veteran = mk({
      feedback_signals: { positive: 40, negative: 3, neutral: 12 },
      usage: { injections: 900, hits: 400, misses: 500, last_hit_at: '2026-09-07' },
      injection_count: 900,
      recurrence_count: 55,
      episode_ids: Array.from({ length: 20 }, (_, i) => `EP-2026-09-07-${i}`),
    })
    expect(estimateTokens(veteran)).toBe(estimateTokens(fresh))
  })

  it('tracks the length of what is actually emitted', () => {
    const short = mk()
    const long = mk({ statement: 'Never force-push to a protected branch. '.repeat(10) })
    expect(estimateTokens(long)).toBeGreaterThan(estimateTokens(short) * 3)
  })

  it('counts rationale and contraindications, which do render', () => {
    const bare = mk()
    const withRationale = mk({ rationale: 'A force-push rewrites history other clones already fetched.' })
    const withBoth = mk({
      rationale: 'A force-push rewrites history other clones already fetched.',
      contraindications: ['A branch nobody else has fetched'],
    })
    expect(estimateTokens(withRationale)).toBeGreaterThan(estimateTokens(bare))
    expect(estimateTokens(withBoth)).toBeGreaterThan(estimateTokens(withRationale))
  })

  it('stays within tolerance of the real rendered length', () => {
    // The estimate and the formatter must not drift. If a formatter starts
    // emitting a field the estimate ignores, the budget silently stops
    // describing the context — the defect this replaced.
    const e = mk({ rationale: 'A force-push rewrites history other clones already fetched.', domain: 'git.safety' })
    const r = selectAndSpread({ prompt: 'force-push protected branch', maxTokens: 5000 }, [e as never], [])
    const wire = [...r.directives, ...r.constraints, ...r.consider][0]
    const rendered = formatWithLayer([wire], 3).length / 4
    const estimated = estimateTokens(e)
    expect(Math.abs(estimated - rendered) / rendered).toBeLessThan(0.35)
  })
})

describe('constraints render with full context (#1144)', () => {
  it('gives a prohibition the same render depth as a directive', () => {
    // A constraint used to render at layer 2: statement only, no rationale,
    // so the model got the rule without any account of when it stops applying.
    expect(assignLayer('constraints')).toBe(assignLayer('directives'))
  })

  it('emits the rationale of a constraint', () => {
    const rule = EngramSchema.parse({
      id: 'ENG-2026-1144-001',
      statement: 'Never deploy on a Friday',
      rationale: 'Nobody is on call over the weekend to roll it back.',
      type: 'behavioral', scope: 'global', status: 'active',
    })
    const r = selectAndSpread({ prompt: 'deploy on friday', maxTokens: 5000 }, [rule as never], [])
    expect(r.constraints.length).toBe(1)
    const text = formatWithLayer(r.constraints, assignLayer('constraints'))
    expect(text).toContain('Never deploy on a Friday')
    expect(text).toContain('Nobody is on call')
  })
})

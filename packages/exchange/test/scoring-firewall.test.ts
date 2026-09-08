import { describe, it, expect } from 'vitest'
import {
  computeReputationScore,
  WEIGHTS,
  WEIGHT_SUM,
  type SellerInput,
} from '../src/reputation/calculator.js'
import type { SponsoredSlot } from '../src/reputation/sponsored.js'

// ─── Baseline: a representative seller — used across multiple assertions ───────
const BASELINE: SellerInput = {
  completionRate:  0.95,
  disputeRate:     0.02,
  volumeNorm:      0.60,
  ageNorm:         0.70,
  avgResponseTime: 0.20,
}

describe('reputation scoring — paid-placement firewall', () => {

  // ── Formula integrity ────────────────────────────────────────────────────────

  it('WEIGHTS object contains exactly the 5 behavioural signals', () => {
    const keys = Object.keys(WEIGHTS)
    expect(keys).toHaveLength(5)
    expect(keys).toEqual(
      expect.arrayContaining(['completion', 'disputes', 'volume', 'age', 'speed'])
    )
    for (const k of keys) {
      expect(k).not.toMatch(/paid|money|placement|sponsor|boost|premium/i)
    }
  })

  it('formula weights sum to exactly 1.0', () => {
    expect(WEIGHT_SUM).toBeCloseTo(1.0, 10)
  })

  it('score matches manual calculation of the 5 behavioural signals', () => {
    const expected =
      BASELINE.completionRate        * 0.40 +
      (1 - BASELINE.disputeRate)     * 0.30 +
      BASELINE.volumeNorm            * 0.15 +
      BASELINE.ageNorm               * 0.10 +
      (1 - BASELINE.avgResponseTime) * 0.05
    expect(computeReputationScore(BASELINE)).toBeCloseTo(expected, 10)
  })

  it('score is bounded between 0 and 1', () => {
    const perfect: SellerInput = {
      completionRate: 1, disputeRate: 0, volumeNorm: 1, ageNorm: 1, avgResponseTime: 0,
    }
    const worst: SellerInput = {
      completionRate: 0, disputeRate: 1, volumeNorm: 0, ageNorm: 0, avgResponseTime: 1,
    }
    expect(computeReputationScore(perfect)).toBeCloseTo(1.0, 10)
    expect(computeReputationScore(worst)).toBeCloseTo(0.0, 10)
  })

  // ── RUNTIME FIREWALL ─────────────────────────────────────────────────────────
  // These tests cast extra fields through `unknown` to bypass compile-time
  // excess-property checking — simulating a runtime smuggle attempt. They pass
  // trivially today because the formula never reads those fields.
  //
  // They will FAIL the day someone adds `(input as any).paid` or similar to
  // computeReputationScore. That failure is the intended alarm.

  it('FIREWALL: injecting `paid: true` at runtime does not alter the score', () => {
    const baseline = computeReputationScore(BASELINE)
    const withPaid = computeReputationScore(
      { ...BASELINE, paid: true } as unknown as SellerInput,
    )
    expect(withPaid).toBe(baseline)
  })

  it('FIREWALL: injecting `placementBoost: 999` at runtime does not alter the score', () => {
    const baseline = computeReputationScore(BASELINE)
    const withBoost = computeReputationScore(
      { ...BASELINE, placementBoost: 999 } as unknown as SellerInput,
    )
    expect(withBoost).toBe(baseline)
  })

  it('FIREWALL: injecting `paidAmount: 1_000_000` at runtime does not alter the score', () => {
    const baseline = computeReputationScore(BASELINE)
    const withMoney = computeReputationScore(
      { ...BASELINE, paidAmount: 1_000_000 } as unknown as SellerInput,
    )
    expect(withMoney).toBe(baseline)
  })

  // ── COMPILE-TIME FIREWALL ────────────────────────────────────────────────────
  // Each @ts-expect-error below suppresses an excess-property error that exists
  // TODAY (paid/placementBoost/paidAmount are not on SellerInput).
  //
  // If any of these fields are ADDED to SellerInput:
  //   → the suppressed error disappears
  //   → @ts-expect-error is now pointing at a non-error
  //   → TypeScript reports "Unused '@ts-expect-error' directive"
  //   → the tsconfig.tests.json typecheck step in CI fails
  //
  // That compilation failure IS the firewall. It fires before any code ships.

  it('SellerInput rejects payment fields at compile time', () => {
    // This function is never called — it exists only to carry the type assertions.
    const _typeGuard = (): void => {
      // @ts-expect-error — `paid` must not exist on SellerInput
      const _a: SellerInput = { completionRate: 1, disputeRate: 0, volumeNorm: 1, ageNorm: 1, avgResponseTime: 0, paid: true }
      // @ts-expect-error — `placementBoost` must not exist on SellerInput
      const _b: SellerInput = { completionRate: 1, disputeRate: 0, volumeNorm: 1, ageNorm: 1, avgResponseTime: 0, placementBoost: 10 }
      // @ts-expect-error — `paidAmount` must not exist on SellerInput
      const _c: SellerInput = { completionRate: 1, disputeRate: 0, volumeNorm: 1, ageNorm: 1, avgResponseTime: 0, paidAmount: 500 }
      void _a; void _b; void _c
    }
    void _typeGuard
  })

  // ── LABEL REQUIREMENT ────────────────────────────────────────────────────────
  // SponsoredSlot enforces disclosure at the type level before the paid surface
  // is built. These tests document the contract: every sponsored result must carry
  // `isSponsored: true` (literal, not boolean | undefined) and a non-empty disclosure
  // string. When the paid surface is built, it must return SponsoredSlot — not a
  // plain pack entry — on its separate track.

  it('SponsoredSlot requires isSponsored literal true', () => {
    const slot: SponsoredSlot = {
      isSponsored: true,
      sponsorDisclosure: 'Sponsored',
      packId: 'pack-abc',
    }
    expect(slot.isSponsored).toBe(true)
  })

  it('SponsoredSlot requires a non-empty sponsorDisclosure', () => {
    const slot: SponsoredSlot = {
      isSponsored: true,
      sponsorDisclosure: 'Ad',
      packId: 'pack-def',
    }
    expect(slot.sponsorDisclosure.length).toBeGreaterThan(0)
  })

  it('SponsoredSlot rejects isSponsored: false at compile time', () => {
    const _typeGuard = (): void => {
      // @ts-expect-error — isSponsored must be literal true, not false
      const _bad: SponsoredSlot = { isSponsored: false, sponsorDisclosure: 'Sponsored', packId: 'x' }
      void _bad
    }
    void _typeGuard
  })
})

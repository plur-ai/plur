// Weights: must sum to 1.0. Behavioural signals only — no payment/placement fields.
//
// DECISION 2026-09-04 (Gregor): paid placement MAY exist as a clearly-labelled
// separate surface but CANNOT enter this formula. Enforced structurally (no payment
// field on SellerInput) and by test/scoring-firewall.test.ts. A failure in that
// test suite is the intended alarm the day someone wires placement into the ranker.
export const WEIGHTS = {
  completion: 0.40,
  disputes:   0.30,
  volume:     0.15,
  age:        0.10,
  speed:      0.05,
} as const

export const WEIGHT_SUM = (
  WEIGHTS.completion + WEIGHTS.disputes + WEIGHTS.volume + WEIGHTS.age + WEIGHTS.speed
)

// All inputs normalised to 0–1.  Higher is better for completionRate, volumeNorm,
// ageNorm.  Lower is better for disputeRate and avgResponseTime (both inverted below).
export interface SellerInput {
  completionRate:    number  // fraction of sales completed without dispute
  disputeRate:       number  // fraction that attracted a dispute (inverted in formula)
  volumeNorm:        number  // log-normalised lifetime volume
  ageNorm:           number  // log-normalised days since first sale
  avgResponseTime:   number  // normalised average response latency (inverted)
}

export function computeReputationScore(input: SellerInput): number {
  return (
    input.completionRate        * WEIGHTS.completion +
    (1 - input.disputeRate)     * WEIGHTS.disputes   +
    input.volumeNorm            * WEIGHTS.volume      +
    input.ageNorm               * WEIGHTS.age         +
    (1 - input.avgResponseTime) * WEIGHTS.speed
  )
}

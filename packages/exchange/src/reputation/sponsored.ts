// SponsoredSlot — the ONLY surface through which paid placement may appear.
//
// DECISION 2026-09-04 (Gregor): Disclosure is mandatory, not optional. A sponsored
// slot that is not visibly labelled is the same failure as one that enters the
// ranking. `isSponsored: true` is a required literal (not boolean | undefined) so
// the type cannot be satisfied by accident; `sponsorDisclosure` must be a non-empty
// string rendered in the UI.
//
// SponsoredSlot must never be mixed into the ranked list from computeReputationScore.
// It is returned on its own, clearly-separated track.
export interface SponsoredSlot {
  readonly isSponsored: true          // literal true — cannot be satisfied by false
  readonly sponsorDisclosure: string  // visible label, e.g. "Sponsored"
  packId: string
}

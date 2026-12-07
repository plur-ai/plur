/**
 * Visibility is asserted, not defaulted.
 *
 * A save that names no visibility stores no `visibility` field. A stored value
 * is therefore something somebody said: the user (`private` / `public` /
 * `template` on the save), or PLUR itself when it holds sensitive content back
 * from a shared scope (a demotion writes `private`).
 *
 * Two readers, for two different questions:
 *
 *  - `effectiveVisibility` answers "how is this engram treated?" for every rule
 *    that used to read the stored default: pack export, shared git sync, the
 *    provenance "withheld" answer, the most-restrictive merge. Absent means
 *    private, so those rules decide exactly as they did when every row carried
 *    `private`.
 *
 *  - `isStoredPrivate` answers "did somebody, possibly, mark this private?" for
 *    egress to a team server. Rows written before the default was dropped say
 *    `private` whether or not anyone asked, and nothing on the row tells the
 *    two apart, so a stored `private` is read as possibly asserted: it does
 *    not leave this machine unless the caller opts in for that call.
 *
 * Rows are never migrated: stripping the old default would erase the marks
 * users did make.
 */
export type Visibility = 'private' | 'public' | 'template'

/** How the engram is treated: its stored visibility, or `private` when none (or an unknown value) is stored. */
export function effectiveVisibility(engram: { visibility?: unknown } | null | undefined): Visibility {
  const stored = engram?.visibility
  return stored === 'public' || stored === 'template' ? stored : 'private'
}

const VISIBILITIES: readonly unknown[] = ['private', 'public', 'template'] satisfies Visibility[]

/** What is wrong with a visibility a write names, or null. A row with any other value is dropped when the store is next read. */
export function visibilityProblem(value: unknown): string | null {
  return value === undefined || VISIBILITIES.includes(value) ? null : 'visibility must be private, public or template'
}

/** The row itself says `private`: marked by the user, or written by a version that defaulted it. */
export function isStoredPrivate(engram: { visibility?: unknown } | null | undefined): boolean {
  return engram?.visibility === 'private'
}

/** Why a stored-private row was not sent, in the words every surface uses. */
export const STORED_PRIVATE_REASON =
  'it is marked private, or was saved before this version (PLUR cannot tell which)'

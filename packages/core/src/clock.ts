/**
 * The engine's clock: one function the engine asks for the time.
 *
 * `new Plur({ now })` takes one, so a test or a replay can fix or move time
 * without waiting and without faking `Date`. It is what stamps memories and
 * history events, dates new ids, and is the "now" that decay and validity
 * windows are measured against. It is not what locks, leases, backups,
 * deadlines or caches measure time with: those read the machine's clock.
 * @module
 */
import { pinToUtc } from './validity.js'

/** Reads the current time. Called once per reading; return a new `Date` each time. */
export type Clock = () => Date

/**
 * What the `now` option accepts: a {@link Clock}, or a fixed instant (a `Date`,
 * or a `YYYY-MM-DD` / RFC 3339 string) that every reading returns.
 */
export type ClockOption = Clock | Date | string

/** The machine's clock. */
export const systemClock: Clock = () => new Date()

/** A bare calendar date. */
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/

/** A calendar date followed by a time. Keeps out what `Date.parse` would guess at ("1", "March 4"). */
const DATE_TIME = /^\d{4}-\d{2}-\d{2}T/

/**
 * Turn the `now` option into a {@link Clock}.
 *
 * - Nothing, or an empty string: real time. The empty string means "now", the
 *   same rule `evaluationInstant` in validity.ts follows.
 * - A function: used as given, and called on every reading.
 * - A `Date`: that instant on every reading (copied, so changing the `Date`
 *   afterwards does not move the clock).
 * - A string: that instant on every reading. `YYYY-MM-DD` is the start of that
 *   day in UTC, as `new Date('YYYY-MM-DD')` reads it; a time with no zone is
 *   taken as UTC, so the reading does not depend on the host's timezone.
 *
 * @throws {RangeError} For an invalid `Date`, or a string that is not empty and
 *   not a date or instant. The message names the value.
 */
export function resolveClock(now?: ClockOption | null): Clock {
  if (now === undefined || now === null || now === '') return systemClock
  if (typeof now === 'function') return now
  let ms: number
  if (now instanceof Date) {
    ms = now.getTime()
  } else {
    ms = DATE_ONLY.test(now) ? Date.parse(`${now}T00:00:00.000Z`)
      : DATE_TIME.test(now) ? Date.parse(pinToUtc(now))
      : NaN
  }
  if (!Number.isFinite(ms)) {
    throw new RangeError(`Unusable clock value for "now": "${String(now)}". Expected YYYY-MM-DD, an RFC 3339 timestamp, a Date or a function returning one.`)
  }
  return () => new Date(ms)
}

// JELTO_NOW presence pins the clock, including 0. Only advance moves a pinned clock.

import { dayIndex, MS_PER_DAY } from './instant.ts'

/** How long a changed system time zone may go unseen by a running process. */
const ZONE_MAX_AGE_MS = 60_000

export class Clock {
  readonly pinned: boolean
  private value: bigint
  private zoneReadAt = -Infinity

  constructor(pin: bigint | null) {
    this.pinned = pin !== null
    this.value = pin ?? 0n
  }

  /** Client wall-clock milliseconds (spec/wire-v1.md §3's `t`). */
  now(): bigint {
    return this.pinned ? this.value : BigInt(Date.now())
  }

  /** No-op on the real clock: there the caller really sleeps instead. */
  advance(millis: bigint): void {
    if (this.pinned) this.value += millis
  }

  /** spec/sdk-conformance.md §3.2's `last_heartbeat_local_day` at `now`: the device's own calendar day (C3c). */
  localDayIndex(now: bigint): string {
    return dayIndex(now + this.offset(now)).toString()
  }

  /** When that day ends, unless the zone's offset changes first. */
  nextLocalMidnight(now: bigint): bigint {
    const offset = this.offset(now)
    return (dayIndex(now + offset) + 1n) * MS_PER_DAY - offset
  }

  /** The device zone's UTC offset at `now` in ms; 0 where `Date` ends (C15b). */
  private offset(now: bigint): bigint {
    if (!this.pinned) this.refreshZone()
    const minutes = new Date(Number(now)).getTimezoneOffset()
    return Number.isNaN(minutes) ? 0n : BigInt(Math.round(-minutes * 60_000))
  }

  /**
   * Node reads the system time zone once per process, so an app left open on a
   * journey would keep the old one. Any write to TZ makes Node read the zone
   * again, and deleting a TZ that is not set changes nothing else. With TZ set
   * the system zone is not in use and there is nothing to read.
   */
  private refreshZone(): void {
    const at = performance.now()
    if (at - this.zoneReadAt < ZONE_MAX_AGE_MS) return
    this.zoneReadAt = at
    if (process.env['TZ'] === undefined) delete process.env['TZ']
  }
}

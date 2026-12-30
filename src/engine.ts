// One pump owns deadlines and requests, processing one action per iteration so
// clock advances fire all due work in order.
//
// Node cannot block waiting for asynchronous bootstrap. init schedules it with
// setImmediate; a synchronous public call that arrives first runs it eagerly.
// This keeps bootstrap out of init while installId/exportState can return current state.

import { BACKOFF_CEILING_MS, headerNote, JITTER_HIGH, JITTER_LOW, nextBackoff } from './backoff.ts'
import { Clock } from './clock.ts'
import { Debug } from './debug.ts'
import { validateEndpoint } from './endpoint.ts'
import { dayIndex, millisUntil, MS_PER_DAY, parseInstant } from './instant.ts'
import { detectPlatform, knownAppVersion, type Platform } from './platform.ts'
import { EventQueue } from './queue.ts'
import { Store } from './store.ts'
import { Transport, type Outcome } from './transport.ts'
import { NIL_UUID, uuidV4, uuidV7 } from './uuid.ts'
import {
  buildEnvelope,
  encodeEvent,
  gateAppSlug,
  gateEventName,
  gateInstallProps,
  gateOnboarding,
  gateTrackProps,
  installOrigin,
  MAX_EVENTS_PER_REQUEST,
  parseResponse,
  withinPropCap,
  type EncodeContext,
  type PropValue,
  type InstallOrigin,
  type QueuedEvent,
} from './wire.ts'

/** The first flush runs 2 s after init. */
const INIT_FLUSH_DELAY_MS = 2_000
/** Every track call debounces the flush by 5 s. */
const TRACK_DEBOUNCE_MS = 5_000
/** Mark the install claimed after 30 days of attempts if no 202 has arrived. */
const INSTALL_CLAIM_AFTER_MS = 30 * 24 * 60 * 60 * 1000
/** wire §8 (rev 0.26): a `stop.until` is honoured for at most 30 days from receipt. */
const STOP_MAX_PARK_MS = 30n * 24n * 60n * 60n * 1000n
/**
 * Bounds the termination flush, which is best effort on app background or
 * termination. C1 gives the process 1 s to exit with 1 000 events queued, so
 * the flush cannot be unbounded.
 */
const TERMINATION_BUDGET_MS = 600
/** One `advance` in REAL time, however many barriers it takes. */
const SETTLE_BUDGET_MS = 30_000
/**
 * C3b, C3c: a day boundary must be seen on a clock that runs through system
 * sleep, but Node timers count the monotonic clock, which pauses while the
 * machine sleeps. Capping real waits makes a woken machine re-read the wall
 * clock within a minute; an early wake finds nothing due.
 */
const REAL_WAIT_CAP_MS = 60_000

/** spec/wire-v1.md §2: a product ID's whole legal grammar. */
const PRODUCT_KEY_SHAPE = /^prd_[a-z0-9]{10}$/
/** This SDK's own `install_id`: a canonical, lowercase, hyphenated UUID. */
const INSTALL_ID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

/** spec/sdk-conformance.md §3.2's export, key for key. Instants are DECIMAL STRINGS. */
export interface StateExport {
  install_id: string
  last_app_version?: string
  last_heartbeat_day?: string
  last_heartbeat_local_day?: string
  install_claimed: boolean
  install_origin?: InstallOrigin
  install_due_at?: string
  install_first_try?: string
  install_props?: Record<string, string>
  backoff_step_ms?: number
  backoff_next_at?: string
  stop_until?: string
  stop_probe_due?: boolean
  queue: { bytes: number; events: Array<{ id: string; n: string; t: string }> }
}

interface StepResult {
  next: bigint | null
  acted: boolean
}

interface AckWaiter {
  seq: number
  resolve(value: boolean): void
}

export interface EngineOptions {
  /** `null`: spec/wire-v1.md §1's endpoint rule was violated; the engine is inactive. */
  endpoint: string | null
  /** `null`: spec/sdk-conformance.md §5's state directory could not be resolved; the engine is inactive. */
  stateDir: string | null
  clock: Clock
  log: Debug
  stderr: NodeJS.WritableStream
  mock: string | null
  clientVersion: string | null
  env: NodeJS.ProcessEnv
}

export class Engine {
  readonly clockPinned: boolean

  private readonly clock: Clock
  private readonly log: Debug
  private readonly stderr: NodeJS.WritableStream
  private readonly store: Store
  private readonly queue: EventQueue
  private readonly stateDirActive: boolean
  private readonly defaultEndpoint: string | null
  private endpoint: string | null
  private readonly mock: string | null
  private readonly clientVersion: string | null
  private readonly env: NodeJS.ProcessEnv
  private transport: Transport | null = null

  private started = false
  private disabled = false
  private quit = false
  private booted = false
  private key = ''
  private slug: string | null = null
  private platform: Platform | null = null
  private installIDValue = ''
  private props: Record<string, string> = {}
  private observedAt = 0n
  private observationComplete = false
  private stagedUpdate: QueuedEvent | null = null
  private installEnqueuedThisRun = false
  /** The queued install was last answered `stopped`; see `morePending` (C4e). */
  private installHeld = false
  private origin: InstallOrigin = 'unknown'

  private initFlushAt: bigint | null = null
  private trackFlushAt: bigint | null = null
  private pending = false

  private pumpActive = false
  private pumpDone: Promise<void> | null = null
  private wakePending = false
  private wakeResolve: (() => void) | null = null

  private idleWant = 0
  private idleAck = 0
  private ackWaiters: AckWaiter[] = []

  constructor(options: EngineOptions) {
    this.clock = options.clock
    this.clockPinned = options.clock.pinned
    this.log = options.log
    this.stderr = options.stderr
    this.stateDirActive = options.stateDir !== null
    this.store = new Store(options.stateDir ?? '')
    this.queue = new EventQueue(options.stateDir ?? '', this.store.queuePath)
    this.endpoint = options.endpoint
    this.defaultEndpoint = options.endpoint
    this.mock = options.mock
    this.clientVersion = options.clientVersion
    this.env = options.env
  }

  /**
   * Returns immediately, with all work on a background path (C1). init only
   * happens once — except after `disable()`, whose "no-ops UNTIL THE NEXT
   * INIT" contract re-arms it.
   */
  init(key: string, app?: string, endpoint?: string, origin?: InstallOrigin): void {
    if (this.started && !this.disabled) return
    const normalizedKey = typeof key === 'string' ? key : String(key)
    // spec/wire-v1.md §2: a key outside the grammar is refused outright, not
    // sent and discovered rejected later.
    if (!PRODUCT_KEY_SHAPE.test(normalizedKey)) {
      this.log.log(`drop init: product key must match ${PRODUCT_KEY_SHAPE.source}`)
      return
    }
    // §1's explicit-argument tier: an invalid explicit endpoint is inactive
    // (`null`) and never falls through to `this.defaultEndpoint` -- an absent
    // one (undefined/empty) is what falls through to it.
    this.endpoint =
      endpoint !== undefined && endpoint !== ''
        ? validateEndpoint(endpoint, 'endpoint passed to init', this.log)
        : this.defaultEndpoint
    this.transport?.close()
    this.transport = null
    const reArm = this.started && this.disabled
    this.started = true
    this.disabled = false
    this.quit = false
    this.key = normalizedKey
    this.booted = false
    this.slug = gateAppSlug(app, this.log)
    this.origin = installOrigin(origin)
    setImmediate(() => {
      this.ensureBootstrapped()
      if (reArm) this.notify()
      else this.startPump()
    })
  }

  /** `track` is queued; a no-op before `init` (C5) and after `disable()` (C18). */
  track(name: string, props?: Record<string, PropValue>): void {
    if (!this.ready()) return
    const gated = gateEventName(name, this.log)
    if (gated === null) return
    if (!gateTrackProps(props, name, this.log)) return
    const now = this.clock.now()
    const event: QueuedEvent = { id: uuidV7(now), n: gated, t: now.toString() }
    if (props !== undefined && props !== null && Object.keys(props).length > 0) event.props = { ...props }
    this.enqueue(event)
    this.trackFlushAt = now + BigInt(TRACK_DEBOUNCE_MS) // the debounce timer, reset by every track
    this.notify()
  }

  /**
   * Sugar over `track`. "The helper cannot do anything track cannot", so it
   * validates §4's namespace and then calls exactly the same path — which is
   * what C20's congruence check is looking for.
   */
  onboarding(step: string, status: string, reason?: string): void {
    if (!this.ready()) return
    const gated = gateOnboarding(step, status, reason, this.log)
    if (gated === null) return
    this.track(gated.name, gated.props)
  }

  /** Install properties are persisted, sent with every heartbeat, with an immediate heartbeat on change. */
  setProps(raw: Record<string, PropValue>): void {
    if (!this.ready()) return
    const accepted = gateInstallProps(raw, this.log)
    const merged: Record<string, string> = { ...this.props, ...accepted }
    if (!withinPropCap(merged, this.log)) return
    if (sameProps(merged, this.props)) return // C22b: the same value twice is not a change
    this.store.update((state) => {
      state.install_props = merged
    })
    this.props = merged
    const now = this.clock.now()
    this.enqueue({ id: uuidV7(now), n: 'heartbeat', t: now.toString(), hb: true })
    this.pending = true // "an immediate heartbeat on change" (C22's <= 2 s)
    this.notify()
  }

  /** `installId` is empty before `init` and after `disable()` (C18). */
  installId(): string {
    if (!this.ready()) return ''
    return this.installIDValue
  }

  /**
   * Implements "rotate". NO RULE names what else it rotates — the public surface
   * only promises "view, rotate, wipe (queue + id)" and no C-scenario exercises
   * it. Follows refhost:
   * a new id is a new install, so the claim and the heartbeat day go with it.
   */
  reset(): void {
    if (!this.ready()) return
    const now = this.clock.now()
    const id = uuidV4()
    if (!this.queue.discardIdentityEvents()) return
    if (
      !this.store.commit((state) => {
        delete state.pending_update
        state.last_app_version = this.platform?.observedVersion ?? ''
        state.install_id = id
        state.install_claimed = false
        state.install_origin = 'unknown'
        state.install_due_at = now.toString()
        state.install_first_try = ''
        state.last_heartbeat_day = ''
        state.last_heartbeat_local_day = ''
      })
    )
      return
    this.stagedUpdate = null
    this.observationComplete = true
    this.installEnqueuedThisRun = this.queue.contains('install')
    this.installHeld = false
    this.installIDValue = id
    this.notify()
  }

  /** disable() deletes the queue and the install_id; no-ops until the next init. */
  disable(): void {
    if (!this.ready()) return
    this.disabled = true
    this.installIDValue = ''
    this.props = {}
    this.stagedUpdate = null
    this.observationComplete = false
    this.installEnqueuedThisRun = false
    this.initFlushAt = null
    this.trackFlushAt = null
    this.pending = false
    this.queue.delete()
    this.store.wipe()
    this.notify()
  }

  /**
   * A read and only a read: before `init` this creates nothing, loads nothing
   * and writes nothing, so C5's `dumpstate` leaves JELTO_STATE_DIR as empty as
   * it found it. After `init` it forces the bootstrap `init` already started,
   * which is what refhost's `<-ready` and Swift's `waitReady()` do.
   */
  exportState(): StateExport {
    if (this.started && !this.disabled) this.ensureBootstrapped()
    const state = this.store.get()
    const output: StateExport = {
      install_id: state.install_id,
      install_claimed: state.install_claimed,
      queue: { bytes: this.queue.byteCount, events: this.queue.exported() },
    }
    if (state.last_heartbeat_day !== '') output.last_heartbeat_day = state.last_heartbeat_day
    if (state.last_heartbeat_local_day !== '') output.last_heartbeat_local_day = state.last_heartbeat_local_day
    if (state.last_app_version !== '') output.last_app_version = state.last_app_version
    if (state.install_due_at !== '') output.install_due_at = state.install_due_at
    if (state.install_origin !== undefined) output.install_origin = state.install_origin
    if (state.install_first_try !== '') output.install_first_try = state.install_first_try
    if (Object.keys(state.install_props).length > 0) output.install_props = { ...state.install_props }
    if (state.backoff_step_ms !== 0) output.backoff_step_ms = state.backoff_step_ms
    if (state.backoff_next_at !== '') output.backoff_next_at = state.backoff_next_at
    if (state.stop_until !== '') output.stop_until = state.stop_until
    if (state.stop_probe_due) output.stop_probe_due = true
    return output
  }

  /** Conformance-only migration seam; absent from the customer Jelto interface. */
  legacyVersion(): boolean {
    if (!this.ready() || this.store.get().pending_update !== undefined) return false
    return this.store.commit((state) => {
      state.last_app_version = ''
    })
  }

  /**
   * Unpinned: really sleep. C7's "2 s ± 0.5 s", C8's schedule and C22's "<= 2 s"
   * are assertions on mockd's REAL arrival times and cannot be made in a frame
   * mockd cannot see.
   *
   * Pinned: settle, advance, settle. Both settles are load-bearing. Before,
   * because `init` is allowed to return before the pump has read the clock,
   * so advancing without settling first moves the clock out from under
   * bootstrap and anchors init's own 2 s flush late. After, because that is the
   * settle proper: the work that BECAME due at the new time has been dispatched
   * and answered.
   */
  async advance(millis: number): Promise<void> {
    const span = Number.isFinite(millis) ? Math.trunc(millis) : 0
    if (!this.clock.pinned) {
      await realSleep(Math.max(0, span))
      return
    }
    const deadline = Date.now() + SETTLE_BUDGET_MS
    if (!(await this.settle(deadline))) return
    this.clock.advance(BigInt(span))
    await this.settle(deadline)
  }

  /** The bounded, best-effort termination flush. Leaves no live handles. */
  async stop(): Promise<void> {
    if (!this.started) {
      this.closeTransport()
      return
    }
    if (!this.disabled) this.pending = true
    this.notify()

    const deadline = Date.now() + TERMINATION_BUDGET_MS
    while (this.queue.length > 0 && Date.now() < deadline && !this.sendingGated()) {
      await realSleep(5)
    }
    if (this.queue.length > 0) {
      this.log.log(`termination flush gave up with ${this.queue.length} events queued (best effort; the flush is bounded)`)
    }

    this.quit = true
    this.notify()
    for (const waiter of this.ackWaiters.splice(0)) waiter.resolve(true)
    // Abandon in-flight requests on exit rather than waiting out the five-second network timeout.
    if (this.pumpDone !== null) await raceTimeout(this.pumpDone, 2_000)
    this.closeTransport()
  }

  /**
   * The gate on every public call: false before `init` and after `disable()`,
   * and also false when spec/sdk-conformance.md §5's state directory could
   * not be resolved (`stateDirActive`) -- there is nowhere safe to persist to,
   * so the engine stays inactive rather than guessing a directory (C5's "no
   * file" bar applies here too: this must not fall back to writing somewhere
   * the caller never chose).
   */
  private ready(): boolean {
    if (!this.started) return false
    if (this.disabled) return false
    if (!this.stateDirActive) return false
    this.ensureBootstrapped()
    return !this.disabled
  }

  /** Idempotent, synchronous, and everything `init` would otherwise do inline. */
  private ensureBootstrapped(): void {
    if (this.booted || !this.started || this.disabled) return
    this.booted = true
    // Nothing to boot: no legal directory to touch (`ready()` already keeps
    // every public call inert). Setting `booted` regardless still lets the
    // pump's idle barrier ack immediately instead of parking for 30 s.
    if (!this.stateDirActive) return

    this.store.load()
    this.queue.load(this.store.get().pending_update?.id)
    this.installEnqueuedThisRun = this.queue.contains('install')
    this.installHeld = false
    this.platform = detectPlatform(this.env, this.log)
    const now = this.clock.now()
    this.observedAt = now
    this.observationComplete = false
    this.stagedUpdate = null

    this.store.update((state) => {
      if (!INSTALL_ID_SHAPE.test(state.install_id) || state.install_id === NIL_UUID) {
        state.install_id = uuidV4()
        state.install_origin = this.origin
      }
      // Persist the install schedule once so relaunch does not redraw its deadline (C4c).
      if (!state.install_claimed && state.install_due_at === '') {
        state.install_due_at = now.toString()
      }
    })

    const state = this.store.get()
    this.installIDValue = state.install_id
    this.props = { ...state.install_props }
    this.initFlushAt = now + BigInt(INIT_FLUSH_DELAY_MS) // the first flush timer's trigger
    this.observeAppVersion()

    this.dailyHeartbeat(now)
  }

  /**
   * Queues a heartbeat when the UTC day or the device's local day is a new one
   * (C3, C3b, C3c); true when it did. State written before the local day was
   * kept counts as today's, so an SDK update alone sends nothing.
   */
  private dailyHeartbeat(now: bigint): boolean {
    const state = this.store.get()
    const day = dayIndex(now).toString()
    const localDay = this.clock.localDayIndex(now)
    const known = state.last_heartbeat_local_day
    const owed = state.last_heartbeat_day !== day || (known !== '' && known !== localDay)
    if (!owed && known !== '') return false
    this.store.update((next) => {
      next.last_heartbeat_day = day
      next.last_heartbeat_local_day = localDay
    })
    if (owed) this.enqueue({ id: uuidV7(now), n: 'heartbeat', t: now.toString(), hb: true })
    return owed
  }

  private enqueue(event: QueuedEvent): void {
    if (event.metadata === undefined) event.metadata = this.eventMetadata()
    const dropped = this.queue.append(event)
    if (dropped > 0) {
      this.log.log(`queue cap reached: dropped ${dropped} oldest event(s) (spec/sdk-conformance.md C6)`)
    }
    this.notify()
  }

  private eventMetadata(): QueuedEvent['metadata'] {
    if (this.platform === null) return undefined
    const { av, os, osv, arch } = this.platform
    return { av, os, osv, arch, slug: this.slug, clientVersion: this.clientVersion }
  }

  /** Baseline and intent commit together; dispatch waits for durable queue handoff. */
  private observeAppVersion(): boolean {
    if (this.observationComplete) return true
    const pending = this.store.get().pending_update
    if (pending !== undefined) {
      if (!this.queue.recover(pending)) return false
      if (
        !this.store.commit((state) => {
          delete state.pending_update
        })
      )
        return false
    }
    const current = this.platform?.observedVersion
    const previous = this.store.get().last_app_version
    if (current === undefined || current === previous) {
      this.observationComplete = true
      return true
    }
    if (!knownAppVersion(previous)) {
      if (
        !this.store.commit((state) => {
          state.last_app_version = current
        })
      )
        return false
      this.observationComplete = true
      return true
    }
    this.stagedUpdate ??= {
      id: uuidV7(this.observedAt),
      n: 'app_updated',
      t: this.observedAt.toString(),
      props: { from_version: previous, to_version: current },
      metadata: { ...this.eventMetadata()!, av: current, installID: this.installIDValue },
    }
    const event = this.stagedUpdate
    if (
      !this.store.commit((state) => {
        state.last_app_version = current
        state.pending_update = event
      })
    )
      return false
    this.stagedUpdate = null
    return this.observeAppVersion()
  }

  private startPump(): void {
    if (this.pumpActive) return
    this.pumpActive = true
    this.pumpDone = this.pumpLoop().catch((error: unknown) => {
      // The SDK never throws into the host, so this is swallowed rather than
      // crashing it, but leave `pumpActive` clear (a wedged `true` here would
      // make every future `startPump` a permanent no-op) and say so exactly once.
      this.pumpActive = false
      this.log.log(`pump loop stopped unexpectedly: ${error instanceof Error ? error.message : String(error)}`)
    })
  }

  private async pumpLoop(): Promise<void> {
    for (;;) {
      if (this.quit) {
        this.pumpActive = false
        return
      }
      // Clear before reading the barrier and clock so a concurrent notify schedules a fresh observation.
      this.wakePending = false
      const barrier = this.idleWant
      const now = this.clock.now()
      const result = await this.step(now)
      if (result.acted) continue
      if (this.booted) this.ackBarrier(barrier)
      if (this.wakePending || this.quit) continue
      await this.park(result.next, now)
    }
  }

  private park(next: bigint | null, now: bigint): Promise<void> {
    return new Promise<void>((resolve) => {
      let timer: NodeJS.Timeout | null = null
      let done = false
      const finish = (): void => {
        if (done) return
        done = true
        this.wakeResolve = null
        if (timer !== null) clearTimeout(timer)
        resolve()
      }
      this.wakeResolve = finish
      if (!this.clock.pinned && next !== null) {
        timer = setTimeout(finish, Math.min(millisUntil(now, next), REAL_WAIT_CAP_MS))
        timer.unref()
      }
    })
  }

  private notify(): void {
    this.wakePending = true
    const wake = this.wakeResolve
    if (wake !== null) wake()
  }

  /** At most one due action, in this order, and the next deadline. */
  private async step(now: bigint): Promise<StepResult> {
    if (!this.started || this.disabled) return { next: null, acted: false }
    // Inactive per spec/wire-v1.md §1 (endpoint) or spec/sdk-conformance.md §5
    // (state directory): park forever rather than dispatch or persist anything.
    if (!this.stateDirActive || this.endpoint === null) return { next: null, acted: false }
    if (!this.observeAppVersion()) return { next: now + 1000n, acted: false }
    const state = this.store.get()

    // C3b, C3c: a running SDK sends each new day's heartbeat without another init,
    // or an app left open across midnight counts only on the days it was
    // launched. Queued ahead of the stop and retry gates, which govern sending;
    // sent like the install, so a pending two-second initial flush still
    // carries it (C7). An empty day (after reset) differs from today, so a
    // rotated identity heartbeats too.
    if (this.booted && this.dailyHeartbeat(now)) {
      if (this.initFlushAt === null) this.pending = true
      return { next: null, acted: true }
    }

    const firstTry = parseInstant(state.install_first_try)
    if (!state.install_claimed && firstTry !== null && now >= firstTry + BigInt(INSTALL_CLAIM_AFTER_MS)) {
      this.store.update((next) => {
        next.install_claimed = true
      })
      this.log.log('install claimed after 30 days of attempts without a 202 (spec/sdk-conformance.md C4b)')
      return { next: null, acted: true }
    }

    // A queued install is already the retry; never enqueue a second copy (C4b).
    const dueAt = parseInstant(state.install_due_at)
    if (
      !state.install_claimed &&
      !this.installEnqueuedThisRun &&
      dueAt !== null &&
      now >= dueAt &&
      !this.queue.contains('install')
    ) {
      this.store.update((next) => {
        if (next.install_first_try === '') next.install_first_try = now.toString()
      })
      this.installEnqueuedThisRun = true
      this.enqueue({
        id: uuidV7(now),
        n: 'install',
        t: now.toString(),
        ...(state.install_origin === undefined ? {} : { props: { install_origin: state.install_origin } }),
      })
      // Queue immediately while preserving the two-second initial flush (C7).
      if (this.initFlushAt === null) this.pending = true
      return { next: null, acted: true }
    }

    const stopUntil = parseInstant(state.stop_until)
    if (stopUntil !== null && now < stopUntil) return { next: this.nextDeadline(now), acted: false }
    if (stopUntil !== null) {
      this.store.update((next) => {
        next.stop_until = ''
      })
      this.log.log('kill switch elapsed (spec/wire-v1.md §8)')
      return { next: null, acted: true }
    }

    // The retry gate also governs failed stop probes.
    const retryAt = parseInstant(state.backoff_next_at)
    if (retryAt !== null && now < retryAt) return { next: this.nextDeadline(now), acted: false }

    // After a stop, send one heartbeat alone and await its response before draining the queue (wire §8).
    if (state.stop_probe_due) {
      await this.sendProbe(now)
      return { next: null, acted: true }
    }

    if (this.initFlushAt !== null && now >= this.initFlushAt) {
      this.initFlushAt = null
      this.pending = true
    }
    if (this.trackFlushAt !== null && now >= this.trackFlushAt) {
      this.trackFlushAt = null
      this.pending = true
    }

    if (this.pending && this.queue.length > 0) {
      await this.sendBatch(now)
      return { next: null, acted: true }
    }
    if (this.pending) this.pending = false
    return { next: this.nextDeadline(now), acted: false }
  }

  /** The earliest instant STRICTLY AFTER `now` that the pump has to wake for. */
  private nextDeadline(now: bigint): bigint | null {
    const state = this.store.get()
    const candidates: Array<bigint | null> = [
      this.initFlushAt,
      this.trackFlushAt,
      parseInstant(state.backoff_next_at),
      parseInstant(state.stop_until),
      (dayIndex(now) + 1n) * MS_PER_DAY, // C3b: the next UTC midnight
      this.clock.nextLocalMidnight(now), // C3c
    ]
    if (!state.install_claimed) {
      if (!this.installEnqueuedThisRun) candidates.push(parseInstant(state.install_due_at))
      const firstTry = parseInstant(state.install_first_try)
      if (firstTry !== null) candidates.push(firstTry + BigInt(INSTALL_CLAIM_AFTER_MS))
    }
    let best: bigint | null = null
    for (const candidate of candidates) {
      if (candidate === null || candidate <= now) continue
      if (best === null || candidate < best) best = candidate
    }
    return best
  }

  private sendingGated(): boolean {
    const state = this.store.get()
    const now = this.clock.now()
    const stopUntil = parseInstant(state.stop_until)
    if (stopUntil !== null && now < stopUntil) return true
    const retryAt = parseInstant(state.backoff_next_at)
    return retryAt !== null && now < retryAt
  }

  private encodeContext(): EncodeContext | null {
    const platform = this.platform
    if (platform === null) return null // no legal §5.2 os/arch: nothing may be sent
    return {
      installID: this.installIDValue,
      av: platform.av,
      os: platform.os,
      osv: platform.osv,
      arch: platform.arch,
      slug: this.slug,
      clientVersion: this.clientVersion,
      installProps: this.props,
    }
  }

  /**
   * `step` never reaches `sendBatch`/`sendProbe` while `this.endpoint` is
   * `null` (spec/wire-v1.md §1's inactive engine), so this fallback is
   * defensive rather than load-bearing.
   */
  private connection(): Transport {
    if (this.transport === null) this.transport = new Transport(this.endpoint ?? '', this.mock, this.log)
    return this.transport
  }

  private closeTransport(): void {
    this.transport?.close()
  }

  private async sendBatch(now: bigint): Promise<void> {
    void now
    const ctx = this.encodeContext()
    if (ctx === null) return
    const queued = this.queue.head(MAX_EVENTS_PER_REQUEST)
    const rendered: string[] = []
    for (const event of queued) {
      const encoded = encodeEvent(event, ctx)
      if (encoded === null) break // keep `used` a true PREFIX of the queue
      rendered.push(encoded)
    }
    if (rendered.length === 0) {
      this.queue.remove(1)
      return
    }
    const { body, used } = buildEnvelope(this.key, rendered)
    if (used === 0) {
      this.queue.remove(1)
      return
    }

    this.log.payload(body) // printed BEFORE it is sent (C17)
    const outcome = await this.connection().post(body)
    // Measure Retry-After from response arrival, not request start.
    const answeredAt = this.clock.now()
    if (this.disabled || this.installIDValue !== ctx.installID) return

    if (outcome.retryable) {
      this.applyBackoff(answeredAt, outcome)
      return
    }
    if (outcome.status === 202) {
      const stopped = this.applyAccepted(answeredAt, outcome, false)
      const settled = new Set(queued.slice(0, used).map((event) => event.id))
      queued.slice(0, used).forEach((event, i) => {
        if (event.n !== 'install') return
        // Nothing was stored, and the same event is accepted once the stop ends (wire §6, C4e).
        this.installHeld = stopped.has(i)
        if (this.installHeld) {
          settled.delete(event.id)
          this.log.log('install kept: the server is stopped (spec/wire-v1.md §6)')
          return
        }
        this.store.update((state) => {
          state.install_claimed = true
        })
      })
      this.queue.removeIDs(settled)
      this.clearBackoff()
      this.pending = this.morePending()
      return
    }
    this.finalRefusal(outcome)
    this.queue.removeIDs(new Set(queued.slice(0, used).map((event) => event.id)))
    this.clearBackoff()
    this.pending = this.morePending()
  }

  /**
   * Whether the queue holds something that may be sent now. An install the
   * server just answered `stopped` does not ask for a request of its own: it
   * waits for the probe, or for a batch something else causes (C4e).
   */
  private morePending(): boolean {
    const held = this.installHeld && this.queue.contains('install') ? 1 : 0
    return this.queue.length > held
  }

  /** wire §8's single-heartbeat re-check. Never enters the queue. */
  private async sendProbe(now: bigint): Promise<void> {
    const ctx = this.encodeContext()
    if (ctx === null) {
      this.store.update((state) => {
        state.stop_probe_due = false
      })
      return
    }
    const probe: QueuedEvent = { id: uuidV7(now), n: 'heartbeat', t: now.toString(), hb: true }
    const encoded = encodeEvent(probe, ctx)
    if (encoded === null) {
      this.store.update((state) => {
        state.stop_probe_due = false
      })
      return
    }
    const { body, used } = buildEnvelope(this.key, [encoded])
    if (used !== 1) {
      this.store.update((state) => {
        state.stop_probe_due = false
      })
      return
    }

    this.log.payload(body)
    const outcome = await this.connection().post(body)
    const answeredAt = this.clock.now()
    if (this.disabled || this.installIDValue !== ctx.installID) return

    if (outcome.retryable) {
      // `stop_probe_due` stays true; the retry gate delays it.
      this.applyBackoff(answeredAt, outcome)
      return
    }
    if (outcome.status === 202) {
      this.installHeld = this.applyAccepted(answeredAt, outcome, true).has(0)
      if (!this.installHeld && this.morePending()) this.pending = true
      this.clearBackoff()
      // Only clear the probe when the switch did not come straight back on: an
      // `until` in the response re-arms it and the next lift owes another probe.
      if (this.store.get().stop_until === '') {
        this.store.update((state) => {
          state.stop_probe_due = false
        })
      }
      return
    }
    this.finalRefusal(outcome)
    this.clearBackoff()
    this.store.update((state) => {
      state.stop_probe_due = false
    })
  }

  /**
   * A 202 body: wire §6's `rejected`, wire §8's `stop`. Returns the indexes of
   * the batch's events the server rejected `stopped`.
   */
  private applyAccepted(answeredAt: bigint, outcome: Outcome, probe: boolean): Set<number> {
    const stopped = new Set<number>()
    const parsed = parseResponse(outcome.body)
    if (parsed === null) {
      // A malformed 202 body does not undo envelope acceptance (C10).
      this.log.log('202 with a body that is not JSON')
      return stopped
    }
    for (const rejection of parsed.rejected) {
      if (rejection.reason === 'stopped') stopped.add(rejection.i)
      const suffix = rejection.field === '' ? '' : ` (${rejection.field})`
      this.log.log(`event ${rejection.i} rejected: ${rejection.reason}${suffix} (spec/wire-v1.md §6)`)
    }
    const stop = parsed.stop
    if (stop === null) return stopped
    // wire §8: `scope` is app or web. C16b: an app SDK ignores a web-scoped stop.
    if (stop.scope === 'web') {
      this.log.log('ignoring a stop scoped to web (spec/wire-v1.md §8; this client is s=app)')
      return stopped
    }
    if (stop.untilSeconds === null) {
      this.log.log(`ignoring a stop whose \`until\` is not whole seconds: ${Debug.display(stop.untilText)}`)
      return stopped
    }
    // wire §8 sends `until` in SECONDS; §3.2 exports `stop_until` in ms.
    let untilMS = stop.untilSeconds * 1000n
    if (untilMS < answeredAt) {
      // An expired stop still requires the first post-expiry probe. C16 checks this
      // diagnostic to verify that its host and mock clocks are aligned.
      this.log.log(`stop until ${untilMS.toString()} is already past (now ${answeredAt.toString()})`)
      // The probe itself was that request; owing another would never end.
      if (probe) return stopped
    }
    // wire §8 (rev 0.26): park for at most 30 days from receipt. A longer switch
    // is honoured as exactly that and re-read by the probe, so one forged, stale
    // or mistaken answer cannot silence an install for years.
    const bound = answeredAt + STOP_MAX_PARK_MS
    if (untilMS > bound) {
      this.log.log(
        `stop until ${untilMS.toString()} exceeds 30 days from receipt and is bounded to ${bound.toString()} (spec/wire-v1.md §8)`,
      )
      untilMS = bound
    }
    this.store.update((state) => {
      state.stop_until = untilMS.toString()
      state.stop_probe_due = true
    })
    this.log.log(`kill switch: no request until ${untilMS.toString()} ms, scope ${stop.scope} (spec/wire-v1.md §8)`)
    return stopped
  }

  private finalRefusal(outcome: Outcome): void {
    const parsed = parseResponse(outcome.body)
    const suffix = parsed !== null && parsed.error !== '' ? ` ${parsed.error}` : ''
    this.log.log(`batch dropped: status=${outcome.status}${suffix} -- final, not retried (spec/wire-v1.md §2a)`)
  }

  private applyBackoff(answeredAt: bigint, outcome: Outcome): void {
    if (outcome.error !== null) {
      this.log.log(`request failed: ${outcome.error} (network error, retryable per spec/wire-v1.md §2a)`)
    }
    const note = headerNote(outcome.retryAfter)
    if (note !== null) this.log.log(note)

    const before = this.store.get().backoff_step_ms
    const jitter = JITTER_LOW + (JITTER_HIGH - JITTER_LOW) * Math.random()
    const result = nextBackoff(before, outcome.retryAfter, answeredAt, jitter)
    let refusals = 0
    this.store.update((state) => {
      state.backoff_step_ms = Math.min(result.nextStepMS, BACKOFF_CEILING_MS)
      state.backoff_next_at = result.deadline.toString()
      state.backoff_failures += 1
      refusals = state.backoff_failures
    })
    this.log.log(
      `retry in ${result.waitMS} ms (${result.source} governs; step was ${result.governingStepMS} ms, refusal ${refusals}) status=${outcome.status}`,
    )
  }

  private clearBackoff(): void {
    const state = this.store.get()
    if (state.backoff_step_ms === 0 && state.backoff_next_at === '' && state.backoff_failures === 0) return
    this.store.update((next) => {
      next.backoff_step_ms = 0
      next.backoff_next_at = ''
      next.backoff_failures = 0
    })
  }

  // Acknowledge barriers only after observing the advanced clock and finding no due work,
  // including completion of in-flight requests. Quiet polling cannot prove the pump ran.

  private openBarrier(): number {
    this.idleWant += 1
    const seq = this.idleWant
    this.notify()
    return seq
  }

  private ackBarrier(seq: number): void {
    if (seq <= this.idleAck) return
    this.idleAck = seq
    const pending = this.ackWaiters
    this.ackWaiters = []
    for (const waiter of pending) {
      if (this.idleAck >= waiter.seq) waiter.resolve(true)
      else this.ackWaiters.push(waiter)
    }
  }

  private awaitBarrier(seq: number, budgetMS: number): Promise<boolean> {
    if (!this.started || this.quit || this.idleAck >= seq) return Promise.resolve(true)
    return new Promise<boolean>((resolve) => {
      let settled = false
      const waiter: AckWaiter = {
        seq,
        resolve: (value: boolean): void => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          const at = this.ackWaiters.indexOf(waiter)
          if (at >= 0) this.ackWaiters.splice(at, 1)
          resolve(value)
        },
      }
      const timer = setTimeout(() => waiter.resolve(false), Math.max(0, budgetMS))
      this.ackWaiters.push(waiter)
    })
  }

  private async settle(deadlineReal: number): Promise<boolean> {
    if (!this.started || this.quit) return true
    const seq = this.openBarrier()
    if (await this.awaitBarrier(seq, deadlineReal - Date.now())) return true
    // Report a wedged pinned-clock scenario even when SDK debug logging is disabled.
    this.stderr.write('jelto: sleep did not settle within 30 s of real time\n')
    return false
  }
}

function sameProps(a: Record<string, string>, b: Record<string, string>): boolean {
  const keys = Object.keys(a)
  if (keys.length !== Object.keys(b).length) return false
  return keys.every((key) => a[key] === b[key])
}

function realSleep(millis: number): Promise<void> {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, millis)
  })
}

function raceTimeout(promise: Promise<void>, millis: number): Promise<void> {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, millis)
    timer.unref()
    void promise.then(
      () => {
        clearTimeout(timer)
        resolve()
      },
      () => {
        clearTimeout(timer)
        resolve()
      },
    )
  })
}

export { Clock, Debug }

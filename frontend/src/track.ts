/**
 * The trace, from this end.
 *
 * The server can see everything it was asked to do and nothing about the doing
 * of it. From here, a paper opened at 14:02 and closed at 14:51 looks like two
 * GETs forty-nine minutes apart; whether those were forty-nine minutes of
 * reading or a tab left open over lunch is not a detail, it is the entire
 * difference between a number worth acting on and a number that will quietly
 * mislead every decision made from it.
 *
 * So this module's real job is not "send events". It is to be honest about
 * attention. Three rules do that work:
 *
 *   1. A hidden tab accrues nothing. Not reduced — nothing.
 *   2. Sixty seconds without a keystroke, a pointer move, a scroll or a wheel
 *      tick and the clock stops until something happens again. Reading a dense
 *      page without touching anything for a minute is rare; leaving the room
 *      is not.
 *   3. Time is attributed to what was on screen when it was spent, not to
 *      wherever you happened to end up. Turning a page banks the slice that
 *      belongs to the page you were on and starts a fresh one.
 *
 * Everything is best-effort. A failed flush drops events; it never throws into
 * a render, and it never blocks a navigation.
 */

import type { TrackCtx, Verb } from './types'

const ENDPOINT = '/api/events'

/** One tab is one sitting. `sessionStorage` is scoped to exactly that — it
 *  survives a reload, and a second window is a second session, which is the
 *  right answer both times. */
const SESSION_KEY = 'wb.trace.session'

const sessionId = ((): string => {
  try {
    const held = sessionStorage.getItem(SESSION_KEY)
    if (held) return held
    const minted = `ses_${Math.random().toString(36).slice(2, 8)}${Date.now().toString(36).slice(-4)}`
    sessionStorage.setItem(SESSION_KEY, minted)
    return minted
  } catch {
    return `ses_${Math.random().toString(36).slice(2, 10)}`
  }
})()

/* ------------------------------------------------------------------------ */
/* the queue                                                                  */

interface Wire extends TrackCtx {
  at: string
  session_id: string
  verb: Verb
  ms?: number
  n?: number
}

let queue: Wire[] = []
let flushTimer: number | null = null

/** Long enough that a burst of page turns is one request, short enough that
 *  the activity page shows what you did a moment ago. */
const FLUSH_MS = 6000

/** A tab that has been open all day should not be able to grow an unbounded
 *  backlog if the API is down. Oldest go first: recent activity is the part
 *  worth keeping. */
const MAX_QUEUED = 500

function schedule() {
  if (flushTimer !== null) return
  flushTimer = window.setTimeout(() => {
    flushTimer = null
    void flush()
  }, FLUSH_MS)
}

async function flush(beacon = false): Promise<void> {
  if (queue.length === 0) return
  const batch = queue
  queue = []
  const body = JSON.stringify({ events: batch })

  // On the way out there is no time for a fetch and no one left to await it.
  if (beacon && navigator.sendBeacon?.(ENDPOINT, new Blob([body], { type: 'application/json' }))) {
    return
  }
  try {
    await fetch(ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
      keepalive: true,
    })
  } catch {
    // Put them back, newest kept, and let the next flush try again.
    queue = [...batch, ...queue].slice(-MAX_QUEUED)
  }
}

/** Record one thing that happened. */
export function track(verb: Verb, ctx: TrackCtx = {}, ms = 0, n = 0): void {
  queue.push({
    ...ctx,
    at: new Date().toISOString(),
    session_id: sessionId,
    verb,
    ...(ms ? { ms: Math.round(ms) } : {}),
    ...(n ? { n } : {}),
  })
  if (queue.length > MAX_QUEUED) queue = queue.slice(-MAX_QUEUED)
  schedule()
}

/* ------------------------------------------------------------------------ */
/* the clock                                                                  */

/** No sign of life for this long and the clock stops. */
const IDLE_MS = 60_000

/** A slice shorter than this is noise — a page scrolled past on the way
 *  somewhere else. Dropping them keeps the per-page record readable. */
const MIN_SLICE_MS = 1200

let active = true
let lastSeen = Date.now()
let accrued = 0
let since = Date.now()

/** What the accruing time is currently *for*. */
let subject: { verb: Verb; ctx: TrackCtx } | null = null

const awake = () => !document.hidden && Date.now() - lastSeen < IDLE_MS

/** Bank whatever has been earned so far without ending the stretch. */
function accrue() {
  const now = Date.now()
  if (active) accrued += now - since
  since = now
}

function setActive(next: boolean) {
  if (next === active) return
  accrue()
  active = next
  since = Date.now()
}

/** Close the current subject, emitting what it earned. */
function bank() {
  accrue()
  if (subject && accrued >= MIN_SLICE_MS) {
    track(subject.verb, subject.ctx, accrued)
  }
  accrued = 0
  since = Date.now()
}

/**
 * Start attributing time to something, closing whatever came before.
 *
 * The same call covers "opened a paper" and "turned to page 9": both mean the
 * slice that was accruing is finished and a new one begins. Callers do not
 * have to know which of the two they are doing.
 */
export function attend(verb: Verb, ctx: TrackCtx): void {
  bank()
  subject = { verb, ctx }
  active = awake()
  since = Date.now()
}

/** Stop attributing time to anything — left the reader, closed the view. */
export function release(): void {
  bank()
  subject = null
}

/* ------------------------------------------------------------------------ */
/* wiring                                                                     */

let started = false

/** Called once, from the shell. */
export function startTracking(): void {
  if (started) return
  started = true

  const stir = () => {
    lastSeen = Date.now()
    if (!active && !document.hidden) setActive(true)
  }
  for (const ev of ['pointerdown', 'pointermove', 'keydown', 'wheel', 'scroll'] as const) {
    window.addEventListener(ev, stir, { passive: true, capture: true })
  }

  // A minute of silence has to stop the clock even though, by definition,
  // nothing is happening to notice it. So: a slow tick that only ever asks
  // whether the answer has changed.
  window.setInterval(() => setActive(awake()), 5000)

  document.addEventListener('visibilitychange', () => {
    setActive(awake())
    // A tab going away might be a tab that never comes back. Bank and send.
    if (document.hidden) {
      accrue()
      void flush()
    }
  })

  // `pagehide` fires where `beforeunload` is unreliable (mobile, bfcache) and
  // is the last moment anything can be sent.
  window.addEventListener('pagehide', () => {
    bank()
    void flush(true)
  })
}

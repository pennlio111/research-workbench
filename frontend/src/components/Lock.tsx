/**
 * The door, and the screen in front of it.
 *
 * This exists because of one change: the workbench can now be reached from
 * another device. On loopback it was never needed and it is still never shown
 * — `authed` comes back true for a request the server can see is its own — so
 * nothing about working at the machine itself changes.
 *
 * The gate is deliberately in front of the router rather than inside it. A
 * locked workbench that mounts the app first would spend its first second
 * firing a dozen requests that all fail, and land the reader on a dashboard
 * full of empty panels with a lock somewhere on top of it.
 */

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { api, ApiError, whenLocked } from '../api'
import { useStore } from '../store'

/** The rail's mark, at the size a door deserves. */
function Mark() {
  return (
    <svg className="lock-mark" viewBox="0 0 20 20" fill="none" aria-hidden>
      <path d="M10 3v4M10 7L5.5 11M10 7l4.5 4M5.5 11v3M14.5 11v3" stroke="var(--ink-500)" strokeWidth="1.2" />
      <circle cx="10" cy="3" r="1.7" fill="var(--paper-faint)" />
      <circle cx="5.5" cy="11" r="1.7" fill="var(--hl-red)" opacity="0.7" />
      <circle cx="14.5" cy="11" r="1.7" fill="var(--hl-cyan)" />
      <circle cx="14.5" cy="16" r="1.7" fill="var(--hl-cyan)" />
      <path d="M14.5 14v0.5" stroke="var(--hl-cyan)" strokeWidth="1.2" />
    </svg>
  )
}

type Phase = 'checking' | 'locked' | 'open'

export default function Gate({ children }: { children: ReactNode }) {
  const [phase, setPhase] = useState<Phase>('checking')
  /** True once the app has been shown, which is what tells an unlock whether
   *  it is opening the app or resuming one already on screen. */
  const wasOpen = useRef(false)

  useEffect(() => {
    let alive = true
    api
      .authStatus()
      .then((s) => alive && setPhase(s.authed ? 'open' : 'locked'))
      // Unreachable is not locked. Let the app mount and show its own outage
      // banner rather than accusing the reader of not being signed in.
      .catch(() => alive && setPhase('open'))
    return () => {
      alive = false
    }
  }, [])

  useEffect(() => {
    whenLocked(() => setPhase('locked'))
    return () => whenLocked(null)
  }, [])

  useEffect(() => {
    if (phase === 'open') wasOpen.current = true
  }, [phase])

  const opened = useCallback(() => {
    setPhase('open')
    // A session that expired mid-use left every panel behind it holding
    // whatever it managed to load before the door shut. Refill them.
    if (wasOpen.current) void useStore.getState().boot()
  }, [])

  if (phase === 'checking') return <div className="lock-wait" aria-busy />
  if (phase === 'locked') return <Lock onOpen={opened} />
  return <>{children}</>
}

function Lock({ onOpen }: { onOpen: () => void }) {
  const [passcode, setPasscode] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const field = useRef<HTMLInputElement>(null)

  useEffect(() => {
    // Not on a touch device: focusing throws the on-screen keyboard up over
    // half the screen before the reader has decided to type anything.
    if (window.matchMedia?.('(hover: hover)').matches) field.current?.focus()
  }, [])

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (busy || !passcode) return
    setBusy(true)
    setError('')
    try {
      await api.unlock(passcode)
      setPasscode('')
      onOpen()
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'could not reach the workbench')
      setPasscode('')
      field.current?.focus()
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="lock">
      <form className="lock-card" onSubmit={submit}>
        <Mark />
        <h1 className="lock-title">Research Workbench</h1>
        <p className="lock-sub">Locked, because this one is not the machine it runs on.</p>

        <input
          ref={field}
          className="input lock-input"
          type="password"
          name="password"
          value={passcode}
          onChange={(e) => {
            setPasscode(e.target.value)
            if (error) setError('')
          }}
          placeholder="passcode"
          // So the iPad offers to remember it, and never has to be told twice.
          autoComplete="current-password"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          enterKeyHint="go"
          aria-label="Passcode"
          aria-invalid={Boolean(error)}
          disabled={busy}
        />

        <button className="btn primary lock-go" type="submit" disabled={busy || !passcode}>
          {busy ? <span className="spin" /> : 'Unlock'}
        </button>

        <p className={`lock-msg${error ? ' bad' : ''}`} role="status">
          {error || (
            <>
              Set or changed at the workbench itself, with <code className="mono">make passcode</code>.
            </>
          )}
        </p>
      </form>
    </div>
  )
}

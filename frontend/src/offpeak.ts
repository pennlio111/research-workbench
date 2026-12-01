/**
 * Peak or off-peak: asked when you start costly work during DeepSeek's peak
 * hours (weekdays 01–04 and 06–10 UTC, at double the price).
 *
 * `whenToRun()` resolves at once when it is off-peak, when the provider does
 * not charge by the hour, or when you have said what you always want;
 * otherwise it puts up a small question — run now, or wait for off-peak — and
 * resolves with the answer (null for "never mind").
 */

import { useSyncExternalStore } from 'react'
import { api } from './api'

export type When = 'now' | 'offpeak'
export type PeakPref = 'ask' | When
const PREF = 'workbench.peak'

export const peakPref = (): PeakPref => (localStorage.getItem(PREF) as PeakPref) || 'ask'
export const setPeakPref = (p: PeakPref) => localStorage.setItem(PREF, p)

export interface PeakQuestion {
  what: string
  until: string
  answer: (w: When | null, remember?: boolean) => void
}

let current: PeakQuestion | null = null
const subs = new Set<() => void>()
const emit = () => subs.forEach((f) => f())

export function usePeakQuestion(): PeakQuestion | null {
  return useSyncExternalStore((f) => (subs.add(f), () => subs.delete(f)), () => current)
}

export async function whenToRun(what: string): Promise<When | null> {
  const st = await api.offpeak().catch(() => null)
  if (!st || !st.peak || !st.priced) return 'now'
  const pref = peakPref()
  if (pref !== 'ask') return pref
  return new Promise((resolve) => {
    current = {
      what,
      until: st.offpeak_at,
      answer: (w, remember) => {
        if (w && remember) setPeakPref(w)
        current = null
        emit()
        resolve(w)
      },
    }
    emit()
  })
}

export { clockAt } from './components/time'

import { useState } from 'react'

/**
 * What kind of work a project is. A label — shown on the project and given to
 * the model as context — so besides the usual kinds any word of yours will do.
 */
export const KINDS: { key: string; label: string }[] = [
  { key: 'research', label: 'Research' },
  { key: 'engineering', label: 'Engineering / development' },
  { key: 'mixed', label: 'Research + engineering' },
  { key: 'reading', label: 'Reading' },
]

/** The kind as a person reads it: a known kind by its name, else your word. */
export const kindLabel = (kind: string) =>
  KINDS.find((k) => k.key === kind)?.label ?? (kind === 'dev' ? 'Engineering / development' : kind)

const SHORT: Record<string, string> = {
  research: 'research', engineering: 'engineering', dev: 'engineering', mixed: 'research + eng', reading: 'reading',
}
/** The kind on a chip: a word or two. */
export const kindChip = (kind: string) => SHORT[kind] ?? kind

/** The kind picker: the usual kinds, or "Other…" and a word of your own. */
export function KindPicker({ value, onChange, className = 'select' }: {
  value: string
  onChange: (kind: string) => void
  className?: string
}) {
  const known = KINDS.some((k) => k.key === value)
  const [other, setOther] = useState(!known && value !== '')
  return (
    <div className="hstack" style={{ gap: 8 }}>
      <select className={className} style={{ maxWidth: 240 }} value={other ? '__other' : value}
        onChange={(e) => {
          if (e.target.value === '__other') { setOther(true); onChange('') }
          else { setOther(false); onChange(e.target.value) }
        }}>
        {KINDS.map((k) => <option key={k.key} value={k.key}>{k.label}</option>)}
        <option value="__other">Other…</option>
      </select>
      {other && (
        <input className="input" style={{ maxWidth: 200 }} autoFocus value={value} placeholder="e.g. writing, teaching"
          onChange={(e) => onChange(e.target.value)} />
      )}
    </div>
  )
}

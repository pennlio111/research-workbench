import { useRef } from 'react'
import { useStore } from '../store'

/**
 * A markdown document, written here or imported from a file: a textarea with
 * an "Import .md…" button. Importing fills the box, which stays editable —
 * a file is a starting point, not a lock.
 */
export function MdField({ value, onChange, placeholder, rows = 8 }: {
  value: string
  onChange: (text: string) => void
  placeholder?: string
  rows?: number
}) {
  const file = useRef<HTMLInputElement>(null)
  const take = async (f: File | undefined) => {
    if (!f) return
    if (f.size > 400_000) {
      useStore.getState().toast('That file is too large for a README or roadmap', 'err')
      return
    }
    onChange(await f.text())
  }
  return (
    <div className="mdfield">
      <textarea className="textarea mono mdfield-text" rows={rows} value={value} placeholder={placeholder}
        onChange={(e) => onChange(e.target.value)}
        onDragOver={(e) => e.preventDefault()}
        onDrop={(e) => { e.preventDefault(); void take(e.dataTransfer.files[0]) }} />
      <div className="mdfield-bar">
        <button type="button" className="btn tiny" onClick={() => file.current?.click()}>Import .md…</button>
        <span className="tiny faint">or drop a file on the box</span>
        {value && <button type="button" className="btn ghost tiny" onClick={() => onChange('')}>clear</button>}
        <input ref={file} type="file" accept=".md,.markdown,.txt,text/markdown,text/plain" hidden
          onChange={(e) => { void take(e.target.files?.[0]); e.target.value = '' }} />
      </div>
    </div>
  )
}

/** How many roadmap steps a markdown roadmap makes — the server's rule
 *  (services/roadmap_md.py): its headings, minus a lone top title, else its
 *  top-level list items. */
export function roadmapCount(md: string): number {
  const lines = md.split('\n')
  let heads = lines.map((l) => /^(#{1,6})\s+\S/.exec(l)?.[1].length ?? 0).filter(Boolean)
  if (heads.length > 1 && heads[0] === 1 && heads.filter((h) => h === 1).length === 1) heads = heads.slice(1)
  const n = heads.length || lines.filter((l) => /^(?:[-*+]|\d+[.)])\s+\S/.test(l)).length
  return Math.min(n, 40)
}

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent as RPointerEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { Markdown } from './ui'
import { block, continueList, imagesIn, indent, linePrefix, measure, putImages, replace, toggleCheck, wrap } from './noteEditing'
import { useStore } from '../store'

/* Small prefs, read and written defensively: private mode throws. */
const pref = (k: string) => {
  try {
    return localStorage.getItem(k)
  } catch {
    return null
  }
}
const setPref = (k: string, v: string | null) => {
  try {
    if (v === null) localStorage.removeItem(k)
    else localStorage.setItem(k, v)
  } catch {
    /* private mode */
  }
}

/**
 * A note being written is kept on this device as it is typed, so closing the
 * panel, switching tab or reloading never costs a half-written note. Saving or
 * discarding it drops the copy.
 */
const DRAFTS = 'workbench.notedraft.'
export const keptDraft = (key: string) => pref(DRAFTS + key) ?? ''

/**
 * The reader's own note, written on something that reads as paper.
 *
 * Everything else in this panel is read; this is the one thing written, and a
 * default textarea says "form field" when it should say "notebook" — a hard
 * box, a grey fill and a resize grip around words that are meant to be the
 * reader's own. So the box goes: the sheet is the ground, the type is the serif
 * the rest of the literature is set in, and the only chrome is a margin rule
 * down the left and a line of controls under it.
 *
 * The panel is 400px wide, which is enough for a thought and not for a page of
 * them. ⤢ lifts the same note into a window of its own — large, movable,
 * resizable, with a formatting bar, highlighter pens and the rendered note
 * beside the text — and ⤡ puts it back. It is one note either way: the draft,
 * the page it points at and the save are shared.
 *
 * Notes are markdown — that is how they are stored and how they are read back
 * everywhere else. Math is `$…$` and `$$…$$`; `==text==` is a highlighter
 * stroke. Lists, checklists and quotes carry on when Enter is pressed, Tab
 * indents, and ⌘B ⌘I ⌘K ⌘E ⇧⌘X format the selection.
 */
export function NotePad({
  draft,
  onDraft,
  onSave,
  onCancel,
  saveLabel = 'Save note',
  anchor = 0,
  onAnchor,
  here = 0,
  draftKey,
  startPopped,
}: {
  draft: string
  onDraft: (v: string) => void
  onSave: () => void
  onCancel: () => void
  /** The pad also edits notes that already exist, where "Save note" would be
   *  describing the wrong act. */
  saveLabel?: string
  /**
   * The page this note points at, 1-based; 0 for a note about the paper as a
   * whole. A note written while reading is nearly always about the passage in
   * front of you, so the page comes along by default and is shown.
   */
  anchor?: number
  /** Absent where there is no page to point at — the library inspector. */
  onAnchor?: (page: number) => void
  /** The page being read right now. */
  here?: number
  /** Where the draft is kept as it is typed; see `keptDraft`. */
  draftKey?: string
  /** Open straight into the note window rather than in the panel. */
  startPopped?: boolean
}) {
  const sheet = useRef<HTMLTextAreaElement>(null)
  const [reading, setReading] = useState(false)
  const [popped, setPopped] = useState(() => startPopped ?? pref('workbench.notepad.popped') === 'on')
  const [discarding, setDiscarding] = useState(false)

  const pop = (v: boolean) => {
    setPopped(v)
    setPref('workbench.notepad.popped', v ? 'on' : 'off')
  }

  const write = (v: string) => {
    onDraft(v)
    if (draftKey) setPref(DRAFTS + draftKey, v.trim() ? v : null)
    setDiscarding(false)
  }

  useLayoutEffect(() => {
    const el = sheet.current
    if (!el || reading || popped) return
    el.style.height = 'auto'
    el.style.height = `${Math.max(el.scrollHeight, 132)}px`
  }, [draft, reading, popped])

  // "Discard?" asks once and then forgets it asked.
  useEffect(() => {
    if (!discarding) return
    const t = window.setTimeout(() => setDiscarding(false), 3000)
    return () => window.clearTimeout(t)
  }, [discarding])

  const cancel = () => {
    if (draft.trim() && !discarding) return setDiscarding(true)
    onCancel()
  }

  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    // Typing through an IME: Enter picks the characters and is not ours.
    if (e.nativeEvent.isComposing || e.keyCode === 229) return
    const el = e.currentTarget
    const cmd = e.metaKey || e.ctrlKey
    const k = e.key.toLowerCase()
    const done = () => e.preventDefault()
    if (cmd && (e.key === 'Enter' || k === 's')) {
      done()
      onSave()
    } else if (e.key === 'Escape') {
      done()
      // Never throws away writing: out of the window it docks, in the panel it
      // closes only an empty pad.
      if (popped) pop(false)
      else if (!draft.trim()) onCancel()
    } else if (cmd && !e.shiftKey && k === 'b') {
      done()
      wrap(el, '**', '**', 'bold')
    } else if (cmd && !e.shiftKey && k === 'i') {
      done()
      wrap(el, '_', '_', 'italic')
    } else if (cmd && !e.shiftKey && k === 'e') {
      done()
      wrap(el, '`', '`', 'code')
    } else if (cmd && !e.shiftKey && k === 'k') {
      done()
      link(el)
    } else if (cmd && e.shiftKey && k === 'x') {
      done()
      wrap(el, '~~', '~~', 'struck')
    } else if (cmd && k === 'l' && e.shiftKey) {
      done()
      toggleCheck(el)
    } else if (e.key === 'Enter' && !e.shiftKey && !cmd && !e.altKey) {
      if (continueList(el)) done()
    } else if (e.key === 'Tab' && !cmd && !e.altKey) {
      done()
      indent(el, e.shiftKey)
    }
  }

  const sheetProps = {
    ref: sheet,
    autoFocus: true,
    value: draft,
    spellCheck: true,
    placeholder: 'Your own note. Markdown works — # heading, **bold**, ==marked==, - lists, - [ ] to-dos, > quotes, $\\hat\\beta$.',
    onChange: (e: { target: { value: string } }) => write(e.target.value),
    onKeyDown: onKey,
    onPaste: (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
      const pics = imagesIn(e.clipboardData?.files)
      if (!pics.length) return
      e.preventDefault()
      void putImages(e.currentTarget, pics, (m) => useStore.getState().toast(m, 'err'))
    },
    onDragOver: (e: React.DragEvent<HTMLTextAreaElement>) => {
      if ([...e.dataTransfer.items].some((i) => i.type.startsWith('image/'))) e.preventDefault()
    },
    onDrop: (e: React.DragEvent<HTMLTextAreaElement>) => {
      const pics = imagesIn(e.dataTransfer?.files)
      if (!pics.length) return
      e.preventDefault()
      void putImages(e.currentTarget, pics, (m) => useStore.getState().toast(m, 'err'))
    },
  }

  const foot = (
    <>
      <span className="mono micro faint" title="Chinese is counted in characters, other languages in words">
        {measure(draft)}
      </span>
      {onAnchor && <AnchorControl anchor={anchor} here={here} onAnchor={onAnchor} />}
      <span className="notepad-gap" />
      <button
        className={`btn ghost tiny${discarding ? ' danger' : ''}`}
        onClick={cancel}
        title={draft.trim() ? 'throw this away — asks once' : 'close'}
      >
        {discarding ? 'discard?' : 'cancel'}
      </button>
      <button className="btn primary tiny" onClick={onSave} disabled={!draft.trim()} title="⌘↵ or ⌘S">
        {saveLabel}
      </button>
    </>
  )

  if (popped) {
    return (
      <>
        <div className="notepad notepad-away">
          <span className="tiny dim">✎ Writing in the note window</span>
          <span className="mono micro faint">{measure(draft)}</span>
          <span className="notepad-gap" />
          <button className="notepad-flip" onClick={() => pop(false)} title="put the note back in the panel">
            ⤡ back here
          </button>
        </div>
        {createPortal(
          <NoteWindow
            draft={draft}
            sheet={sheet}
            sheetProps={sheetProps}
            here={here}
            onDock={() => pop(false)}
            foot={foot}
          />,
          document.body,
        )}
      </>
    )
  }

  return (
    <div className="notepad">
      <button
        className="notepad-expand"
        onClick={() => pop(true)}
        title="Write in a large window — formatting bar, highlighters, preview beside the text"
      >
        ⤢ Expand
      </button>
      {reading ? (
        <div className="notepad-sheet read">
          {draft.trim() ? <Markdown>{draft}</Markdown> : <p className="dim tiny">Nothing written yet.</p>}
        </div>
      ) : (
        <textarea className="notepad-sheet" {...sheetProps} />
      )}
      <div className="notepad-foot">
        <button
          className={`notepad-flip${reading ? ' on' : ''}`}
          onClick={() => setReading((v) => !v)}
          title={reading ? 'back to writing' : 'see it as it will read'}
        >
          {reading ? 'write' : 'read'}
        </button>
        {foot}
      </div>
    </div>
  )
}

/** ⌘K: the selection as a link's text, with the address selected to type over. */
function link(el: HTMLTextAreaElement) {
  const { selectionStart: a, selectionEnd: b, value } = el
  const label = value.slice(a, b) || 'text'
  const text = `[${label}](url)`
  const at = a + label.length + 3
  replace(el, a, b, text, at, at + 3)
}

/**
 * The formatting bar. Each button acts on the selection in the sheet and keeps
 * the focus there (mousedown is swallowed), so formatting never interrupts
 * the sentence being written.
 */
export function NoteTools({ sheet, here }: { sheet: React.RefObject<HTMLTextAreaElement | null>; here: number }) {
  const act = (f: (el: HTMLTextAreaElement) => void) => () => {
    const el = sheet.current
    if (el) f(el)
  }
  const B = ({ label, title, run, cls = '' }: { label: ReactNode; title: string; run: (el: HTMLTextAreaElement) => void; cls?: string }) => (
    <button
      className={`nt-btn ${cls}`}
      title={title}
      aria-label={title}
      onMouseDown={(e) => e.preventDefault()}
      onClick={act(run)}
    >
      {label}
    </button>
  )
  return (
    <div className="nt-bar" role="toolbar" aria-label="formatting">
      <div className="nt-group">
        <B label="H1" title="Heading" run={(el) => linePrefix(el, '# ')} />
        <B label="H2" title="Section" run={(el) => linePrefix(el, '## ')} />
        <B label="H3" title="Subsection" run={(el) => linePrefix(el, '### ')} />
      </div>
      <div className="nt-group">
        <B label={<b>B</b>} title="Bold  ⌘B" run={(el) => wrap(el, '**', '**', 'bold')} />
        <B label={<i>I</i>} title="Italic  ⌘I" run={(el) => wrap(el, '_', '_', 'italic')} />
        <B label={<s>S</s>} title="Strikethrough  ⇧⌘X" run={(el) => wrap(el, '~~', '~~', 'struck')} />
        <B label={<code>{'<>'}</code>} title="Inline code  ⌘E" run={(el) => wrap(el, '`', '`', 'code')} />
      </div>
      <div className="nt-group">
        <B label="•" title="Bulleted list" run={(el) => linePrefix(el, '- ')} />
        <B label="1." title="Numbered list" run={(el) => linePrefix(el, '', true)} />
        <B label="☐" title="Checklist  (⇧⌘L ticks the item)" run={(el) => linePrefix(el, '- [ ] ')} />
        <B label="❝" title="Quote" run={(el) => linePrefix(el, '> ')} />
        <B label="⇤" title="Outdent  ⇧Tab" run={(el) => indent(el, true)} />
        <B label="⇥" title="Indent  Tab" run={(el) => indent(el, false)} />
      </div>
      <div className="nt-group">
        <B label="🔗" title="Link  ⌘K" run={link} />
        <B label="🖼" title="Image — or paste or drop one into the note" run={(el) => {
          const pick = document.createElement('input')
          pick.type = 'file'
          pick.accept = 'image/png,image/jpeg,image/gif,image/webp'
          pick.multiple = true
          pick.onchange = () => void putImages(el, imagesIn(pick.files), (m) => useStore.getState().toast(m, 'err'))
          pick.click()
        }} />
        <B label="∑" title="Inline math  $…$" run={(el) => wrap(el, '$', '$', 'x')} />
        <B label="∫∫" title="Display math  $$…$$" run={(el) => block(el, '$$\n\n$$', 3)} />
        <B label="{ }" title="Code block" run={(el) => block(el, '```\n\n```', 4)} />
        <B label="⊞" title="Table" run={(el) => block(el, '| Column | Column |\n| --- | --- |\n|  |  |', 2)} />
        <B label="―" title="Divider" run={(el) => block(el, '---\n')} />
        {here > 0 && <B label={`p${here}`} title={`Cite the page you are on — (p. ${here})`} run={(el) => replace(el, el.selectionStart, el.selectionEnd, `(p. ${here})`, el.selectionStart + `(p. ${here})`.length)} />}
      </div>
    </div>
  )
}

type Geo = { x: number; y: number; w: number; h: number }
const GEO = 'workbench.notewin'

function fitGeo(g: Geo): Geo {
  const W = window.innerWidth
  const H = window.innerHeight
  const w = Math.min(Math.max(g.w, 420), W - 16)
  const h = Math.min(Math.max(g.h, 300), H - 16)
  return { w, h, x: Math.min(Math.max(g.x, 8), W - w - 8), y: Math.min(Math.max(g.y, 8), H - h - 8) }
}

function startGeo(): Geo {
  try {
    const g = JSON.parse(pref(GEO) ?? '') as Geo
    if ([g.x, g.y, g.w, g.h].every((n) => typeof n === 'number')) return fitGeo(g)
  } catch {
    /* none kept */
  }
  const w = Math.min(960, window.innerWidth - 48)
  const h = Math.min(Math.round(window.innerHeight * 0.82), window.innerHeight - 48)
  return fitGeo({ x: window.innerWidth - w - 24, y: Math.round((window.innerHeight - h) / 2), w, h })
}

type Mode = 'write' | 'split' | 'read'

/**
 * The note in a window of its own, over the reader but not in the way of it:
 * no backdrop, so the paper stays readable and scrollable around it. Drag it by
 * its title bar, resize it from its corner, or take the whole screen; where it
 * was and how big is kept for next time.
 */
function NoteWindow({
  draft,
  sheet,
  sheetProps,
  here,
  onDock,
  foot,
}: {
  draft: string
  sheet: React.RefObject<HTMLTextAreaElement | null>
  sheetProps: Record<string, unknown>
  here: number
  onDock: () => void
  foot: ReactNode
}) {
  const [geo, setGeo] = useState<Geo>(startGeo)
  const [max, setMax] = useState(() => pref(GEO + '.max') === 'on')
  const [mode, setModeState] = useState<Mode>(() => (pref(GEO + '.mode') as Mode) || 'split')
  const [fs, setFs] = useState(() => Number(pref(GEO + '.fs')) || 16)
  const box = useRef<HTMLDivElement>(null)
  const preview = useRef<HTMLDivElement>(null)

  const setMode = (m: Mode) => {
    setModeState(m)
    setPref(GEO + '.mode', m)
    if (m !== 'read') requestAnimationFrame(() => sheet.current?.focus())
  }
  const size = (d: number) =>
    setFs((v) => {
      const n = Math.min(24, Math.max(12, v + d))
      setPref(GEO + '.fs', String(n))
      return n
    })
  const toggleMax = () =>
    setMax((v) => {
      setPref(GEO + '.max', v ? 'off' : 'on')
      return !v
    })

  const keep = useCallback((g: Geo) => {
    setGeo(g)
    setPref(GEO, JSON.stringify(g))
  }, [])

  // Resizing from the corner is the browser's own; read the size it left.
  useEffect(() => {
    const el = box.current
    if (!el || max) return
    let t = 0
    const ro = new ResizeObserver(() => {
      window.clearTimeout(t)
      t = window.setTimeout(() => {
        const r = el.getBoundingClientRect()
        setGeo((g) => {
          if (Math.abs(r.width - g.w) < 1 && Math.abs(r.height - g.h) < 1) return g
          const next = { ...g, w: Math.round(r.width), h: Math.round(r.height) }
          setPref(GEO, JSON.stringify(next))
          return next
        })
      }, 120)
    })
    ro.observe(el)
    return () => {
      ro.disconnect()
      window.clearTimeout(t)
    }
  }, [max])

  // A smaller window than the one it was placed in: pull it back on screen.
  useEffect(() => {
    const onResize = () => setGeo((g) => fitGeo(g))
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])

  const drag = (e: RPointerEvent<HTMLDivElement>) => {
    if (max || e.button !== 0 || (e.target as HTMLElement).closest('button, input, .chip')) return
    e.preventDefault()
    const sx = e.clientX
    const sy = e.clientY
    const g0 = geo
    const move = (ev: PointerEvent) => setGeo(fitGeo({ ...g0, x: g0.x + ev.clientX - sx, y: g0.y + ev.clientY - sy }))
    const up = (ev: PointerEvent) => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      keep(fitGeo({ ...g0, x: g0.x + ev.clientX - sx, y: g0.y + ev.clientY - sy }))
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
  }

  // Split view: the rendered side follows the text side.
  const follow = () => {
    const a = sheet.current
    const b = preview.current
    if (!a || !b) return
    const r = a.scrollTop / Math.max(1, a.scrollHeight - a.clientHeight)
    b.scrollTop = r * (b.scrollHeight - b.clientHeight)
  }

  const title = draft.split('\n').find((l) => l.trim())?.replace(/^[#>\-*+\s]+/, '').slice(0, 60) || 'New note'

  return (
    <div
      ref={box}
      className={`notewin${max ? ' max' : ''}`}
      style={max ? undefined : { left: geo.x, top: geo.y, width: geo.w, height: geo.h }}
      role="dialog"
      aria-label="Note"
      // Keys and clicks in here are the note's, not the reader's.
      onKeyDown={(e) => e.stopPropagation()}
      onPointerDown={(e) => e.stopPropagation()}
    >
      <div className="notewin-head" onPointerDown={drag} onDoubleClick={toggleMax}>
        <span className="notewin-title">✎ {title}</span>
        <span className="notepad-gap" />
        <div className="seg" role="group" aria-label="view">
          {(['write', 'split', 'read'] as const).map((m) => (
            <button key={m} className={`seg-btn${mode === m ? ' on' : ''}`} onClick={() => setMode(m)} aria-pressed={mode === m}>
              {m}
            </button>
          ))}
        </div>
        <button className="nt-btn" onClick={() => size(-1)} title="smaller text" aria-label="smaller text">
          A−
        </button>
        <button className="nt-btn" onClick={() => size(1)} title="larger text" aria-label="larger text">
          A+
        </button>
        <button className="nt-btn" onClick={toggleMax} title={max ? 'back to a window' : 'fill the screen'} aria-label="toggle full screen">
          {max ? '❐' : '⛶'}
        </button>
        <button className="nt-btn" onClick={onDock} title="put the note back in the panel  (Esc)" aria-label="back to the panel">
          ⤡
        </button>
      </div>
      {mode !== 'read' && <NoteTools sheet={sheet} here={here} />}
      <div className={`notewin-body mode-${mode}`} style={{ ['--note-fs' as string]: `${fs}px` }}>
        {mode !== 'read' && <textarea className="notewin-sheet" {...sheetProps} onScroll={follow} />}
        {mode !== 'write' && (
          <div className="notewin-preview" ref={preview}>
            {draft.trim() ? <Markdown>{draft}</Markdown> : <p className="dim tiny">Nothing written yet.</p>}
          </div>
        )}
      </div>
      <div className="notewin-foot">{foot}</div>
    </div>
  )
}


/**
 * Where a note points, as one control that is either a bookmark or an offer of
 * one.
 *
 * Three states rather than a checkbox, because the interesting one is the
 * third: pointing at p12 while you are reading p40 is not an error, it is a
 * note about p12 being read later — so the offer to re-aim is there, and it
 * says which page it would move to rather than just "update".
 */
function AnchorControl({
  anchor,
  here,
  onAnchor,
}: {
  anchor: number
  here: number
  onAnchor: (page: number) => void
}) {
  if (anchor > 0) {
    return (
      <span className="chip" title={`this note is about page ${anchor}`}>
        ⚑ p{anchor}
        {here > 0 && here !== anchor && (
          <button onClick={() => onAnchor(here)} title={`point it at page ${here} instead`}>
            ⇢{here}
          </button>
        )}
        <button onClick={() => onAnchor(0)} title="make it a note about the paper, not a page">
          ✕
        </button>
      </span>
    )
  }
  if (here > 0) {
    return (
      <button className="notepad-flip" onClick={() => onAnchor(here)} title={`make this a note about page ${here}`}>
        ⚑ p{here}
      </button>
    )
  }
  return null
}

/**
 * A note's title, taken off the top of what is written in it.
 *
 * Notes have no title field to fill in — the first line is the title, which is
 * how anyone writes one anyway. The markdown that line is *set in* is not part
 * of it, though: a note kept out of a conversation opens on the question as a
 * quoted block, and without this the index reads "> About this passage on p5".
 */
export function noteTitle(content: string): string {
  let line = content.split('\n').find((l) => l.trim()) ?? ''
  // Bounded rather than looped-until-stable: a heading inside a quote is two
  // markers deep, nothing real is four, and a loop that fails to shorten the
  // line would not end.
  for (let i = 0; i < 4; i++) line = line.replace(/^\s*(?:>|#{1,6}|[*+-]|\d+[.)])\s*/, '')
  return line.replace(/[*_`]/g, '').trim().slice(0, 80)
}

/**
 * The editing keys every note box shares — ⌘B/⌘I/⌘E/⌘K, ⇧⌘X strike, ⇧⌘L tick, lists that continue on ⏎, Tab to indent — and ⌘⏎ to
 * save. Returns whether it handled the key.
 */
export function noteKey(e: KeyboardEvent<HTMLTextAreaElement>, onSave: () => void): boolean {
  if (e.nativeEvent.isComposing || e.keyCode === 229) return false
  const el = e.currentTarget
  const cmd = e.metaKey || e.ctrlKey
  const k = e.key.toLowerCase()
  let did = true
  if (cmd && (e.key === 'Enter' || k === 's')) onSave()
  else if (cmd && !e.shiftKey && k === 'b') wrap(el, '**', '**', 'bold')
  else if (cmd && !e.shiftKey && k === 'i') wrap(el, '_', '_', 'italic')
  else if (cmd && !e.shiftKey && k === 'e') wrap(el, '`', '`', 'code')
  else if (cmd && !e.shiftKey && k === 'k') link(el)
  else if (cmd && e.shiftKey && k === 'x') wrap(el, '~~', '~~', 'struck')
  else if (cmd && e.shiftKey && k === 'l') toggleCheck(el)
  else if (e.key === 'Enter' && !e.shiftKey && !cmd && !e.altKey) did = continueList(el)
  else if (e.key === 'Tab' && !cmd && !e.altKey) indent(el, e.shiftKey)
  else did = false
  if (did) e.preventDefault()
  return did
}

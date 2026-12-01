import { useEffect, useRef } from 'react'

export interface TocEntry {
  level: number
  title: string
  page: number
  /** Where on the page the heading sits, when it was read off the page rather
   *  than taken from the PDF's own outline. Lets two sections on one page be
   *  told apart. */
  y?: number
}

/** A bookmark, as the rail lists it. */
export interface BookmarkRow {
  id: string
  page: number
  y: number
  /** The pen it was set with, as a colour the rail can draw. */
  hue: string
  /** Its name, or the section it falls in when it has none — empty when the
   *  paper has no contents to name it by either. */
  label: string
  named: boolean
}

/**
 * The paper's contents, as a rail you navigate from.
 *
 * It was a tab in the right-hand panel, which is the one place a table of
 * contents cannot do its job: a tab is somewhere you go *instead* of where you
 * are, so consulting the contents meant leaving the guide or your marks, and
 * coming back meant remembering which tab you had been on. Contents are not a
 * view of the paper, they are the frame around it — so they belong beside the
 * pages, visible while you read, and closed when you would rather have the
 * width.
 *
 * The section you are actually in is marked and kept in view. That is the whole
 * difference between a list of links and a sense of place: without it you can
 * jump anywhere and still never know where you are.
 *
 * Your bookmarks sit above the paper's own entries, for the reason the entries
 * are here at all: they are places to go from, and the frame is where you look
 * for those. They are held out of the scrolling list, so following the section
 * you are in down a long contents never scrolls them out of reach.
 */
export default function Contents({
  entries,
  here,
  fromPdf,
  bookmarks,
  atBookmark,
  onBookmark,
  onJump,
  onClose,
  onGrab,
}: {
  entries: TocEntry[]
  /** Index of the entry the reader is currently inside, or -1. */
  here: number
  /** True when this came from the PDF's own outline rather than from headings
   *  detected on the pages — worth saying, because the second is a guess. */
  fromPdf: boolean
  bookmarks: BookmarkRow[]
  /** The bookmark under the reading line, if you are at one. */
  atBookmark: string | null
  onBookmark: (b: BookmarkRow) => void
  onJump: (e: TocEntry) => void
  onClose: () => void
  onGrab: (e: React.PointerEvent) => void
}) {
  const listRef = useRef<HTMLDivElement>(null)
  const lastHere = useRef(-1)

  // Follow along, but only on the way in: re-scrolling on every render would
  // fight a reader who has scrolled the rail to look somewhere else.
  useEffect(() => {
    if (here < 0 || here === lastHere.current) return
    lastHere.current = here
    listRef.current
      ?.querySelector<HTMLElement>(`[data-toc="${here}"]`)
      ?.scrollIntoView({ block: 'nearest' })
  }, [here])

  return (
    <aside className="contents">
      <div className="contents-grip" onPointerDown={onGrab} title="drag to resize" />

      <div className="contents-head">
        <span className="contents-title">Contents</span>
        <span className="faint tiny">{entries.length}</span>
        <button className="btn ghost tiny" onClick={onClose} title="hide the contents (O)">
          ✕
        </button>
      </div>

      {bookmarks.length > 0 && (
        <div className="contents-marks">
          <div className="micro contents-sub" title="B bookmarks the line you are reading; [ and ] step between them">
            bookmarks
          </div>
          {bookmarks.map((b) => (
            <button
              key={b.id}
              className={`toc-row${b.id === atBookmark ? ' on' : ''}`}
              onClick={() => onBookmark(b)}
              title={b.label || `bookmark on p${b.page + 1}`}
            >
              <i className="bm-flag" style={{ background: b.hue }} />
              <span className={`toc-title${b.named ? '' : ' faint'}`}>{b.label || 'bookmark'}</span>
              <span className="mono faint toc-page">{b.page + 1}</span>
            </button>
          ))}
        </div>
      )}

      <div className="contents-list" ref={listRef}>
        {entries.length === 0 ? (
          <p className="tiny dim" style={{ padding: '8px 10px' }}>
            No table of contents in this PDF, and no headings found in it.
          </p>
        ) : (
          <>
            {!fromPdf && (
              <p className="micro dim" style={{ padding: '2px 10px 6px' }}>
                read off the pages — this PDF carries no contents
              </p>
            )}
            {entries.map((e, i) => (
              <button
                key={i}
                data-toc={i}
                className={`toc-row${i === here ? ' on' : ''}`}
                style={{ paddingLeft: 8 + e.level * 11 }}
                onClick={() => onJump(e)}
                title={e.title}
              >
                <span className="toc-title">{e.title}</span>
                <span className="mono faint toc-page">{e.page + 1}</span>
              </button>
            ))}
          </>
        )}
      </div>
    </aside>
  )
}

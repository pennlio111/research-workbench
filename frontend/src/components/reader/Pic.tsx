/**
 * Looking at a picture that was part of a question.
 *
 * The transcript shows attachments small, and small is right: by the time you
 * are reading the thread back, the picture is context for the question rather
 * than the thing being handled. But small used to be *all* there was. The
 * payload was dropped the moment the answer arrived, so a 180px thumbnail
 * stretched across the panel was the entire record of what had been asked
 * about — a grey smear where a figure used to be, in a thread whose questions
 * are mostly "what number is this".
 *
 * So the thumbnail is a button now, and behind it is the original: not the copy
 * that went to the model, which was cut to 1600px on the long edge, but the
 * screenshot or the crop at the size it arrived. It opens fitted to the window,
 * and one more click puts it at true size in a frame you can scroll — which is
 * what checking a tick label off an axis actually requires.
 *
 * When the original is gone — private browsing, a cleared database, a browser
 * that evicted it under storage pressure — the enlarged view falls back to
 * whatever is left and says which it is showing. A blurry picture labelled
 * "thumbnail only" is honest; a blurry picture presented as the record is not.
 */

import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { find } from './picStore'
import type { AskImage } from '../../types'

/** Which copy of a picture ended up on screen. */
type Source = 'original' | 'sent' | 'thumb' | 'none'

/**
 * How far a copy may be blown up to fill the window.
 *
 * The original is not blown up at all. Filling a 3440px monitor with a 1090px
 * crop would mean interpolating it three-fold, and an interpolated picture is
 * the thing this whole change exists to get rid of — the reader opened it to
 * read a number, and every pixel invented between the real ones makes that
 * harder. Fitted means "no larger than the window", not "as large as it": a
 * screenshot bigger than the screen comes down to fit, and everything else is
 * shown exactly as it was taken.
 *
 * The thumbnail fallback is the one exception, because 180px shown honestly is
 * a postage stamp in a black field. It is allowed to become visible, and not
 * allowed to become a wall.
 */
const GROW: Record<Source, number> = { original: 1, sent: 1, thumb: 3, none: 1 }

const SAID: Record<Source, string> = {
  original: '',
  sent: 'the copy that went to the model — the original is no longer stored',
  thumb: 'thumbnail only — the picture itself is no longer stored',
  none: '',
}

/** Resolve the best copy of a picture there is, preferring the original. */
function useBest(pic: AskImage | undefined, wanted: boolean) {
  const [got, setGot] = useState<{ src: string; from: Source; w?: number; h?: number }>({
    src: '',
    from: 'none',
  })
  const id = pic?.id
  const thumb = pic?.thumb
  const data = pic?.data
  const type = pic?.media_type
  useEffect(() => {
    if (!wanted || !pic) {
      setGot({ src: '', from: 'none' })
      return
    }
    let live = true
    let url = ''
    const fallback = () => {
      if (!live) return
      if (data) setGot({ src: `data:${type || 'image/jpeg'};base64,${data}`, from: 'sent' })
      else if (thumb) setGot({ src: thumb, from: 'thumb' })
      else setGot({ src: '', from: 'none' })
    }
    // Something on screen immediately — the store is a round trip, and a
    // window that opens empty and fills in reads as broken.
    fallback()
    if (id) {
      void find(id).then((rec) => {
        if (!live || !rec) return
        url = URL.createObjectURL(rec.blob)
        setGot({ src: url, from: 'original', w: rec.w, h: rec.h })
      })
    }
    return () => {
      live = false
      if (url) URL.revokeObjectURL(url)
    }
  }, [wanted, pic, id, thumb, data, type])
  return got
}

/**
 * An attachment in the thread or in the tray.
 *
 * Usually just the stored thumbnail. The one interesting case is a thread that
 * outgrew its storage quota: the words are worth more than the pictures, so the
 * thumbnails are the first thing dropped — and then this pulls one back out of
 * the picture store rather than showing the reader a "gone" chip for something
 * that is, in fact, still there.
 */
export function PicThumb({
  pic,
  className,
  onOpen,
}: {
  pic: AskImage
  className?: string
  onOpen: () => void
}) {
  const [src, setSrc] = useState(pic.thumb || '')
  useEffect(() => {
    setSrc(pic.thumb || '')
    if (pic.thumb || !pic.id) return
    let live = true
    let url = ''
    void find(pic.id).then((rec) => {
      if (!live || !rec) return
      url = URL.createObjectURL(rec.blob)
      setSrc(url)
    })
    return () => {
      live = false
      if (url) URL.revokeObjectURL(url)
    }
  }, [pic.thumb, pic.id])

  if (!src) {
    return (
      <span className="ask-q-gone" title="the picture itself is not kept">
        ▣ {pic.name || 'screenshot'}
      </span>
    )
  }
  return (
    <button
      type="button"
      className={`pic-thumb${className ? ` ${className}` : ''}`}
      onClick={onOpen}
      title={`${pic.name ? `${pic.name} — ` : ''}click to see it full size`}
      aria-label={`enlarge ${pic.name || 'attachment'}`}
    >
      <img src={src} alt={pic.name || 'attachment'} />
    </button>
  )
}

/**
 * The enlarged view.
 *
 * Fitted to the window first, because most of the time the question is "which
 * figure was that". True size second, because the rest of the time the question
 * is a number too small to read fitted, and no amount of scaling a fitted image
 * up in CSS will produce it.
 *
 * Arrow keys walk the pictures on the same question: four screenshots of four
 * panels of one figure is an ordinary way to ask, and closing and reopening
 * between them is not.
 */
export function PicZoom({
  pics,
  at,
  onAt,
  onClose,
}: {
  pics: AskImage[]
  at: number
  onAt: (n: number) => void
  onClose: () => void
}) {
  const pic = pics[at]
  const [full, setFull] = useState(false)
  const got = useBest(pic, true)
  const frameRef = useRef<HTMLDivElement>(null)
  /** The size of what actually loaded, which is not always the size on the
   *  label: the label describes the original, and this may be a stand-in. */
  const [shown, setShown] = useState<{ w: number; h: number } | null>(null)
  const [frame, setFrame] = useState<{ w: number; h: number } | null>(null)

  // Back to fitted whenever the picture changes: a scroll position held over
  // from the last one is a window that opens on the middle of nothing.
  useEffect(() => {
    setFull(false)
  }, [at])

  useEffect(() => {
    setShown(null)
  }, [got.src])

  // Fitting is arithmetic, and the numbers are the window's — so the window has
  // to be measured, and re-measured when it is resized.
  useEffect(() => {
    const el = frameRef.current
    if (!el) return
    const measure = () => setFrame({ w: el.clientWidth - 36, h: el.clientHeight - 36 })
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  const sized = shown && frame && frame.w > 0 && frame.h > 0
  const scale = sized ? Math.min(frame.w / shown.w, frame.h / shown.h, GROW[got.from]) : 1
  /** Fitted: no larger than the window, and no larger than the copy can carry. */
  const fitted =
    !full && sized
      ? { width: Math.round(shown.w * scale), height: Math.round(shown.h * scale) }
      : undefined
  // A picture that already fits at its own size has no second size to go to,
  // and a toggle that does nothing is a toggle you press twice to find out.
  const resizable = !sized || scale !== 1

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        onClose()
      } else if (e.key === 'ArrowRight' && pics.length > 1) {
        e.preventDefault()
        onAt((at + 1) % pics.length)
      } else if (e.key === 'ArrowLeft' && pics.length > 1) {
        e.preventDefault()
        onAt((at - 1 + pics.length) % pics.length)
      }
    }
    // Capture, so Escape closes the picture rather than the panel behind it.
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [at, pics.length, onAt, onClose])

  if (!pic) return null
  const w = got.w ?? pic.w
  const h = got.h ?? pic.h
  const note = SAID[got.from]

  return createPortal(
    <div
      className="pic-zoom"
      role="dialog"
      aria-modal="true"
      aria-label={pic.name || 'attachment'}
      onClick={onClose}
    >
      <div className="pic-zoom-bar" onClick={(e) => e.stopPropagation()}>
        <span className="pic-zoom-name" title={pic.name}>
          {pic.name || 'attachment'}
        </span>
        {!!(w && h) && (
          <span className="mono micro faint">
            {w} × {h}
          </span>
        )}
        {pics.length > 1 && (
          <span className="mono micro faint">
            {at + 1} of {pics.length}
          </span>
        )}
        {note && <span className="pic-zoom-note">{note}</span>}
        <span className="pic-zoom-gap" />
        {got.from === 'original' && (
          <a className="pic-zoom-act" href={got.src} target="_blank" rel="noreferrer">
            open
          </a>
        )}
        {resizable && (
          <button
            type="button"
            className={`pic-zoom-act${full ? ' on' : ''}`}
            onClick={() => setFull((f) => !f)}
            title={full ? 'fit it to the window' : 'show it at true size'}
          >
            {full ? 'fit' : '1:1'}
          </button>
        )}
        <button type="button" className="pic-zoom-act" onClick={onClose} aria-label="close">
          ✕
        </button>
      </div>

      <div
        ref={frameRef}
        className={`pic-zoom-frame${full ? ' full' : ''}`}
        onClick={(e) => {
          // A click on the picture toggles; a click on the ground around it
          // closes, which is what clicking away from a thing means everywhere.
          if (!(e.target instanceof HTMLImageElement)) return
          e.stopPropagation()
          if (resizable) setFull((f) => !f)
        }}
      >
        {got.src ? (
          // Sized off the copy that loaded, not off the size on the label: when
          // the original is gone and this is the thumbnail, blowing it up to
          // the dimensions the label claims would be a lie told at eight times
          // magnification.
          <img
            src={got.src}
            alt={pic.name || 'attachment'}
            style={fitted}
            onLoad={(e) =>
              setShown({
                w: e.currentTarget.naturalWidth,
                h: e.currentTarget.naturalHeight,
              })
            }
          />
        ) : (
          <div className="pic-zoom-empty">
            this picture is no longer stored — only the question it was asked with
          </div>
        )}
      </div>

      {pics.length > 1 && (
        <>
          <button
            type="button"
            className="pic-zoom-step prev"
            onClick={(e) => {
              e.stopPropagation()
              onAt((at - 1 + pics.length) % pics.length)
            }}
            aria-label="previous picture"
          >
            ‹
          </button>
          <button
            type="button"
            className="pic-zoom-step next"
            onClick={(e) => {
              e.stopPropagation()
              onAt((at + 1) % pics.length)
            }}
            aria-label="next picture"
          >
            ›
          </button>
        </>
      )}
    </div>,
    document.body,
  )
}

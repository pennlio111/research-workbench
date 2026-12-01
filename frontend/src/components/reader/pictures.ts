/**
 * Pictures on their way to a model.
 *
 * Three things arrive here and leave in the same shape: a screenshot pasted out
 * of the system clipboard, an image file dropped on the panel, and a rectangle
 * dragged around a figure on the page. Whatever the source, what a model gets
 * handed is base64 in a message, so the differences are worth erasing early.
 *
 * Everything is cut down before it is sent. A retina screenshot of half a
 * monitor is twelve megapixels, and none of that survives contact with a vision
 * model: they tile an image into patches at a fixed resolution, so pixels past
 * the point where the text is legible cost tokens, seconds and — on a local
 * box — VRAM, and buy nothing. 1600px on the long edge is comfortably more than
 * a figure needs to be readable and roughly a tenth of the bytes.
 *
 * The cut copy is what is *sent*, not what is *kept*. The original goes to
 * [[picStore]] whole, because the reader's reason for looking at it again is
 * usually the reason the model was shown it: there is a number in there, and
 * they want to read it themselves. Three sizes, three jobs — the original to
 * check back against, 1600px for the model, a thumbnail for the transcript.
 */

import { api } from '../../api'
import { keep, picId } from './picStore'
import type { AskImage, Rect } from '../../types'

/** The long edge a picture is cut down to before it is sent. */
const MAX_EDGE = 1600
/**
 * ...and the one kept for showing it back in the transcript.
 *
 * Sized for the widest thing it has to render, not the average one. A figure
 * snipped off a page is often a wide strip — a 12:1 banner shown at 62px tall
 * fills the panel, so a thumbnail whose *long* edge is 180px is being blown up
 * six-fold before a retina screen doubles it again, which is why they came out
 * as grey mush. 560px costs a few kilobytes on a strip that shape and makes the
 * common case legible without opening anything.
 */
const THUMB_EDGE = 560

/** Past this, the arriving file is re-encoded at its own size rather than kept
 *  byte-for-byte: a full-screen retina PNG is ten megabytes of lossless pixels,
 *  and the point of keeping it is the resolution, not the encoding. */
const KEEP_AS_IS = 6 * 1024 * 1024

const load = (src: string) =>
  new Promise<HTMLImageElement>((resolve, reject) => {
    const el = new Image()
    el.onload = () => resolve(el)
    el.onerror = () => reject(new Error('not a readable image'))
    el.src = src
  })

const toBlob = (canvas: HTMLCanvasElement, quality = 0.92) =>
  new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', quality))

/**
 * A canvas, packed for sending.
 *
 * JPEG rather than PNG: a page of a paper is a photograph of ink as far as the
 * encoder is concerned, and at this quality the difference is invisible to a
 * model that is reading it while the file is a fifth of the size — which is the
 * difference between a question that answers in seconds and one that spends
 * them uploading.
 *
 * `original` is put away under the returned id, at its own size. Whether that
 * succeeded is not reported: the question can still be asked, and the enlarged
 * view finds out for itself when the reader opens it.
 */
async function pack(
  canvas: HTMLCanvasElement,
  name: string,
  thread: string,
  original: Blob | null,
  natural: { w: number; h: number },
): Promise<AskImage> {
  const full = canvas.toDataURL('image/jpeg', 0.9)
  const t = document.createElement('canvas')
  const s = Math.min(1, THUMB_EDGE / Math.max(canvas.width, canvas.height))
  t.width = Math.max(1, Math.round(canvas.width * s))
  t.height = Math.max(1, Math.round(canvas.height * s))
  t.getContext('2d')?.drawImage(canvas, 0, 0, t.width, t.height)
  const id = picId()
  if (original) {
    void keep({
      id,
      thread,
      at: Date.now(),
      name,
      media_type: original.type || 'image/jpeg',
      w: natural.w,
      h: natural.h,
      blob: original,
    })
  }
  return {
    id,
    data: full.slice(full.indexOf(',') + 1),
    media_type: 'image/jpeg',
    name,
    thumb: t.toDataURL('image/jpeg', 0.72),
    w: natural.w,
    h: natural.h,
  }
}

/** A white ground under everything, because a transparent screenshot flattened
 *  onto nothing comes out as black ink on a black page. */
function ground(w: number, h: number): [HTMLCanvasElement, CanvasRenderingContext2D] | null {
  const c = document.createElement('canvas')
  c.width = Math.max(1, w)
  c.height = Math.max(1, h)
  const ctx = c.getContext('2d')
  if (!ctx) return null
  ctx.fillStyle = '#fff'
  ctx.fillRect(0, 0, c.width, c.height)
  return [c, ctx]
}

/** One image file or clipboard blob, scaled down and packed. */
export async function shrink(blob: Blob, name: string, thread: string): Promise<AskImage | null> {
  const url = URL.createObjectURL(blob)
  try {
    const img = await load(url)
    const natural = { w: img.naturalWidth, h: img.naturalHeight }
    // Kept at its own size. Only the encoding is negotiable, and only when the
    // file is big enough for that to matter.
    let original: Blob | null = blob
    if (blob.size > KEEP_AS_IS) {
      const made = ground(natural.w, natural.h)
      if (made) {
        made[1].drawImage(img, 0, 0)
        original = (await toBlob(made[0], 0.92)) ?? blob
      }
    }
    const scale = Math.min(1, MAX_EDGE / Math.max(natural.w, natural.h))
    const made = ground(Math.round(natural.w * scale), Math.round(natural.h * scale))
    if (!made) return null
    const [canvas, ctx] = made
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height)
    return await pack(canvas, name, thread, original, natural)
  } catch {
    return null
  } finally {
    URL.revokeObjectURL(url)
  }
}

/** Every image in a set of files, in the order they came. */
export async function picturesFromFiles(
  files: ArrayLike<File>,
  thread: string,
  limit = 4,
): Promise<AskImage[]> {
  const out: AskImage[] = []
  for (const file of Array.from(files).filter((f) => f.type.startsWith('image/')).slice(0, limit)) {
    const pic = await shrink(file, file.name || 'attachment', thread)
    if (pic) out.push(pic)
  }
  return out
}

/** Every image in a paste or a drop. */
export async function picturesFrom(
  source: DataTransfer | null,
  thread: string,
  limit = 4,
): Promise<AskImage[]> {
  if (!source) return []
  const files: File[] = []
  for (const item of Array.from(source.items ?? [])) {
    if (item.kind !== 'file' || !item.type.startsWith('image/')) continue
    const file = item.getAsFile()
    if (file) files.push(file)
  }
  // Some clipboards expose the same picture through `files` and not through
  // `items`; taking both and de-duping by size is cheaper than working out
  // which browser this is.
  for (const file of Array.from(source.files ?? [])) {
    if (file.type.startsWith('image/') && !files.some((f) => f.size === file.size)) {
      files.push(file)
    }
  }
  return picturesFromFiles(files, thread, limit)
}

/**
 * A rectangle of a page, as a picture.
 *
 * Cut from a fresh server render rather than from the canvas on screen, so what
 * the model is shown does not depend on how far the reader happens to be zoomed
 * out — and so a figure can be snipped off a page that is only half scrolled
 * into view.
 *
 * A little wider than the box that was drawn: a rectangle dragged around a
 * figure is dragged around what the eye reads as the figure, which is reliably
 * inside the axis labels and the caption.
 *
 * The crop is taken at the render's own resolution and kept that way. A snip of
 * most of a page comes off a scale-3 render well over 1600px tall, and it is
 * that copy — not the one the model was handed — that has the axis tick labels
 * still on it.
 */
export async function cropPage(
  paperId: string,
  page: number,
  rect: Rect,
  thread: string,
  label = '',
): Promise<AskImage | null> {
  try {
    const img = await load(api.pageUrl(paperId, page, 3))
    const pad = 0.012
    const x0 = Math.max(0, rect.x - pad) * img.naturalWidth
    const y0 = Math.max(0, rect.y - pad) * img.naturalHeight
    const x1 = Math.min(1, rect.x + rect.w + pad) * img.naturalWidth
    const y1 = Math.min(1, rect.y + rect.h + pad) * img.naturalHeight
    const w = Math.max(8, x1 - x0)
    const h = Math.max(8, y1 - y0)
    const natural = { w: Math.round(w), h: Math.round(h) }
    const cut = ground(natural.w, natural.h)
    if (!cut) return null
    cut[1].drawImage(img, x0, y0, w, h, 0, 0, cut[0].width, cut[0].height)
    const original = await toBlob(cut[0], 0.92)

    const scale = Math.min(1, MAX_EDGE / Math.max(w, h))
    let canvas = cut[0]
    if (scale < 1) {
      const made = ground(Math.round(w * scale), Math.round(h * scale))
      if (!made) return null
      made[1].drawImage(cut[0], 0, 0, made[0].width, made[0].height)
      canvas = made[0]
    }
    return await pack(canvas, label || `p${page + 1}`, thread, original, natural)
  } catch {
    return null
  }
}

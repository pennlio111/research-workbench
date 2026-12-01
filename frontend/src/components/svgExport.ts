/**
 * Turning a live map into a file you can put in a paper.
 *
 * The maps on screen are already SVG, but they are not portable as-is: their
 * colours are CSS custom properties, their type comes from stylesheet classes,
 * and the whole thing sits under a camera transform showing whichever corner
 * you happened to be looking at. Export has to undo all three — resolve every
 * style to a literal attribute, drop the camera, and frame the entire graph.
 */

const STYLE_PROPS = [
  'fill',
  'fill-opacity',
  'stroke',
  'stroke-width',
  'stroke-dasharray',
  'stroke-linecap',
  'stroke-opacity',
  'opacity',
  'font-family',
  'font-size',
  'font-weight',
  'letter-spacing',
  'text-anchor',
  'mix-blend-mode',
] as const

/** Defaults not worth writing into every element of the file. */
const SKIP: Record<string, string[]> = {
  'fill-opacity': ['1'],
  'stroke-opacity': ['1'],
  opacity: ['1'],
  'stroke-width': ['1px', '1'],
  'stroke-dasharray': ['none'],
  'stroke-linecap': ['butt'],
  'font-weight': ['400', 'normal'],
  'letter-spacing': ['normal'],
  'text-anchor': ['start'],
  'mix-blend-mode': ['normal'],
  stroke: ['none'],
}

const VAR_RE = /var\(\s*(--[\w-]+)\s*(?:,([^)]*))?\)/g

export interface SvgExportOptions {
  /** The rendered <svg> to copy. */
  svg: SVGSVGElement
  /** Content extent in graph coordinates. */
  width: number
  height: number
  filename: string
  padding?: number
  /** Ground colour; pass null for a transparent file. */
  background?: string | null
}

export function serializeSvg({
  svg,
  width,
  height,
  padding = 32,
  background = 'var(--ink-900)',
}: Omit<SvgExportOptions, 'filename'>): string {
  const rootStyle = getComputedStyle(document.documentElement)
  const resolveVars = (value: string): string =>
    value.replace(VAR_RE, (_m, name: string, fallback?: string) => {
      const v = rootStyle.getPropertyValue(name).trim()
      return v || (fallback ?? '').trim() || 'none'
    })

  const clone = svg.cloneNode(true) as SVGSVGElement

  // Copy every style the stylesheet supplied onto the element itself. Walking
  // both trees together is safe: a deep clone preserves document order.
  const originals = svg.querySelectorAll('*')
  const copies = clone.querySelectorAll('*')
  for (let i = 0; i < originals.length && i < copies.length; i++) {
    const from = originals[i]
    const to = copies[i] as SVGElement
    const cs = getComputedStyle(from)
    for (const prop of STYLE_PROPS) {
      const value = cs.getPropertyValue(prop).trim()
      if (!value || (SKIP[prop] ?? []).includes(value)) continue
      // Text-only properties on shapes are noise.
      if (prop.startsWith('font') || prop === 'letter-spacing' || prop === 'text-anchor') {
        if (!['text', 'tspan'].includes(to.tagName.toLowerCase())) continue
      }
      to.setAttribute(prop, value)
    }
  }

  // Markers and anything else inside <defs> are not in the render tree, so
  // computed style tells us nothing about them — resolve their vars by hand.
  for (const el of Array.from(clone.querySelectorAll('*')) as SVGElement[]) {
    for (const attr of Array.from(el.attributes)) {
      if (attr.value.includes('var(')) el.setAttribute(attr.name, resolveVars(attr.value))
    }
    const inline = el.getAttribute('style')
    if (inline?.includes('var(')) el.setAttribute('style', resolveVars(inline))
  }

  // Drop the camera: export the whole graph, not the current viewport.
  const camera = clone.querySelector('g')
  camera?.removeAttribute('transform')

  const W = Math.max(1, width + padding * 2)
  const H = Math.max(1, height + padding * 2)
  clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg')
  clone.setAttribute('xmlns:xlink', 'http://www.w3.org/1999/xlink')
  clone.setAttribute('viewBox', `${-padding} ${-padding} ${W} ${H}`)
  clone.setAttribute('width', String(Math.round(W)))
  clone.setAttribute('height', String(Math.round(H)))
  clone.removeAttribute('class')
  clone.removeAttribute('style')

  if (background) {
    const rect = document.createElementNS('http://www.w3.org/2000/svg', 'rect')
    rect.setAttribute('x', String(-padding))
    rect.setAttribute('y', String(-padding))
    rect.setAttribute('width', String(W))
    rect.setAttribute('height', String(H))
    rect.setAttribute('fill', resolveVars(background))
    clone.insertBefore(rect, clone.firstChild)
  }

  const xml = new XMLSerializer().serializeToString(clone)
  return `<?xml version="1.0" encoding="UTF-8"?>\n${xml}`
}

export function downloadSvg(opts: SvgExportOptions): void {
  const source = serializeSvg(opts)
  const blob = new Blob([source], { type: 'image/svg+xml;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = opts.filename.endsWith('.svg') ? opts.filename : `${opts.filename}.svg`
  document.body.appendChild(a)
  a.click()
  a.remove()
  // Revoking immediately can cancel the download in some browsers.
  setTimeout(() => URL.revokeObjectURL(url), 4000)
}

/** A PNG at 2× for slides, rasterised from the same portable SVG. */
export function downloadPng(opts: SvgExportOptions & { scale?: number }): Promise<void> {
  const { width, height, padding = 32, scale = 2 } = opts
  const source = serializeSvg(opts)
  const W = Math.round((width + padding * 2) * scale)
  const H = Math.round((height + padding * 2) * scale)

  return new Promise((resolve, reject) => {
    const img = new Image()
    const url = URL.createObjectURL(new Blob([source], { type: 'image/svg+xml;charset=utf-8' }))
    img.onload = () => {
      const canvas = document.createElement('canvas')
      canvas.width = W
      canvas.height = H
      const ctx = canvas.getContext('2d')
      if (!ctx) {
        URL.revokeObjectURL(url)
        reject(new Error('canvas unavailable'))
        return
      }
      ctx.drawImage(img, 0, 0, W, H)
      URL.revokeObjectURL(url)
      canvas.toBlob((blob) => {
        if (!blob) {
          reject(new Error('could not encode the image'))
          return
        }
        const a = document.createElement('a')
        a.href = URL.createObjectURL(blob)
        a.download = opts.filename.replace(/\.svg$/, '') + '.png'
        document.body.appendChild(a)
        a.click()
        a.remove()
        setTimeout(() => URL.revokeObjectURL(a.href), 4000)
        resolve()
      }, 'image/png')
    }
    img.onerror = () => {
      URL.revokeObjectURL(url)
      reject(new Error('the diagram could not be rasterised'))
    }
    img.src = url
  })
}

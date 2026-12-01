import { api } from './api'
import { plainTitle } from './plainTitle'
import type { Paper } from './types'

/**
 * A note as a PDF: the sheet as it is drawn (its type, its diagrams), printed
 * through the browser's own "Save as PDF", with links that work outside the
 * app.
 *
 * Inside the app a link to a paper is an address in the app (#/paper/…),
 * which means nothing to someone reading the PDF. So each one is pointed at
 * the paper itself — its arXiv page, its DOI, or its own URL — and the papers
 * the note links are listed at the end with those addresses written out.
 * A link to another note, which has no outside address, goes to it in the
 * workbench.
 */
const where = (p: Paper): string =>
  p.arxiv_id ? `https://arxiv.org/abs/${p.arxiv_id.replace(/v\d+$/, '')}`
    : p.doi ? `https://doi.org/${p.doi}`
      : p.url || p.pdf_url || ''

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!)

export async function exportNotePdf(sheet: HTMLElement, title: string, meta: string) {
  const page = sheet.cloneNode(true) as HTMLElement
  // Controls drawn on the sheet are not part of what was written.
  page.querySelectorAll('button, .note-sheet-ties').forEach((el) => el.remove())

  const ids = new Set<string>()
  page.querySelectorAll<HTMLAnchorElement>('a[href]').forEach((a) => {
    const m = /#\/paper\/([A-Za-z0-9_]+)/.exec(a.getAttribute('href') ?? '')
    if (m) ids.add(m[1])
  })
  const papers = new Map<string, Paper>()
  await Promise.all([...ids].map((id) => api.paper(id).then((p) => papers.set(id, p)).catch(() => {})))

  const app = `${location.origin}${location.pathname}`
  page.querySelectorAll<HTMLAnchorElement>('a[href]').forEach((a) => {
    const href = a.getAttribute('href') ?? ''
    const m = /#\/paper\/([A-Za-z0-9_]+)/.exec(href)
    const p = m ? papers.get(m[1]) : undefined
    if (p && where(p)) a.href = where(p)
    else if (href.startsWith('#/')) a.href = `${app}${href}`
    a.target = '_blank'
    a.rel = 'noreferrer'
  })

  const refs = [...ids].map((id) => papers.get(id)).filter((p): p is Paper => !!p)
  const list = refs.length ? `
    <section class="pdf-refs">
      <h2>Papers linked</h2>
      <ol>${refs.map((p) => {
        const url = where(p)
        const who = (p.authors ?? []).slice(0, 3).join(', ') + ((p.authors ?? []).length > 3 ? ' et al.' : '')
        return `<li><span class="t">${esc(plainTitle(p.title))}</span>${who ? ` — ${esc(who)}` : ''}${p.year ? ` (${p.year})` : ''}${url ? `<br><a href="${esc(url)}">${esc(url)}</a>` : ''}</li>`
      }).join('')}</ol>
    </section>` : ''

  // The app's own styles, so the sheet prints as it looks; then print rules.
  const styles = [...document.querySelectorAll('link[rel="stylesheet"], style')].map((n) => n.outerHTML).join('\n')
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>${esc(title)}</title>${styles}
<style>
  @page { size: A4; margin: 16mm 14mm; }
  html, body { background: #fff !important; margin: 0; }
  body { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  .pdf-wrap { max-width: 760px; margin: 0 auto; }
  .pdf-meta { font: 11px system-ui, sans-serif; color: #777; margin: 0 0 14px; padding-bottom: 8px; border-bottom: 1px solid #eee; }
  /* Printed as a page, not as the notebook paper the app draws: white, no
     margin rule, no card edge, ordinary margins. */
  html body .note-sheet {
    box-shadow: none !important; margin: 0 !important; max-width: none !important;
    background: #fff !important; background-image: none !important; border-radius: 0 !important;
    padding: 0 !important; --rule: 26px; font-size: 15.5px;
  }
  html body .note-sheet .markdown h1 { font-size: 26px; line-height: 1.25; margin: 0 0 14px; }
  html body .note-sheet .markdown h2 { font-size: 20px; line-height: 1.3; margin-top: 18px; }
  html body .note-sheet .markdown h3 { font-size: 17px; line-height: 1.3; }
  html body .note-sheet .drawing-view.light { border-color: #ddd; }
  html body .note-sheet .note-sheet-drawing { margin: 0 0 var(--rule); }
  .note-sheet a { color: #2b4fd8 !important; text-decoration: underline; }
  .note-sheet svg, .note-sheet img { max-width: 100% !important; height: auto; }
  .note-sheet h1, .note-sheet h2, .note-sheet h3 { break-after: avoid; }
  .note-sheet pre, .note-sheet figure, .note-sheet-drawing, .md-diagram { break-inside: avoid; }
  .pdf-refs { font: 12px/1.5 system-ui, sans-serif; color: #222; margin-top: 18px; border-top: 1px solid #ddd; padding-top: 10px; }
  .pdf-refs h2 { font-size: 13px; margin: 0 0 6px; }
  .pdf-refs ol { margin: 0; padding-left: 20px; }
  .pdf-refs li { margin-bottom: 6px; }
  .pdf-refs .t { font-weight: 600; }
  .pdf-refs a { color: #2b4fd8; word-break: break-all; }
</style></head>
<body><div class="pdf-wrap"><p class="pdf-meta">${esc(meta)}</p>${page.outerHTML}${list}</div></body></html>`

  // Printed from a frame of its own, so the app is not what gets printed.
  const frame = document.createElement('iframe')
  frame.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0;'
  document.body.appendChild(frame)
  const doc = frame.contentDocument!
  doc.open()
  doc.write(html)
  doc.close()
  const go = () => {
    frame.contentWindow!.focus()
    frame.contentWindow!.print()
    window.setTimeout(() => frame.remove(), 60_000)
  }
  // Fonts and the app's stylesheets have to arrive before it is drawn.
  const ready = frame.contentDocument!.fonts?.ready ?? Promise.resolve()
  window.setTimeout(() => void ready.then(go), 400)
}

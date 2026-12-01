import { useEffect, useMemo, useState } from 'react'
import { api } from '../api'
import { useStore } from '../store'
import type { ShareEntry } from '../types'
import { Segmented } from './controls'
import { Modal, Spinner } from './ui'

/**
 * Send the working set to someone outside the workbench.
 *
 * Each paper goes out with what a stranger needs to decide whether to open it:
 * a link that opens it, who wrote it and when, and one sentence on what it is.
 * The text is generated in the format of where it is going — Markdown for docs
 * and GitHub, Slack's own link syntax, plain text for email, BibTeX for a
 * co-author — and stays editable before it is copied, because a list sent to a
 * colleague usually wants a word of your own on top.
 */

type Format = 'markdown' | 'slack' | 'plain' | 'bibtex'

const FORMATS: { key: Format; label: string; title: string }[] = [
  { key: 'markdown', label: 'Markdown', title: 'Linked titles — docs, GitHub, Notion, Obsidian' },
  { key: 'slack', label: 'Slack', title: 'Slack’s own link syntax' },
  { key: 'plain', label: 'Plain text', title: 'The link on its own line — email, WeChat, anywhere' },
  { key: 'bibtex', label: 'BibTeX', title: 'Citation entries, for a co-author or a .bib file' },
]

function byline(p: ShareEntry, authors: boolean): string {
  return [authors && p.authors, p.year ? String(p.year) : '', p.venue].filter(Boolean).join(' · ')
}

export function render(
  papers: ShareEntry[],
  f: Format,
  o: { intro: string; authors: boolean; descriptions: boolean },
): string {
  if (f === 'bibtex') return papers.map((p) => p.bibtex.trim()).filter(Boolean).join('\n\n')
  const lines: string[] = []
  if (o.intro.trim()) lines.push(o.intro.trim(), '')
  papers.forEach((p, i) => {
    const n = `${i + 1}.`
    const by = byline(p, o.authors)
    const desc = o.descriptions && p.description ? p.description : ''
    if (f === 'markdown') {
      lines.push(`${n} **${p.link ? `[${p.title}](${p.link})` : p.title}**${by ? ` — ${by}` : ''}`)
      if (desc) lines.push(`   ${desc}`)
    } else if (f === 'slack') {
      lines.push(`${n} *${p.link ? `<${p.link}|${p.title}>` : p.title}*${by ? ` — ${by}` : ''}`)
      if (desc) lines.push(`    ${desc}`)
    } else {
      lines.push(`${n} ${p.title}${by ? ` (${by})` : ''}`)
      if (p.link) lines.push(`   ${p.link}`)
      if (desc) lines.push(`   ${desc}`)
    }
    if (i < papers.length - 1) lines.push('')
  })
  return lines.join('\n')
}

export default function ShareModal({
  ids,
  defaultIntro = '',
  onClose,
}: {
  ids: string[]
  defaultIntro?: string
  onClose: () => void
}) {
  const [papers, setPapers] = useState<ShareEntry[] | null>(null)
  const [format, setFormat] = useState<Format>('markdown')
  const [authors, setAuthors] = useState(true)
  const [descriptions, setDescriptions] = useState(true)
  const [intro, setIntro] = useState(defaultIntro)
  const [text, setText] = useState('')
  const [edited, setEdited] = useState(false)
  const toast = useStore((s) => s.toast)

  useEffect(() => {
    api
      .share(ids)
      .then((r) => setPapers(r.papers))
      .catch((e: Error) => {
        toast(e.message, 'err')
        setPapers([])
      })
  }, [ids, toast])

  const generated = useMemo(
    () => (papers ? render(papers, format, { intro, authors, descriptions }) : ''),
    [papers, format, intro, authors, descriptions],
  )
  // A change of format or option writes the text afresh; your own edits stand
  // until then, and the panel says when they are about to be replaced.
  useEffect(() => {
    setText(generated)
    setEdited(false)
  }, [generated])

  const borrowed = papers?.filter((p) => p.source !== 'tldr').length ?? 0
  const noLink = papers?.filter((p) => !p.link).length ?? 0

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text)
      toast(`Copied ${papers?.length ?? 0} paper${papers?.length === 1 ? '' : 's'} — paste it anywhere`, 'ok')
      onClose()
    } catch {
      toast('The browser would not copy. Select the text and copy it by hand.', 'err')
    }
  }

  return (
    <Modal
      title={`Share ${ids.length} paper${ids.length === 1 ? '' : 's'}`}
      onClose={onClose}
      wide
      footer={
        <>
          <span className="tiny faint" style={{ marginRight: 'auto' }}>
            {edited ? 'Edited by hand — changing an option above writes it afresh.' : 'Edit it below before copying if you like.'}
          </span>
          <button className="btn" onClick={onClose}>
            Cancel
          </button>
          <button className="btn primary" onClick={copy} disabled={!papers || !text.trim()}>
            Copy
          </button>
        </>
      }
    >
      <div className="share-opts">
        <Segmented label="Format" value={format} onChange={setFormat} options={FORMATS} />
        {format !== 'bibtex' && (
          <>
            <label className="share-check">
              <input type="checkbox" checked={authors} onChange={(e) => setAuthors(e.target.checked)} /> authors
            </label>
            <label className="share-check">
              <input type="checkbox" checked={descriptions} onChange={(e) => setDescriptions(e.target.checked)} />{' '}
              one-line description
            </label>
          </>
        )}
      </div>
      {format !== 'bibtex' && (
        <input
          className="input share-intro"
          placeholder="An opening line, optional — e.g. “A few papers on self-evolving agents worth a look:”"
          value={intro}
          onChange={(e) => setIntro(e.target.value)}
        />
      )}
      {papers === null ? (
        <Spinner label="gathering" />
      ) : (
        <textarea
          className="input share-text mono"
          value={text}
          onChange={(e) => {
            setText(e.target.value)
            setEdited(true)
          }}
          spellCheck={false}
        />
      )}
      {papers && format !== 'bibtex' && descriptions && (borrowed > 0 || noLink > 0) && (
        <div className="tiny faint share-note">
          {borrowed > 0 &&
            `${borrowed} ${borrowed === 1 ? 'has' : 'have'} no AI read yet, so the description is the abstract's first sentence. `}
          {noLink > 0 && `${noLink} ${noLink === 1 ? 'has' : 'have'} no DOI, arXiv id or link.`}
        </div>
      )}
    </Modal>
  )
}

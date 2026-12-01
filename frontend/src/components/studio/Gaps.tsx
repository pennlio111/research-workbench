import { useEffect, useMemo, useState } from 'react'
import { api } from '../../api'
import { useStore, withToast } from '../../store'
import type { Job, PaperCite, Source } from '../../types'
import { CitationKey, CitedMarkdown } from '../Cited'
import { Modal } from '../ui'

/**
 * Reading across the papers: what the set establishes, where its members
 * disagree, and what none of them attempt.
 *
 * Not a tab of its own any more. It is a source of clues: the board runs it,
 * the uncovered ground and the disagreements become clues to think from, and
 * the whole cited report is one click away for when a clue needs checking.
 */

interface GapResult {
  content: string
  sources: Source[]
  papers: PaperCite[]
}

const gapResult = (result: Record<string, unknown>): GapResult => ({
  content: String(result.content ?? ''),
  sources: (result.sources as Source[]) ?? [],
  papers: (result.papers as PaperCite[]) ?? [],
})

/** The finished run a project's map should be showing: its own newest one. */
const lastGap = (rows: Job[], projectId: string): Job | null =>
  rows.find((j) => j.kind === 'gap_analysis' && j.project_id === projectId && j.status === 'done' && j.result?.content) ?? null

/** The bullets (or paragraphs) under one heading of the report, tags removed. */
function section(md: string, heading: RegExp): string[] {
  const out: string[] = []
  let inside = false
  let para = ''
  const flush = () => {
    const t = para.replace(/\[[SP]\d+(?:[,\s]*[SP]?\d+)*\]/g, '').replace(/\*\*/g, '').replace(/\s+/g, ' ').trim()
    if (t.length > 12) out.push(t)
    para = ''
  }
  for (const line of md.split('\n')) {
    if (/^#{1,4}\s/.test(line)) {
      flush()
      inside = heading.test(line)
      continue
    }
    if (!inside) continue
    if (/^\s*([-*•]|\d+[.)])\s+/.test(line)) {
      flush()
      para = line.replace(/^\s*([-*•]|\d+[.)])\s+/, '')
    } else if (!line.trim()) flush()
    else para += ` ${line.trim()}`
  }
  flush()
  return out
}

export function useGapReport(projectId: string, paperIds: string[]) {
  const jobs = useStore((s) => s.jobs)
  const [seed, setSeed] = useState<Job | null>(null)
  const [jobId, setJobId] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const job = jobs.find((j) => j.id === jobId)
  const running = busy || (!!jobId && job?.status !== 'done' && job?.status !== 'error')

  useEffect(() => {
    if (job?.status === 'done' || job?.status === 'error') setJobId(null)
  }, [job?.status])

  // The polled feed carries only the last few dozen jobs across the whole
  // workbench; ask for this project's own history once, so an older report
  // still comes back.
  useEffect(() => {
    let alive = true
    setSeed(null)
    api.jobs(projectId, 40).then((r) => alive && setSeed(lastGap(r.jobs, projectId))).catch(() => undefined)
    return () => {
      alive = false
    }
  }, [projectId])

  const live = useMemo(() => lastGap(jobs, projectId), [jobs, projectId])
  const last = !live || (seed && seed.created_at > live.created_at) ? seed : live
  const report = useMemo(() => (last ? gapResult(last.result) : null), [last])
  const points = useMemo(() => report?.content ? {
    gaps: section(report.content, /uncovered|nobody|none of them/i),
    clashes: section(report.content, /disagree/i).filter((t) => !/do not disagree|no disagreement/i.test(t)),
  } : null, [report])

  const run = async () => {
    setBusy(true)
    const r = await withToast(api.gapAnalysis({ project_id: projectId, paper_ids: paperIds }))
    setBusy(false)
    if (r?.job_id) {
      setJobId(r.job_id)
      useStore.getState().toast('Reading across the papers — the clues update when it is done', 'ok')
    }
  }

  return { report, points, last, running, run }
}

export function GapReportModal({ report, detail, onClose }: { report: GapResult; detail?: string; onClose: () => void }) {
  return (
    <Modal title="Across the papers" wide onClose={onClose}
      footer={<button className="btn" onClick={onClose}>Close</button>}>
      {detail && <div className="tiny faint" style={{ marginBottom: 12 }}>{detail}</div>}
      <CitedMarkdown sources={report.sources} papers={report.papers}>{report.content}</CitedMarkdown>
      <CitationKey text={report.content} sources={report.sources} papers={report.papers} />
    </Modal>
  )
}

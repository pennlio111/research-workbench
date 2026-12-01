import { useState } from 'react'
import { Link } from 'react-router-dom'
import { projectPath } from '../nav'
import { useStore } from '../store'
import type { Idea, Paper, Project } from '../types'

/**
 * The walk-through, on the tutorial project's Overview.
 *
 * Eight stops, each a page to open and one thing to try there, in the order the
 * work goes: where the project stands, what was tried, reading, brainstorming,
 * planning, testing a plan. Opening a stop ticks it off; the ticks are kept in
 * this browser only. The steps that need a model say so, and the rest work
 * without a key — someone trying the app should not have to buy credit to see
 * what it does.
 */

const DONE = 'wb.tour.done'
const HIDDEN = 'wb.tour.hidden'

function readSet(): Set<number> {
  try {
    return new Set(JSON.parse(localStorage.getItem(DONE) || '[]') as number[])
  } catch {
    return new Set()
  }
}

function save(key: string, value: string) {
  try {
    localStorage.setItem(key, value)
  } catch {
    /* private window: the ticks just do not survive a reload */
  }
}

export default function Tour({ project, papers, ideas, onDelete }: {
  project: Project
  papers: Paper[]
  ideas: Idea[]
  onDelete: () => void
}) {
  const hasKey = !!useStore((s) => s.health?.any_provider)
  const [done, setDone] = useState(readSet)
  const [hidden, setHidden] = useState(() => {
    try {
      return localStorage.getItem(HIDDEN) === '1'
    } catch {
      return false
    }
  })
  const grokking = papers.find((p) => p.title.startsWith('Grokking'))
  const plan = ideas.find((i) => i.after && !i.promoted_node)
  const p = (s: string) => projectPath(project, s)

  const steps: { title: string; to?: string; ai?: boolean; body: React.ReactNode }[] = [
    {
      title: 'Read the overview',
      body: <>You are here. The top line says where the project stands; each tile opens a part of it. In <b>Reading</b> below, drag <i>Progress measures…</i> from <i>To read</i> to <i>Reading</i>.</>,
    },
    {
      title: 'Walk the trajectory',
      to: p('trajectory'),
      body: <>Four experiments: a dead end, a win, an insight and an abandoned branch. Click a card to see what it found and what is still open. The <b>dashed</b> card after S3 is a plan, not yet done.</>,
    },
    {
      title: 'Read a paper',
      to: grokking ? `/paper/${grokking.id}` : p('library'),
      body: <>Opening it fetches the PDF from arXiv (a few seconds). Set where the reading stands with the status pill at the top, then select a sentence, and press <b>💡 idea</b>: it goes to the Studio as an orange <i>intuition</i>.</>,
    },
    {
      title: 'Brainstorm in the Studio',
      to: p('studio'),
      body: <>Press <b>⊕</b> on the orange sticky and on a <i>learned</i> item to put them on the table, pick a lens (try <i>Combine</i>), and write a line on the pad. <b>Save as idea</b> works without a model; <b>Guide</b> has a worked example.</>,
    },
    {
      title: 'Put an idea on the roadmap',
      to: p('studio'),
      body: <>In the Studio, drag a spark onto <b>S3</b> in the roadmap. It becomes a dashed planned step, hung off what the project already knows. It shows on the Trajectory too.</>,
    },
    {
      title: 'Stress-test a plan',
      to: plan ? `${p('trajectory')}?node=plan:${plan.id}` : p('trajectory'),
      ai: true,
      body: <>Open the plan <i>{plan?.title ?? 'Curriculum by carry-chain length'}</i> and press <b>Stress-test</b>. Critics argue it, and the synthesis can add its actions back to the board.</>,
    },
    {
      title: 'Connect a model',
      to: '/settings',
      body: <>Add a key under <b>Providers</b> (DeepSeek, OpenAI, Anthropic, or a local model). It turns on summaries, guided reading, <i>Brainstorm with AI</i> and stress-tests.{hasKey && <> <span className="tour-ok">You have one.</span></>}</>,
    },
    {
      title: 'Make it yours',
      to: '/',
      body: <>Start a project from <b>Home</b>, or add papers to the <b>Library</b> by arXiv id, DOI or PDF. When you are done here, <button className="linkish" onClick={onDelete}>delete this tutorial</button>.</>,
    },
  ]

  const tick = (i: number) => {
    const next = new Set(done).add(i)
    setDone(next)
    save(DONE, JSON.stringify([...next]))
  }
  const hide = (h: boolean) => {
    setHidden(h)
    save(HIDDEN, h ? '1' : '0')
  }

  if (hidden) {
    return (
      <button className="btn ghost tiny tour-show" onClick={() => hide(false)}>
        Show the walk-through · {done.size}/{steps.length}
      </button>
    )
  }

  return (
    <section className="tour" aria-label="Walk-through">
      <header className="tour-head">
        <div>
          <h2>Walk-through</h2>
          <p>A made-up project to learn the workbench on. Eight stops, about ten minutes. Steps marked <span className="tour-ai">AI</span> need a model key.</p>
        </div>
        <span className="tour-progress">{done.size}/{steps.length}</span>
        <button className="btn ghost tiny" onClick={() => hide(true)}>Hide</button>
      </header>
      <ol className="tour-steps">
        {steps.map((s, i) => (
          <li key={s.title} className={done.has(i) ? 'done' : ''}>
            <button className="tour-tick" aria-label={done.has(i) ? 'done' : 'mark done'} onClick={() => tick(i)}>
              {done.has(i) ? '✓' : i + 1}
            </button>
            <div>
              <div className="tour-title">
                {s.to ? <Link to={s.to} onClick={() => tick(i)}>{s.title} →</Link> : s.title}
                {s.ai && <span className="tour-ai">AI</span>}
              </div>
              <p>{s.body}</p>
            </div>
          </li>
        ))}
      </ol>
    </section>
  )
}

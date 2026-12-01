/** The kinds of model work that can each be routed to a provider — shared by
 *  Settings › Routing and the model status panel, so both say the same. */
export const TASKS: { key: string; label: string; hint: string }[] = [
  { key: 'summarize', label: 'Summaries', hint: 'One-pagers, plain-language notes. High volume, low difficulty — the natural job for the local box.' },
  { key: 'analyze', label: 'Advance parsing', hint: 'Reads each paper as prior state → action → observation. Structured JSON out; benefits from a stronger model.' },
  { key: 'brainstorm', label: 'Idea generation', hint: 'Proposes next moves from the papers and the trajectory.' },
  { key: 'discussion', label: 'Agent discussion: challenger & judge (beta)', hint: 'Finds the weakest part of an idea and judges each fix; also the full panel review. Studio › Agent discussion, or Stress-test on an idea.' },
  { key: 'propose', label: 'Agent discussion: proposer (beta)', hint: 'Revises the idea one objection at a time, or defends it. Many small drafts — the local box suits it.' },
  { key: 'discover', label: 'Discover feed', hint: 'The weekly finds for each project on Home: screening recent papers and a quick comment on each. Search-heavy reading — the hosted model.' },
  { key: 'label', label: 'Cluster naming', hint: 'Short labels for paper groups. Cheap.' },
  { key: 'log', label: 'Logging steps', hint: 'A note about what you just did, put into the log as a trajectory step. Your own words given shape — light work.' },
  { key: 'guide', label: 'Guided reading', hint: 'The story and the beacons a paper is read with, built in the background when it is opened.' },
  { key: 'rewrite', label: 'Rewrite & tighten', hint: 'The ✦ on long text boxes: your own words, edited. Light and waited on — left on default it uses the local model when there is one.' },
  { key: 'ask', label: 'Ask', hint: 'Answers to your questions while reading — you are waiting on these, so the fastest model that is good enough.' },
  {
    key: 'translate',
    label: 'Translation',
    hint: 'Puts a paper into Chinese, keeping its layout, figures and formulas. Faithfulness shows — keep a hosted model here.',
  },
  {
    key: 'vision',
    label: 'Pictures',
    hint:
      'Which model is shown a screenshot attached to a question. Less a preference than a fact ' +
      'about what is installed — most models cannot see one at all. Left on default, the ' +
      'workbench sends the picture to whichever configured model can read it.',
  },
]

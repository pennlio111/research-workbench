import { useUrlState } from '../nav'
import Themes from './Themes'
import Evolution from './Evolution'
import People from './People'
import { Segmented } from '../components/controls'

type Mode = 'groups' | 'evolution' | 'people'

/**
 * The papers, mapped two ways: what sits near what (proximity), and what grew
 * out of what, over time.
 *
 * There used to be a third, the lineage forest: an edge only where a parsed
 * reference resolved to another paper here. "Over time" draws the same
 * who-grew-from-whom — from the parse, the citations and the papers each one
 * names as its predecessors, including ones not collected yet — on a real time
 * axis, so the forest had nothing left of its own. Old links to it land there.
 *
 * The switch lives inside each view's own toolbar rather than above it, so
 * neither gains a second header bar and the two feel like one surface with a
 * setting, which is what they are.
 */
export default function PapersMap() {
  // In the URL rather than in a hook, so switching maps is a step back can
  // undo — and so a map you are looking at survives a reload and a link.
  const [asked, setMode] = useUrlState<Mode | 'lineage'>('map', 'groups')
  const mode: Mode = asked === 'lineage' ? 'evolution' : asked

  const modeSwitch = (
    <Segmented label="Map" value={mode} onChange={setMode}
      options={[
        { key: 'groups', label: 'proximity', title: 'what sits near what, and why' },
        { key: 'evolution', label: 'over time', title: 'lines of work as trees in time: what grew out of what, and when' },
        { key: 'people', label: 'people', title: 'who wrote what: authors or labs, tied by the papers they wrote together, over the years' },
      ]} />
  )

  if (mode === 'people') return <People modeSwitch={modeSwitch} />
  return mode === 'evolution' ? <Evolution modeSwitch={modeSwitch} /> : <Themes modeSwitch={modeSwitch} />
}

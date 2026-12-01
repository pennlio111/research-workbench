/**
 * ⌘K is one Find box with two ways of finding:
 *
 *   Go to  — a thing by what it is called: a paper, a note, a question, a
 *            project, a view, an action (Palette)
 *   Text   — a string wherever it occurs: every line of every paper, mark,
 *            note and idea (Grep)
 *
 * Tab moves between them and keeps what you typed. ⌘F outside the reader
 * opens Text; in the reader ⌘F is find-in-this-paper and ⌘⇧F opens Text.
 */
export type FindMode = 'go' | 'text'

export default function FindModes({ mode, onSwitch }: { mode: FindMode; onSwitch: () => void }) {
  return (
    <div className="find-modes" role="tablist" aria-label="Find">
      <button role="tab" aria-selected={mode === 'go'} className={`find-mode${mode === 'go' ? ' on' : ''}`}
        onMouseDown={(e) => e.preventDefault()} onClick={() => mode !== 'go' && onSwitch()}
        title="Go to a paper, note, question, project or view by its name">Go to</button>
      <button role="tab" aria-selected={mode === 'text'} className={`find-mode${mode === 'text' ? ' on' : ''}`}
        onMouseDown={(e) => e.preventDefault()} onClick={() => mode !== 'text' && onSwitch()}
        title="Exact text, everywhere: every line of every paper, mark, note and idea">Text everywhere</button>
      <span className="find-mode-key"><kbd>⇥</kbd> switch · <kbd>⌘K</kbd></span>
    </div>
  )
}

/* The windows-and-tabs rules (src/desk.ts), played through every case:
   npm run check:desk. Runs the real module in Node with a stand-in window. */
const store: Record<string, string> = {}
;(globalThis as any).localStorage = { getItem: (k: string) => store[k] ?? null, setItem: (k: string, v: string) => { store[k] = v }, removeItem: (k: string) => { delete store[k] } }
;(globalThis as any).CustomEvent = class { constructor(public type: string, public init?: unknown) {} }
const w: any = { dispatchEvent() {}, addEventListener() {}, removeEventListener() {}, location: { set hash(h: string) { navigate(h.replace(/^#/, '')) } } }
w.self = w; w.top = w
;(globalThis as any).window = w

const D = await import('../src/desk')
let main = '/'
const navigate = (to: string) => { main = to; D.visit(to, to.replace(/^\/paper\//, '')) }
const P = (id: string) => `/paper/${id}`
const key = (id: string) => `paper:${id}`
const tabs = () => D.deskTabs().map((t: any) => t.key)
const panes = () => (D.splitNow()?.panes ?? []).map((p: any) => D.tabFor(p.path).key)
let fails = 0
const check = (name: string) => {
  const shown = [D.tabFor(main).key, ...panes()]
  const missing = shown.filter((k) => k !== 'home' && !tabs().includes(k))
  if (missing.length) { fails++; console.log(`✗ ${name}: on screen without a tab: ${missing}`) }
}
const expect = (name: string, ok: boolean, detail = '') => { if (!ok) { fails++; console.log(`✗ ${name} ${detail}`) } else console.log(`✓ ${name}`) }
const reset = () => {
  for (const t of D.deskTabs()) D.close(t.key)
  for (const p of D.splitNow()?.panes ?? []) D.closePane(p.id)
  D.setActiveView(null); navigate('/')
}


const tab = (k: string) => D.deskTabs().find((t: any) => t.key === k)!
const again = (id: string) => D.openSplit(P(id), id + ' (again)', undefined, true)

// 1. compare: this paper again, beside; then close the paper's tab
reset(); navigate(P('p1')); again('p1')
expect('1 compare opens p1 in a second window', D.windowsOf(key('p1')).length === 2)
navigate(P('p2')); check('1a')
expect('1a another paper is a tab in window 1; the compare window stays', main === P('p2') && panes().join() === key('p1'))
D.closeTab(key('p1'), navigate); check('1b')
expect('1b closing p1 closes its compare window', panes().length === 0 && main === P('p2') && !tabs().includes(key('p1')))

// 2. another page asked for "beside" opens as a tab, never a window
reset(); navigate(P('a')); D.openSplit(P('b'), 'b'); check('2')
expect('2 a different page opens as a tab', main === P('b') && panes().length === 0 && tabs().includes(key('a')))

// 3. openPage (search, links): a tab
reset(); navigate(P('a')); D.openPage(P('c'), 'c', navigate); check('3')
expect('3 found page opens as a tab', main === P('c') && panes().length === 0)

// 4. close window 1's tab while comparing another paper: the compare window moves up
reset(); navigate(P('a')); again('a'); navigate(P('b')); D.closeTab(key('b'), navigate); check('4')
expect('4 neighbour shown; a still compared', main === P('a') || main.startsWith(P('a')), `main=${main}`)

// 5. closing a paper goes back to the page it was opened from; Home stays
reset(); navigate(P('x')); D.closeTab(key('x'), navigate)
expect('5a opened from Home: back to Home', main === '/', `main=${main}`)
reset(); navigate('/p/demo/library'); navigate(P('a')); D.closeTab(key('a'), navigate)
expect('5b opened from a project page: back to that page', main === '/p/demo/library', `main=${main}`)
D.closeTab('home', navigate)
expect('5c the Home tab cannot be closed', tabs().includes('home'))

// 6. clicking a tab: shown in window 1; one on screen moves nothing
reset(); navigate(P('a')); navigate(P('y')); D.showTab(tab(key('a')), navigate); check('6')
expect('6 tab click switches window 1', main === P('a') && panes().length === 0)
again('a'); const before = [main, ...panes()].join(); D.showTab(tab(key('a')), navigate)
expect('6b on-screen tab: nothing moves', [main, ...panes()].join() === before)

// 7. pinned tab: stays in the bar; other tabs still open
reset(); navigate(P('a')); D.togglePin(key('a')); navigate(P('z')); check('7')
expect('7 pinned tab kept, other page shown', main === P('z') && tabs().includes(key('a')) && panes().length === 0)

// 8. compare twice is a toggle via the reader; a second "again" adds at most one more
reset(); navigate(P('a')); again('a'); again('a'); again('a'); check('8')
expect('8 at most three windows', panes().length <= 2)

// 9. off-screen tab closed: windows untouched
reset(); navigate(P('q')); navigate(P('a')); again('a'); D.closeTab(key('q'), navigate); check('9')
expect('9 off-screen tab closed only', main === P('a') && panes().length === 1 && !tabs().includes(key('q')))

// 10. ⌘-click a tab: two different papers side by side
reset(); navigate(P('a')); navigate(P('b')); navigate(P('a'))
D.openSplit(P('b'), 'b', undefined, true); check('10')
expect('10 ⌘-click opens a different paper beside', main === P('a') && panes().join() === key('b'))
D.closeTab(key('b'), navigate); check('10b')
expect('10b closing it closes its window', panes().length === 0 && main === P('a'))

// 11. the active window takes what you open: yellow (window 2) active
reset(); navigate(P('a')); navigate(P('n')); navigate(P('a')); D.openSplit(P('b'), 'b', undefined, true)
const yellow = D.splitNow()!.panes[0].id
D.setActiveView(yellow)
D.showTab(tab(key('n')), navigate); check('11a')
expect('11a tab click fills the active (yellow) window', main === P('a') && panes().join() === key('n'), `main=${main} panes=${panes()}`)
D.openPage(P('s'), 's', navigate); check('11b')
expect('11b search (⌘K) fills the active window', main === P('a') && panes().join() === key('s'), `panes=${panes()}`)
D.setActiveView(0); D.openPage(P('t'), 't', navigate); check('11c')
expect('11c with blue active, window 1 is filled', main === P('t') && panes().join() === key('s'))
D.setActiveView(yellow); D.togglePin(key('s')); D.openPage(P('u'), 'u', navigate); check('11d')
expect('11d active window pinned: window 1 takes it instead', main === P('u') && panes().join() === key('s'), `main=${main} panes=${panes()}`)

// 12. pinned tabs stay first, in pin order; new tabs open at the end
reset(); navigate(P('a')); navigate(P('b')); navigate(P('c'))
D.togglePin(key('c')); D.togglePin(key('a'))
navigate(P('d')); navigate(P('e')); navigate(P('a'))
const bar = () => { const t = D.deskTabs().filter((x: any) => x.kind === 'paper'); return [...t.filter((x: any) => x.pinned), ...t.filter((x: any) => !x.pinned)].map((x: any) => x.key.slice(6)).join(',') }
expect('12 pinned first in pin order, others as opened', bar() === 'c,a,b,d,e', bar())
D.togglePin(key('c'))
expect('12b unpinned joins the others, pinned order kept', bar() === 'a,c,b,d,e', bar())
expect('12c opening a page while a pinned tab is in front: view moves, pin stays', (navigate(P('f')), main === P('f') && tabs().includes(key('a'))))

console.log(fails ? `\n${fails} FAILED` : '\nall passed')

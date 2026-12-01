/**
 * Maths in a diagram's labels, drawn as text.
 *
 * The diagram is an SVG made of <text>, so KaTeX cannot draw into it (and a
 * <foreignObject> would not survive the PNG export). Models write maths in
 * labels three ways — TeX (`\pi_{\theta}`), TeX that JSON already mangled
 * (`\t` + `heta`), and plain names (`pi_old`, `theta <- theta`) — and all three
 * become the same thing here: Greek letters and symbols as Unicode, with
 * subscripts and superscripts as smaller, shifted runs.
 *
 * A converted label is a plain string in which a subscript sits between
 * SUB…END and a superscript between SUP…END, so wrapping and measuring can
 * treat it as text and only drawing needs to know about the runs.
 */

const SUB = '\u0001'
const SUP = '\u0003'
const END = '\u0002'

const GREEK: Record<string, string> = {
  alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', epsilon: 'ε', varepsilon: 'ε', zeta: 'ζ',
  eta: 'η', theta: 'θ', vartheta: 'ϑ', iota: 'ι', kappa: 'κ', lambda: 'λ', mu: 'μ', nu: 'ν',
  xi: 'ξ', pi: 'π', rho: 'ρ', sigma: 'σ', tau: 'τ', upsilon: 'υ', phi: 'φ', varphi: 'φ',
  chi: 'χ', psi: 'ψ', omega: 'ω',
  Gamma: 'Γ', Delta: 'Δ', Theta: 'Θ', Lambda: 'Λ', Xi: 'Ξ', Pi: 'Π', Sigma: 'Σ',
  Phi: 'Φ', Psi: 'Ψ', Omega: 'Ω',
}

const SYMBOLS: Record<string, string> = {
  leftarrow: '←', gets: '←', rightarrow: '→', to: '→', leftrightarrow: '↔', Rightarrow: '⇒',
  Leftarrow: '⇐', mapsto: '↦', le: '≤', leq: '≤', ge: '≥', geq: '≥', neq: '≠', ne: '≠',
  approx: '≈', sim: '∼', propto: '∝', equiv: '≡', cdot: '·', times: '×', div: '÷', pm: '±',
  sum: 'Σ', prod: 'Π', int: '∫', nabla: '∇', partial: '∂', infty: '∞', in: '∈', notin: '∉',
  subset: '⊂', cup: '∪', cap: '∩', forall: '∀', exists: '∃', mid: '|', vert: '|', Vert: '‖',
  ldots: '…', cdots: '⋯', dots: '…', sqrt: '√', star: '⋆', ast: '∗', circ: '∘', top: '⊤',
  langle: '⟨', rangle: '⟩', lVert: '‖', rVert: '‖', quad: ' ', qquad: ' ', ell: 'ℓ',
  log: 'log', exp: 'exp', min: 'min', max: 'max', arg: 'arg', argmax: 'argmax', argmin: 'argmin',
  KL: 'KL', E: '𝔼', left: '', right: '', big: '', Big: '', displaystyle: '',
}

const ACCENTS: Record<string, string> = {
  hat: '̂', widehat: '̂', bar: '̄', overline: '̄', tilde: '̃',
  widetilde: '̃', dot: '̇', ddot: '̈', vec: '⃗',
}

const WRAPPERS = ['text', 'textrm', 'textit', 'textbf', 'mathrm', 'mathbf', 'mathit', 'mathsf',
  'mathcal', 'mathbb', 'operatorname', 'boldsymbol', 'bm']

/** Every command name this understands — used to rescue backslashes JSON ate. */
const KNOWN = new Set([...Object.keys(GREEK), ...Object.keys(SYMBOLS), ...Object.keys(ACCENTS),
  ...WRAPPERS, 'frac', 'dfrac', 'tfrac'])

/**
 * Before JSON.parse: `"\theta"` is a tab and `heta`, `"\rho"` a carriage
 * return. A backslash that opens a TeX command this knows is doubled so it
 * survives as a backslash.
 */
export function escapeTex(json: string): string {
  return json.replace(/(\\+)([A-Za-z]+)/g, (all, slashes: string, name: string) => {
    if (slashes.length % 2 === 0) return all
    return KNOWN.has(name) ? `${slashes}\\${name}` : all
  })
}

const BARE_GREEK = new RegExp(
  '(?<![A-Za-z\\\\])(alpha|beta|gamma|delta|epsilon|theta|lambda|sigma|rho|tau|phi|psi|omega|' +
    'eta|mu|pi|kappa|zeta|chi|Gamma|Delta|Theta|Lambda|Sigma|Phi|Psi|Omega)(?![A-Za-z])',
  'g',
)

/** The braced group starting at `s[i]` (which is `{`): its content and the index after it. */
function group(s: string, i: number): [string, number] {
  let depth = 0
  for (let j = i; j < s.length; j++) {
    if (s[j] === '{') depth++
    else if (s[j] === '}' && --depth === 0) return [s.slice(i + 1, j), j + 1]
  }
  return [s.slice(i + 1), s.length]
}

/** One argument of a command: a braced group, or the next single character. */
function arg(s: string, i: number): [string, number] {
  while (s[i] === ' ') i++
  if (s[i] === '{') return group(s, i)
  if (s[i] === '\\') {
    const m = /^\\[A-Za-z]+/.exec(s.slice(i))
    if (m) return [m[0], i + m[0].length]
  }
  return [s[i] ?? '', i + 1]
}

/** TeX commands → Unicode, recursively; `_` and `^` are left for later. */
function commands(s: string): string {
  let out = ''
  let i = 0
  while (i < s.length) {
    const ch = s[i]
    if (ch !== '\\') {
      out += ch
      i++
      continue
    }
    const m = /^\\([A-Za-z]+)/.exec(s.slice(i))
    if (!m) {
      // \{ \} \, \; \! \| and friends
      const next = s[i + 1] ?? ''
      out += next === '|' ? '‖' : /[,;:! ]/.test(next) ? ' ' : next
      i += 2
      continue
    }
    const name = m[1]
    i += m[0].length
    if (name in GREEK) out += GREEK[name]
    else if (name in ACCENTS) {
      const [a, j] = arg(s, i)
      out += commands(a) + ACCENTS[name]
      i = j
    } else if (name === 'frac' || name === 'dfrac' || name === 'tfrac') {
      const [a, j] = arg(s, i)
      const [b, k] = arg(s, j)
      const wrapA = /[\s+\-−]/.test(a) ? `(${commands(a)})` : commands(a)
      const wrapB = /[\s+\-−]/.test(b) ? `(${commands(b)})` : commands(b)
      out += `${wrapA}/${wrapB}`
      i = k
    } else if (WRAPPERS.includes(name)) {
      const [a, j] = arg(s, i)
      out += name === 'mathbb' && a === 'E' ? '𝔼' : name === 'mathbb' && a === 'R' ? 'ℝ' : commands(a)
      i = j
    } else if (name in SYMBOLS) out += SYMBOLS[name]
    else out += name
  }
  return out
}

/** The content of a sub/superscript, flattened: no nesting, no braces. */
function flat(s: string): string {
  return s.replace(/[{}]/g, '').replace(/[_^]/g, '').replace(/ /g, ' ')
}

const SCRIPT_BASE = '[A-Za-z0-9\\u0370-\\u03ff\\u2100-\\u214f𝔼)\\]|*][\\u0300-\\u036f\\u20d7]?'

function scripts(s: string): string {
  // x_{...} / x^{...} — braced, any base.
  s = s.replace(new RegExp(`(${SCRIPT_BASE})([_^])\\{([^{}]*(?:\\{[^{}]*\\}[^{}]*)*)\\}`, 'gu'),
    (_, base: string, op: string, body: string) => `${base}${op === '_' ? SUB : SUP}${flat(body)}${END}`)
  // x_t, pi_old — only when the base is a single symbol, so snake_case words
  // like log_prob stay as they are.
  s = s.replace(new RegExp(`(?<![A-Za-z])(${SCRIPT_BASE})_([A-Za-z0-9\\u0370-\\u03ff']+)`, 'gu'),
    (_, base: string, body: string) => `${base}${SUB}${body}${END}`)
  // x^2, a^*, theta^T
  s = s.replace(new RegExp(`(${SCRIPT_BASE})\\^([A-Za-z0-9\\u0370-\\u03ff*'+\\-−]+)`, 'gu'),
    (_, base: string, body: string) => `${base}${SUP}${body}${END}`)
  return s
}

/** A label as the model wrote it → the string the diagram draws. */
export function mathify(raw: string): string {
  if (!raw) return raw
  const tex = /[\\$]/.test(raw)
  let s = raw
    // What JSON did to an unrescued backslash: \t \r \b \f \n swallowed theirs.
    .replace(/\t(?=(?:heta|au|imes|ilde|ext|o\b|op\b))/g, '\\t')
    .replace(/\r(?=(?:ho|ightarrow))/g, '\\r')
    .replace(/\x08(?=(?:eta|ar|ig))/g, '\\b')
    .replace(/\x0c(?=rac)/g, '\\f')
    .replace(/\n(?=(?:abla|eq|u\b|ot))/g, '\\n')
    .replace(/\$+|\\\(|\\\)|\\\[|\\\]/g, '')
  s = commands(s)
  s = s.replace(BARE_GREEK, (w) => GREEK[w])
  s = s
    .replace(/<->/g, '↔')
    .replace(/<-/g, '←')
    .replace(/->/g, '→')
    .replace(/=>/g, '⇒')
    .replace(/<=/g, '≤')
    .replace(/>=/g, '≥')
    .replace(/!=/g, '≠')
  s = scripts(s)
  if (tex) s = s.replace(/[{}]/g, '')
  return s.replace(/\s+/g, ' ').trim()
}

export interface Run {
  text: string
  script?: 'sub' | 'sup'
}

export function runs(s: string): Run[] {
  const out: Run[] = []
  let i = 0
  while (i < s.length) {
    const ch = s[i]
    if (ch === SUB || ch === SUP) {
      const end = s.indexOf(END, i + 1)
      const stop = end < 0 ? s.length : end
      out.push({ text: s.slice(i + 1, stop), script: ch === SUB ? 'sub' : 'sup' })
      i = stop + 1
    } else {
      let j = i
      while (j < s.length && s[j] !== SUB && s[j] !== SUP) j++
      out.push({ text: s.slice(i, j).replace(new RegExp(END, 'g'), '') })
      i = j
    }
  }
  return out.filter((r) => r.text)
}

/** The label without its markers — for aria-labels, titles and file names. */
export function plain(s: string): string {
  return runs(s).map((r) => (r.script === 'sub' ? `_${r.text}` : r.script === 'sup' ? `^${r.text}` : r.text)).join('')
}

/** How many average characters wide it draws: scripts are smaller. */
export function visibleLength(s: string): number {
  return runs(s).reduce((n, r) => n + [...r.text.replace(/[̀-ͯ⃗]/g, '')].length * (r.script ? 0.72 : 1), 0)
}

/** Uppercase the words, not the maths: π stays π, θ_old stays θ_old. */
export function upper(s: string): string {
  return runs(s)
    .map((r) => (r.script ? (r.script === 'sub' ? SUB : SUP) + r.text + END : r.text.replace(/[a-z]+/g, (w) => w.toUpperCase())))
    .join('')
}

/** Inside an SVG <text>. */
export function SvgMath({ text, size }: { text: string; size: number }) {
  const rs = runs(text)
  let shift = 0
  return (
    <>
      {rs.map((r, i) => {
        // In pixels, not em: a tspan's em is its own (smaller) size.
        const want = r.script === 'sub' ? size * 0.3 : r.script === 'sup' ? -size * 0.4 : 0
        const dy = want - shift
        shift = want
        return (
          <tspan key={i} dy={dy || undefined} fontSize={r.script ? size * 0.74 : undefined}>
            {r.text}
          </tspan>
        )
      })}
    </>
  )
}

/** In HTML: the card, the title. */
export function HtmlMath({ text }: { text: string }) {
  return (
    <>
      {runs(text).map((r, i) =>
        r.script === 'sub' ? <sub key={i}>{r.text}</sub> : r.script === 'sup' ? <sup key={i}>{r.text}</sup> : <span key={i}>{r.text}</span>,
      )}
    </>
  )
}

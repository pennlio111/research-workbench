/**
 * A title as text: its LaTeX made readable. "From $r$ to $Q^*$" reads
 * "From r to Q*", "$\alpha$-Zero" reads "α-Zero". For tabs, headers and lists,
 * where a formula cannot be typeset and its markup is only noise.
 */
const GREEK: Record<string, string> = {
  alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', epsilon: 'ε', eta: 'η', theta: 'θ', lambda: 'λ', mu: 'μ',
  pi: 'π', rho: 'ρ', sigma: 'σ', tau: 'τ', phi: 'φ', chi: 'χ', psi: 'ψ', omega: 'ω', Delta: 'Δ', Sigma: 'Σ', Phi: 'Φ', Omega: 'Ω',
  infty: '∞', cdot: '·', times: '×', le: '≤', ge: '≥', leq: '≤', geq: '≥', to: '→', rightarrow: '→',
}
const SUP: Record<string, string> = { 0: '⁰', 1: '¹', 2: '²', 3: '³', 4: '⁴', 5: '⁵', 6: '⁶', 7: '⁷', 8: '⁸', 9: '⁹', '+': '⁺', '-': '⁻', n: 'ⁿ' }

export function plainTitle(t: string): string {
  // A note's first line is often a Markdown heading or quote: "### …", "> …".
  t = (t || '').replace(/^\s*(#{1,6}|>+)\s*/, '').replace(/\*\*|__/g, '')
  if (!t || !t.includes('$')) return t
  return t.replace(/\$([^$]+)\$/g, (_m, f: string) =>
    f.replace(/\\(?:mathrm|mathbf|mathit|text|textbf|mathcal|operatorname)\{([^}]*)\}/g, '$1')
      .replace(/\\([A-Za-z]+)/g, (_m, w: string) => GREEK[w] ?? w)
      .replace(/\^\{?\\?\*\}?/g, '*')
      .replace(/\^\{?([0-9+\-n]+)\}?/g, (_m, d: string) => [...d].map((c) => SUP[c] ?? c).join(''))
      .replace(/_\{([^}]*)\}/g, '_$1')
      .replace(/\^\{([^}]*)\}/g, '^$1')
      .replace(/[{}]/g, ''))
}

/** A moment, in the reader's own clock. Today and yesterday by name, because
 *  that is how you remember them; anything older by date. Always with the
 *  hour: two thoughts on the same afternoon happened in an order. */
export function when(iso?: string): string {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  const time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
  const day = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime()
  const now = new Date()
  const days = Math.round((day(now) - day(d)) / 86_400_000)
  if (days === 0) return `today ${time}`
  if (days === 1) return `yesterday ${time}`
  const date = d.toLocaleDateString([], {
    day: 'numeric',
    month: 'short',
    ...(d.getFullYear() === now.getFullYear() ? {} : { year: 'numeric' as const }),
  })
  return `${date} ${time}`
}

export function When({ at }: { at?: string }) {
  if (!at) return null
  return (
    <time dateTime={at} title={new Date(at).toLocaleString()}>
      {when(at)}
    </time>
  )
}


/** How long ago, in a word or two: "today", "3d ago", "2w ago" — for cards. */
export function ago(iso?: string): string {
  if (!iso) return ''
  const days = Math.floor((Date.now() - new Date(iso).getTime()) / 86_400_000)
  if (days <= 0) return 'today'
  if (days === 1) return 'yesterday'
  if (days < 14) return `${days}d ago`
  if (days < 60) return `${Math.round(days / 7)}w ago`
  return `${Math.round(days / 30)}mo ago`
}

/** How long ago, to the minute while it is recent: "just now", "5 min ago",
 *  "3 h ago", then the date — for things that happen in the background. */
export function agoFine(iso: string): string {
  const s = Math.max(0, (Date.now() - Date.parse(iso)) / 1000)
  if (s < 90) return 'just now'
  if (s < 3600) return `${Math.round(s / 60)} min ago`
  if (s < 86400) return `${Math.round(s / 3600)} h ago`
  return new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric', weekday: 'short' })
}

/** A coming (or past) moment on the local clock, with its weekday when it is
 *  not today: "18:00", "Sat 07:00". */
export function clockAt(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  const t = d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', hour12: false })
  return d.toDateString() === new Date().toDateString() ? t : `${d.toLocaleDateString(undefined, { weekday: 'short' })} ${t}`
}

/** What a paper is called in passing: "FooNet: Fast Ranking…" is FooNet. */
export function shortTitle(title: string, max = 28): string {
  const head = title.split(':')[0].trim()
  return head.length <= max ? head : `${head.slice(0, max - 2).trimEnd()}…`
}

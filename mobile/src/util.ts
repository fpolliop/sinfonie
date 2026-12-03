/** "just now", "4m", "2h", "3d", or a short date. */
export function relativeTime(iso?: string): string {
  if (!iso) return ''
  const ms = Date.now() - Date.parse(iso)
  if (!Number.isFinite(ms)) return ''
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 45) return 'just now'
  const m = Math.round(s / 60)
  if (m < 60) return `${m}m`
  const h = Math.round(m / 60)
  if (h < 24) return `${h}h`
  const d = Math.round(h / 24)
  if (d < 7) return `${d}d`
  return new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
}

export function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean)
  return ((parts[0]?.[0] ?? '') + (parts[1]?.[0] ?? '')).toUpperCase() || '·'
}

/** "just now", "4m", "1h 12m": how long something has run, in the Mac's Running list words. */
export function elapsed(iso?: string, now = Date.now()): string {
  if (!iso) return ''
  const m = Math.floor((now - Date.parse(iso)) / 60000)
  if (!Number.isFinite(m)) return ''
  if (m < 1) return 'just now'
  if (m < 60) return `${m}m`
  return `${Math.floor(m / 60)}h ${m % 60}m`
}

/** "now", "in 25m", "at 14:30": when a scheduled run starts. */
export function untilText(iso?: string, now = Date.now()): string {
  if (!iso) return ''
  const m = Math.round((Date.parse(iso) - now) / 60000)
  if (!Number.isFinite(m)) return ''
  if (m <= 0) return 'now'
  if (m < 60) return `in ${m}m`
  return `at ${new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`
}

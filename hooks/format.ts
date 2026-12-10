/** Display formatting for the three readings. */

/** One-decimal seconds under the minute, matching the footer style. */
export function formatTtft(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) return '—'
  const value = Math.max(0, ms)
  if (value < 1_000) return `${Math.round(value)}ms`
  const seconds = value / 1_000
  return `${seconds.toFixed(1).replace(/\.0$/, '')}s`
}

/** Whole tokens from ten up, one decimal below, matching dsh. */
export function formatTps(tps: number | null): string {
  if (tps === null || !Number.isFinite(tps)) return '—'
  const value = Math.max(0, tps)
  return value >= 10 ? String(Math.round(value)) : String(Math.round(value * 10) / 10)
}

/** The three readings as one line: `首 7s · avg 124 · now 431`. */
export function formatMetricLine(readings: {
  ttftMs: number | null
  avgTps: number | null
  nowTps: number | null
}): string {
  return `首 ${formatTtft(readings.ttftMs)} · avg ${formatTps(readings.avgTps)} · now ${formatTps(readings.nowTps)}`
}

type AlignedHistory = [number[], ...(number | null)[][]]

/** The latest reading at a timestamp wins. Spline interpolation needs strictly increasing times. */
export function alignHistory(xs: number[], values: (number | null)[][]): AlignedHistory {
  if (xs.every((time, index) => index === 0 || time > xs[index - 1]!)) return [xs, ...values]

  const latest = new Map(xs.map((time, index) => [time, index]))
  const times = [...latest.keys()].sort((left, right) => left - right)
  return [times, ...values.map((series) => times.map((time) => series[latest.get(time)!] ?? null))]
}

export type ChartWindow = [first: number, last: number]
export type ChartAction = 'previous' | 'next' | 'zoomIn' | 'zoomOut' | 'reset'

/** Zoom and pan by readings so sparse histories always have values in view. */
export function moveChartWindow(lastIndex: number, window: ChartWindow, action: ChartAction): ChartWindow {
  if (action === 'reset' || lastIndex < 2) return [0, lastIndex]
  const [first, last] = window
  const span = last - first
  let nextSpan = span
  if (action === 'zoomIn') nextSpan = Math.max(1, Math.floor(span / 2))
  if (action === 'zoomOut') nextSpan = Math.min(lastIndex, span * 2)

  const shift = Math.max(1, Math.ceil(span / 2))
  let start = first + Math.floor((span - nextSpan) / 2)
  if (action === 'previous') start -= shift
  if (action === 'next') start += shift
  const nextFirst = Math.max(0, Math.min(start, lastIndex - nextSpan))
  return [nextFirst, nextFirst + nextSpan]
}

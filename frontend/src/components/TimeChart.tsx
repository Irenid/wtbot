import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react'
import uPlot from 'uplot'
import 'uplot/dist/uPlot.min.css'
import { localeTag, t } from '../i18n'
import { alignHistory, moveChartWindow, type ChartAction, type ChartWindow } from '../lib/time-chart'

export interface TimeSeries {
  label: string
  color: string
  values: (number | null)[]
  area?: { top: string; bottom: string }
}

const DAY_SEC = 86_400
const UTC_DAY_STEPS = [1, 2, 3, 5, 7, 10, 14, 21, 28, 56, 112, 224, 448].map((days) => days * DAY_SEC)
const AXIS_STYLE = {
  stroke: '#a8a2af',
  grid: { stroke: 'rgba(145, 140, 153, 0.17)', width: 1 },
  ticks: { stroke: 'rgba(145, 140, 153, 0.40)', size: 4, width: 1 },
  font: '11px "Segoe UI", system-ui, sans-serif',
  gap: 5,
}

const CONTROLS = [
  ['previous', '←'], ['zoomOut', '−'], ['zoomIn', '+'], ['next', '→'], ['reset', ''],
] as const

function areaFill(plot: uPlot, area: NonNullable<TimeSeries['area']>): CanvasGradient {
  const { top, height } = plot.bbox
  const gradient = plot.ctx.createLinearGradient(0, top, 0, top + height)
  gradient.addColorStop(0, area.top)
  gradient.addColorStop(1, area.bottom)
  return gradient
}

function dateFormats(locale: string, utcDays: boolean) {
  const format = (options: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat(locale, {
    ...options, ...(utcDays ? { timeZone: 'UTC' } : {}),
  })
  return {
    day: format({ day: 'numeric', month: 'short' }),
    month: format({ month: 'short', year: 'numeric' }),
    date: format({ day: 'numeric', month: 'short', year: 'numeric' }),
    dateTime: format({ dateStyle: 'medium', timeStyle: 'short' }),
    dateTimeSeconds: format({ dateStyle: 'medium', timeStyle: 'medium' }),
    time: format({ hour: '2-digit', minute: '2-digit' }),
    seconds: format({ hour: '2-digit', minute: '2-digit', second: '2-digit' }),
  }
}

const asDate = (seconds: number) => new Date(seconds * 1_000)

function plotWindow(plot: uPlot): ChartWindow {
  return plot.series[0]?.idxs ?? [0, plot.data[0].length - 1]
}

function clearCursor(plot: uPlot) {
  plot.setCursor({ left: -10, top: -10 }, true)
}

function showWindow(plot: uPlot, [first, last]: ChartWindow) {
  const times = plot.data[0]
  if (first >= last) return
  clearCursor(plot)
  plot.setScale('x', { min: times[first]!, max: times[last]! })
}

function utcSplits(_plot: uPlot, _axis: number, min: number, max: number, step: number): number[] {
  const start = Math.ceil(min / step) * step
  return Array.from({ length: Math.floor((max - start) / step) + 1 }, (_, index) => start + step * index)
}

/** Time is in Unix seconds. Calendar-day aggregates use UTC throughout. */
export function TimeChart({ xs, series, height = 220, percent = false, utcDays = false }: {
  xs: number[]
  series: TimeSeries[]
  height?: number
  percent?: boolean
  utcDays?: boolean
}) {
  const boxRef = useRef<HTMLDivElement>(null)
  const plotRef = useRef<uPlot | null>(null)
  const helpId = useId()
  const locale = localeTag()
  const data = useMemo(() => alignHistory(xs, series.map((entry) => entry.values)), [xs, series])
  const [times] = data
  const end = times.length - 1
  const [view, setView] = useState<{ data: typeof data; window: ChartWindow } | null>(null)
  const [cursor, setCursor] = useState<number | null>(null)
  const [hidden, setHidden] = useState<number[]>([])
  const [hasFocus, setHasFocus] = useState(false)
  const [first, last] = view?.data === data ? view.window : [0, end] as const
  const startTime = times[first] ?? 0
  const endTime = times[last] ?? 0
  const point = cursor !== null && cursor >= first && cursor <= last ? cursor : last
  const pointTime = times[point] ?? 0
  const dates = useMemo(() => dateFormats(locale, utcDays), [locale, utcDays])
  const readoutNumber = useMemo(() => new Intl.NumberFormat(locale, {
    ...(percent ? { style: 'percent' as const, maximumFractionDigits: 3 } : {}),
  }), [locale, percent])

  useEffect(() => {
    const box = boxRef.current
    if (!box || end < 0) return
    setCursor(null)
    setHidden([])

    const axisNumber = new Intl.NumberFormat(locale, { maximumFractionDigits: 3 })
    const compactNumber = new Intl.NumberFormat(locale, { notation: 'compact', maximumFractionDigits: 1 })
    const options: uPlot.Options = {
      width: box.clientWidth,
      height,
      padding: [10, 29, 2, 0],
      ...(end === 0 ? { scales: { x: { range: [times[0]! - DAY_SEC / 2, times[0]! + DAY_SEC / 2] } } } : {}),
      series: [
        {},
        ...series.map((entry, seriesIndex): uPlot.Series => {
          const values = data[seriesIndex + 1]!
          const isolated = values.flatMap((value, index) =>
            value != null && values[index - 1] == null && values[index + 1] == null ? [index] : [])
          return {
            stroke: entry.color,
            width: 2,
            cap: 'round',
            // Rounding dense readings to the same pixel creates zero-width spline segments.
            pxAlign: 0,
            paths: uPlot.paths.spline!(),
            points: {
              size: 4, width: 0, fill: entry.color,
              filter: (_plot, _series, show) => show || isolated.length === 0 ? null : isolated,
            },
            ...(entry.area ? { fill: (plot: uPlot) => areaFill(plot, entry.area!) } : {}),
          }
        }),
      ],
      axes: [
        {
          ...AXIS_STYLE,
          size: 27,
          space: 72,
          grid: { stroke: 'rgba(145, 140, 153, 0.09)', width: 1 },
          ...(utcDays ? { incrs: UTC_DAY_STEPS, splits: utcSplits } : {}),
          values: (_plot, ticks, _axis, _space, step) => {
            let formatter = dates.time
            if (step < 60) formatter = dates.seconds
            if (utcDays || step >= DAY_SEC) formatter = dates.day
            if (!utcDays && step >= 30 * DAY_SEC) formatter = dates.month
            return ticks.map((tick) => {
              const date = asDate(tick)
              const midnight = !utcDays && step >= 60 && step < DAY_SEC && date.getHours() === 0 && date.getMinutes() === 0
              return (midnight ? dates.day : formatter).format(date)
            })
          },
        },
        {
          ...AXIS_STYLE,
          size: 56,
          space: 34,
          values: (_plot, ticks, _axis, _space, step) => {
            if (!percent) return ticks.map((tick) => (Math.abs(tick) >= 1_000_000 ? compactNumber : axisNumber).format(tick))
            const formatter = new Intl.NumberFormat(locale, {
              style: 'percent', maximumFractionDigits: Math.max(0, Math.min(6, -Math.floor(Math.log10(step * 100)))),
            })
            return ticks.map((tick) => formatter.format(tick))
          },
        },
      ],
      cursor: { y: false, points: { size: 8, width: 2, stroke: '#17161c' }, drag: { x: end > 1, dist: 10, setScale: false } },
      legend: { show: false },
      hooks: {
        setCursor: [(plot) => setCursor(plot.cursor.idx ?? null)],
        setScale: [(plot, scale) => {
          if (scale === 'x') setView({ data, window: [...plotWindow(plot)] })
        }],
        setSelect: [(plot) => {
          const { left, width } = plot.select
          if (width === 0) return
          const selection: ChartWindow = [plot.posToIdx(left), plot.posToIdx(left + width)]
          plot.setSelect({ left: 0, top: 0, width: 0, height: 0 }, false)
          showWindow(plot, selection)
        }],
      },
    }
    const plot = new uPlot(options, data, box)
    plotRef.current = plot
    const observer = new ResizeObserver(() => {
      if (box.clientWidth > 0 && plot.width !== box.clientWidth) plot.setSize({ width: box.clientWidth, height })
    })
    observer.observe(box)
    return () => {
      observer.disconnect()
      plot.destroy()
      plotRef.current = null
    }
  }, [data, times, series, end, height, percent, utcDays, locale, dates])

  function navigate(action: ChartAction) {
    const plot = plotRef.current
    if (plot) showWindow(plot, moveChartWindow(end, plotWindow(plot), action))
  }

  function inspectTouch(event: PointerEvent<HTMLDivElement>) {
    const plot = plotRef.current
    if (!plot || event.pointerType === 'mouse' || !event.isPrimary || event.target !== plot.over) return
    const { left, width } = plot.over.getBoundingClientRect()
    const index = plot.posToIdx(Math.max(0, Math.min(width, event.clientX - left)))
    plot.setCursor({ left: plot.valToPos(times[index]!, 'x'), top: 0 }, true)
  }

  function inspectKey(event: KeyboardEvent<HTMLDivElement>) {
    const plot = plotRef.current
    if (!plot) return
    let next: number
    switch (event.key) {
      case 'ArrowLeft': next = Math.max(first, point - 1); break
      case 'ArrowRight': next = Math.min(last, point + 1); break
      case 'Home': next = first; break
      case 'End': next = last; break
      case 'Escape': clearCursor(plot); return
      default: return
    }
    event.preventDefault()
    plot.setCursor({ left: plot.valToPos(times[next]!, 'x'), top: 0 }, true)
  }

  function toggleSeries(index: number) {
    const plot = plotRef.current
    if (!plot) return
    const show = hidden.includes(index)
    plot.setSeries(index + 1, { show })
    setHidden(show ? hidden.filter((entry) => entry !== index) : [...hidden, index])
  }

  if (end < 0) return <div className="muted small">{t('common.chart.noData')}</div>
  const span = endTime - startTime
  const dateTime = span < 60 ? dates.dateTimeSeconds : dates.dateTime
  const rangeFormat = !utcDays && span < DAY_SEC ? dateTime : dates.date
  const fullRange = first === 0 && last === end
  const unavailable: Record<ChartAction, boolean> = {
    previous: first === 0,
    next: last === end,
    zoomIn: last - first < 2,
    zoomOut: fullRange,
    reset: fullRange,
  }
  return (
    <div className="chart-box">
      <div className="chart-box__toolbar">
        <span className="chart-box__range">
          {rangeFormat.formatRange(asDate(startTime), asDate(endTime))}{utcDays && <small> UTC</small>}
        </span>
        {end > 1 && (
          <div className="chart-box__controls" role="group" aria-label={t('common.chart.controls')}>
            {CONTROLS.map(([action, sign]) => (
              <button
                key={action}
                type="button"
                className="chart-box__control"
                title={t(`common.chart.${action}`)}
                aria-label={t(`common.chart.${action}`)}
                disabled={unavailable[action]}
                onClick={() => navigate(action)}
              >
                {sign || t('common.chart.all')}
              </button>
            ))}
          </div>
        )}
      </div>
      <div
        ref={boxRef}
        className="chart-box__plot"
        style={{ minHeight: height }}
        tabIndex={0}
        role="group"
        aria-label={series.map((entry) => entry.label).join(', ')}
        aria-describedby={helpId}
        onFocus={() => setHasFocus(true)}
        onBlur={() => {
          setHasFocus(false)
          if (plotRef.current) clearCursor(plotRef.current)
        }}
        onPointerMove={inspectTouch}
        onPointerUp={inspectTouch}
        onPointerCancel={() => { if (plotRef.current) clearCursor(plotRef.current) }}
        onKeyDown={inspectKey}
      />
      <span id={helpId} className="chart-sr-only">{t('common.chart.keys')}</span>
      <div className="chart-box__readout" aria-live={hasFocus ? 'polite' : 'off'}>
        <time dateTime={asDate(pointTime).toISOString()} className={cursor !== null ? 'is-active' : undefined}>
          {(utcDays ? dates.date : dateTime).format(asDate(pointTime))}
        </time>
        {series.map((entry, index) => {
          const value = data[index + 1]?.[point]
          const shown = !hidden.includes(index)
          const detail = (
            <>
              <i className="chart-swatch" style={{ background: entry.color }} />
              {entry.label}
              <strong>{shown && value != null ? readoutNumber.format(value) : '—'}</strong>
            </>
          )
          return series.length > 1 ? (
            <button key={entry.label} type="button" className="chart-box__series" aria-pressed={shown} onClick={() => toggleSeries(index)}>{detail}</button>
          ) : <span key={entry.label} className="chart-box__series">{detail}</span>
        })}
      </div>
    </div>
  )
}

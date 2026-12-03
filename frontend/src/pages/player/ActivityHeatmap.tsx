import { useMemo, type CSSProperties } from 'react'
import { useChartPoints } from '../../components/useChartPoints'
import { localeTag, t, tp, useLocale } from '../../i18n'

/** Monday first: 2024-01-01 is a Monday. */
function weekdayNames(): string[] {
  return Array.from({ length: 7 }, (_, index) =>
    new Date(Date.UTC(2024, 0, 1 + index)).toLocaleDateString(localeTag(), { weekday: 'short', timeZone: 'UTC' }))
}

const hourLabel = (hour: number) => `${String(hour).padStart(2, '0')}:00`

/**
 * When the player plays: battles by weekday and hour in the browser's time zone.
 * One sequential scale (accent brightness) with exact counts for the selected hour.
 */
export function ActivityHeatmap({ starts }: { starts: readonly number[] }) {
  const { locale } = useLocale()
  const { grid, max, peak } = useMemo(() => {
    const cells = Array.from({ length: 7 }, () => new Array<number>(24).fill(0))
    for (const start of starts) {
      const date = new Date(start * 1000)
      const weekday = (date.getDay() + 6) % 7
      cells[weekday]![date.getHours()]! += 1
    }
    let best = { weekday: 0, hour: 0, count: 0 }
    cells.forEach((row, weekday) => row.forEach((count, hour) => {
      if (count > best.count) best = { weekday, hour, count }
    }))
    return { grid: cells, max: best.count, peak: best }
  }, [starts])
  const peakIndex = peak.weekday * 24 + peak.hour
  const { active, pointProps, groupProps } = useChartPoints(7 * 24, peakIndex, 24)
  const days = useMemo(weekdayNames, [locale])
  const readings = useMemo(() => grid.flatMap((row, weekday) => row.map((count, hour) =>
    t('player.insights.activity.cell', {
      day: days[weekday]!, from: hourLabel(hour), to: hourLabel((hour + 1) % 24), n: tp('common.battles', count),
    }))), [grid, days])
  if (max === 0) return <div className="muted small">{t('player.insights.empty')}</div>
  return (
    <div>
      <div className="chart-scroll">
        <div className="heatmap" role="group" aria-label={t('player.insights.activity')} {...groupProps}>
          <span />
          {Array.from({ length: 24 }, (_, hour) => (
            <span key={`h${hour}`} className="heatmap-hour" aria-hidden="true">{hour % 4 === 0 ? hourLabel(hour) : ''}</span>
          ))}
          {grid.map((row, weekday) => [
            <span key={`d${weekday}`} className="heatmap-day" aria-hidden="true">{days[weekday]}</span>,
            ...row.map((count, hour) => {
              const index = weekday * 24 + hour
              return (
                <button
                  key={index}
                  className="chart-point heatmap-cell"
                  style={{ '--heat': `${18 + 82 * (count / max)}%` } as CSSProperties}
                  data-empty={count === 0 ? '' : undefined}
                  {...pointProps(index, readings[index]!)}
                />
              )
            }),
          ])}
        </div>
      </div>
      <div className="heatmap-foot small muted">
        <span className="chart-reading">
          {active === peakIndex
            ? `${t('player.insights.activity.peak', { day: days[peak.weekday]!, from: hourLabel(peak.hour), to: hourLabel((peak.hour + 1) % 24) })} · ${tp('common.battles', peak.count)}`
            : readings[active]}
        </span>
        <span className="heatmap-legend" aria-hidden="true">
          {t('player.insights.activity.less')}
          {[0.18, 0.45, 0.72, 1].map((opacity) => <span key={opacity} className="heatmap-cell" style={{ opacity }} />)}
          {t('player.insights.activity.more')}
        </span>
      </div>
    </div>
  )
}

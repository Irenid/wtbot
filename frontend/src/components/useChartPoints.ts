import { useState, type KeyboardEvent, type PointerEvent } from 'react'

/** One tab stop per chart. Hover previews a reading while a tap or focus selects it. */
export function useChartPoints(count: number, initial: number, columns = 1) {
  const [selection, setSelection] = useState<number | null>(null)
  const [hovered, setHovered] = useState<number | null>(null)
  const selected = Math.min(selection ?? initial, count - 1)
  const active = hovered !== null && hovered < count ? hovered : selected

  function select(index: number) {
    setSelection(index)
    setHovered(null)
  }

  function onKeyDown(event: KeyboardEvent<HTMLElement>) {
    const button = event.target as HTMLElement
    if (button.dataset.chartPoint === undefined) return
    const index = Number(button.dataset.chartPoint)
    let next: number
    switch (event.key) {
      case 'ArrowLeft': next = index - 1; break
      case 'ArrowRight': next = index + 1; break
      case 'ArrowUp': if (columns === 1) return; next = index - columns; break
      case 'ArrowDown': if (columns === 1) return; next = index + columns; break
      case 'Home': next = 0; break
      case 'End': next = count - 1; break
      default: return
    }
    event.preventDefault()
    event.currentTarget.querySelector<HTMLButtonElement>(`[data-chart-point="${next}"]`)?.focus()
  }

  return {
    active,
    groupProps: { onKeyDown, onPointerLeave: () => setHovered(null) },
    pointProps: (index: number, label: string) => ({
      type: 'button' as const,
      'data-chart-point': index,
      'data-active': index === active ? '' : undefined,
      'aria-label': label,
      'aria-pressed': index === selected,
      tabIndex: index === selected ? 0 : -1,
      onPointerEnter: (event: PointerEvent<HTMLButtonElement>) => {
        if (event.pointerType === 'mouse') setHovered(index)
      },
      onFocus: () => select(index),
      onClick: () => select(index),
    }),
  }
}

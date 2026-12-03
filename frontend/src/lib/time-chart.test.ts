import { describe, expect, it } from 'vitest'
import { alignHistory, moveChartWindow } from './time-chart'

describe('time charts', () => {
  it('sorts readings together and uses the last snapshot at repeated timestamps', () => {
    expect(alignHistory([20, 10, 20, 30], [[2, 1, 3, 4], [8, 7, null, 9]])).toEqual([
      [10, 20, 30], [1, 3, 4], [7, null, 9],
    ])
  })

  it('keeps at least two readings visible and stops at the history boundaries', () => {
    expect(moveChartWindow(10, [0, 10], 'zoomIn')).toEqual([2, 7])
    expect(moveChartWindow(10, [2, 7], 'previous')).toEqual([0, 5])
    expect(moveChartWindow(10, [4, 9], 'next')).toEqual([5, 10])
    expect(moveChartWindow(10, [4, 6], 'zoomIn')).toEqual([4, 5])
    expect(moveChartWindow(10, [4, 5], 'zoomIn')).toEqual([4, 5])
    expect(moveChartWindow(10, [4, 5], 'zoomOut')).toEqual([3, 5])
    expect(moveChartWindow(10, [4, 5], 'reset')).toEqual([0, 10])
    expect(moveChartWindow(0, [0, 0], 'zoomIn')).toEqual([0, 0])
  })
})

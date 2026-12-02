import { useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, type KeyboardEvent, type PointerEvent, type RefObject } from 'react'
import type { BattleScene } from '../api'
import { t, useLocale } from '../i18n'
import { containsPoint, FIT_CAMERA, MAX_MAP_ZOOM, mapProjection, type MapCamera, type MapProjection, type ScreenPoint } from '../lib/scene-map'
import { drawSceneFrame, type SceneLayers, type SceneMapHit, type ScenePlayers } from './scene-canvas'

interface SceneMapProps {
  scene: BattleScene
  bounds: BattleScene['worldBounds']
  image: HTMLImageElement | null
  zonesOnImage: boolean
  players: ScenePlayers
  layers: SceneLayers
  focusUserId: string | null
  selectedKill: number | null
  overview: boolean
  playing: boolean
  pausedTime: number
  timeRef: RefObject<number>
  camera: MapCamera
  onCamera: (camera: MapCamera) => void
  onHit: (hit: SceneMapHit) => void
}

export function SceneMap({
  scene, bounds, image, zonesOnImage, players, layers, focusUserId, selectedKill,
  overview, playing, pausedTime, timeRef, camera, onCamera, onHit,
}: SceneMapProps) {
  const { locale } = useLocale()
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const size = useRef({ width: 0, height: 0 })
  const projection = useRef<MapProjection | null>(null)
  const hits = useRef<SceneMapHit[]>([])
  const drag = useRef<{ id: number; x: number; y: number; map: MapProjection; moved: boolean } | null>(null)
  const formatDistance = useMemo(() => {
    const meters = new Intl.NumberFormat(locale, { style: 'unit', unit: 'meter', unitDisplay: 'short', maximumFractionDigits: 1 })
    const kilometers = new Intl.NumberFormat(locale, { style: 'unit', unit: 'kilometer', unitDisplay: 'short', maximumFractionDigits: 1 })
    return (distance: number) => distance >= 1_000 ? kilometers.format(distance / 1_000) : meters.format(distance)
  }, [locale])

  const draw = useEffectEvent(() => {
    const canvas = canvasRef.current
    const { width, height } = size.current
    if (!canvas || width <= 0 || height <= 0) return
    const ctx = canvas.getContext('2d', { alpha: false })
    if (!ctx) return
    const dpr = Math.min(2, window.devicePixelRatio || 1)
    const w = Math.round(width * dpr)
    const h = Math.round(height * dpr)
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w
      canvas.height = h
    }
    ctx.setTransform(w / width, 0, 0, h / height, 0, 0)
    const map = mapProjection(bounds, width, height, camera)
    projection.current = map
    hits.current = drawSceneFrame(ctx, map, {
      scene, bounds, image, zonesOnImage, players, layers, focusUserId, selectedKill,
      overview, time: playing ? timeRef.current : pausedTime, zoom: camera.zoom, formatDistance,
    })
  })

  useLayoutEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const resize = () => {
      size.current = { width: canvas.clientWidth, height: canvas.clientHeight }
      draw()
    }
    resize()
    const observer = new ResizeObserver(resize)
    observer.observe(canvas)
    return () => observer.disconnect()
  }, [])

  useLayoutEffect(() => {
    draw()
  }, [scene, bounds, image, zonesOnImage, players, layers, focusUserId, selectedKill, overview, playing, pausedTime, camera, formatDistance])

  useEffect(() => {
    if (!playing) return
    const frame = () => {
      draw()
      raf = requestAnimationFrame(frame)
    }
    let raf = requestAnimationFrame(frame)
    return () => cancelAnimationFrame(raf)
  }, [playing])

  const zoom = (factor: number) => {
    const next = Math.min(MAX_MAP_ZOOM, Math.max(1, camera.zoom * factor))
    if (next === 1) {
      onCamera(FIT_CAMERA)
      return
    }
    const map = projection.current
    onCamera({ zoom: next, ...(map ? { center: map.worldAt([map.width / 2, map.height / 2]) } : {}) })
  }

  const pan = (map: MapProjection, dx: number, dy: number) => {
    onCamera({ zoom: camera.zoom, center: map.worldAt([map.width / 2 - dx, map.height / 2 - dy]) })
  }

  const onKeyDown = (event: KeyboardEvent<HTMLCanvasElement>) => {
    if (event.altKey || event.ctrlKey || event.metaKey) return
    const map = projection.current
    switch (event.key) {
      case '+': case '=': zoom(1.5); break
      case '-': zoom(1 / 1.5); break
      case '0': onCamera(FIT_CAMERA); break
      case 'ArrowLeft': if (!map || camera.zoom === 1) return; pan(map, 60, 0); break
      case 'ArrowRight': if (!map || camera.zoom === 1) return; pan(map, -60, 0); break
      case 'ArrowUp': if (!map || camera.zoom === 1) return; pan(map, 0, 60); break
      case 'ArrowDown': if (!map || camera.zoom === 1) return; pan(map, 0, -60); break
      default: return
    }
    event.preventDefault()
  }

  const onPointerDown = (event: PointerEvent<HTMLCanvasElement>) => {
    const map = projection.current
    if (!event.isPrimary || event.button !== 0 || !map) return
    drag.current = { id: event.pointerId, x: event.clientX, y: event.clientY, moved: false, map }
    event.currentTarget.setPointerCapture(event.pointerId)
  }

  const onPointerMove = (event: PointerEvent<HTMLCanvasElement>) => {
    const active = drag.current
    if (!active || active.id !== event.pointerId) return
    const dx = event.clientX - active.x
    const dy = event.clientY - active.y
    active.moved ||= Math.hypot(dx, dy) > 5
    if (active.moved && camera.zoom > 1) pan(active.map, dx, dy)
  }

  const onPointerUp = (event: PointerEvent<HTMLCanvasElement>) => {
    const active = drag.current
    drag.current = null
    const map = projection.current
    if (!active || active.id !== event.pointerId || active.moved || !map) return
    const rect = event.currentTarget.getBoundingClientRect()
    const at: ScreenPoint = [event.clientX - rect.left, event.clientY - rect.top]
    if (!containsPoint(bounds, map.worldAt(at))) return
    let closest: SceneMapHit | undefined
    let min = event.pointerType === 'touch' ? 16 : 10
    for (let i = hits.current.length - 1; i >= 0; i -= 1) {
      const hit = hits.current[i]!
      const distance = Math.hypot(at[0] - hit.at[0], at[1] - hit.at[1])
      if (distance >= min) continue
      closest = hit
      min = distance
    }
    if (closest) onHit(closest)
  }

  return (
    <>
      <canvas
        ref={canvasRef}
        className={camera.zoom > 1 ? 'scene-canvas is-zoomed' : 'scene-canvas'}
        tabIndex={0}
        aria-label={t('scene.canvas.aria')}
        onKeyDown={onKeyDown}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onLostPointerCapture={() => { drag.current = null }}
      />
      <div className="scene-zoom" role="group" aria-label={t('scene.zoom.aria')}>
        <button type="button" aria-label={t('scene.zoom.in')} title={t('scene.zoom.in')} disabled={camera.zoom >= MAX_MAP_ZOOM} onClick={() => zoom(1.5)}>+</button>
        <button type="button" aria-label={t('scene.zoom.out')} title={t('scene.zoom.out')} disabled={camera.zoom <= 1} onClick={() => zoom(1 / 1.5)}>−</button>
        <button type="button" disabled={camera.zoom <= 1} onClick={() => onCamera(FIT_CAMERA)}>{t('scene.zoom.fit')}</button>
      </div>
    </>
  )
}

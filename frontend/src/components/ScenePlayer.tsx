import { useEffect, useMemo, useRef, useState } from 'react'
import { battleMapUrl, type BattleScene, type SceneUnit, type VehicleDict } from '../api'
import { t, tp, useLocale } from '../i18n'
import { containsPoint, FIT_CAMERA, formatReplayTime, mapBounds, mapForPoint, type MapCamera, type MapKind, type WorldPoint } from '../lib/scene-map'
import { SceneMap } from './SceneMap'
import type { SceneLayers } from './scene-canvas'
import { SegControl } from './ui'
import './scene-player.css'

type View = 'overview' | 'replay'
type Pane = 'events' | 'players'
type EventKey = number | 'end'

interface ReplayEvent {
  key: EventKey
  time: number
  text: string
  extra: string
  point: WorldPoint | null
}

const SPEEDS = ['1', '4', '16'] as const
const EVENT_PAGE_SIZE = 100

function useMapImage(url: string | null) {
  const [results, setResults] = useState<Record<string, HTMLImageElement | null>>({})
  const result = url === null ? undefined : results[url]
  useEffect(() => {
    if (url === null || result !== undefined) return
    const image = new Image()
    image.onload = () => setResults((previous) => ({ ...previous, [url]: image }))
    image.onerror = () => setResults((previous) => ({ ...previous, [url]: null }))
    image.src = url
    return () => {
      image.onload = null
      image.onerror = null
    }
  }, [url, result])

  const retry = () => {
    if (url === null) return
    setResults((previous) => {
      const next = { ...previous }
      delete next[url]
      return next
    })
  }
  return { image: result ?? null, failed: result === null, loading: url !== null && result === undefined, retry }
}

export function ScenePlayer({ scene, dict, battleKey, teamNames }: {
  scene: BattleScene
  dict: VehicleDict
  battleKey: string
  teamNames: ReadonlyMap<number, string>
}) {
  const { locale } = useLocale()
  const viewportRef = useRef<HTMLDivElement>(null)
  const timeRef = useRef(0)
  const [time, setTime] = useState(0)
  const [playing, setPlaying] = useState(false)
  const [speed, setSpeed] = useState<(typeof SPEEDS)[number]>('4')
  const [view, setView] = useState<View>('overview')
  const [mapKind, setMapKind] = useState<MapKind>(scene.map.available || !scene.map.air ? 'ground' : 'air')
  const [cameras, setCameras] = useState<Record<MapKind, MapCamera>>({ ground: FIT_CAMERA, air: FIT_CAMERA })
  const [layers, setLayers] = useState<SceneLayers>(() => {
    const rosterIds = new Set(scene.players.map((player) => player.userId))
    return {
      team1: true, team2: true, air: true, trajectories: true, kills: true, zones: true,
      other: !scene.units.some((unit) => unit.userId !== null && rosterIds.has(unit.userId)),
    }
  })
  const [focusUserId, setFocusUserId] = useState<string | null>(null)
  const [selectedEvent, setSelectedEvent] = useState<EventKey | null>(null)
  const [pane, setPane] = useState<Pane>('events')
  const [eventLimit, setEventLimit] = useState(EVENT_PAGE_SIZE)

  const bounds = mapBounds(scene, mapKind)
  const hasTerrain = mapKind === 'ground' ? scene.map.available : Boolean(scene.map.air)
  const url = hasTerrain ? battleMapUrl(battleKey, { team: scene.map.team, kind: mapKind, v: scene.v, revision: scene.revision }) : null
  const terrain = useMapImage(url)
  const zonesOnImage = mapKind === 'air' || scene.map.team !== undefined || scene.map.snapshot === true

  const players = useMemo(() => new Map(scene.players.map((player) => [player.userId, player])), [scene.players])
  const tracks = useMemo(() => {
    const byPlayer = new Map<string, SceneUnit[]>()
    for (const unit of scene.units) {
      if (unit.userId === null) continue
      const path = byPlayer.get(unit.userId)
      if (path) path.push(unit)
      else byPlayer.set(unit.userId, [unit])
    }
    return byPlayer
  }, [scene.units])

  const roster = useMemo(() => {
    const teams = new Map<number, BattleScene['players']>()
    for (const player of scene.players) {
      if (!tracks.has(player.userId)) continue
      const team = teams.get(player.team)
      if (team) team.push(player)
      else teams.set(player.team, [player])
    }
    return [...teams].sort(([a], [b]) => a - b)
  }, [scene.players, tracks])

  const events = useMemo(() => {
    const nick = (id: string | null) => (id === null ? undefined : players.get(id)?.nick) ?? t('scene.feed.unknown')
    const entries: ReplayEvent[] = scene.kills.map((kill, index) => ({
      key: index,
      time: kill.t,
      text: t('scene.feed.kill', { killer: nick(kill.killerId), victim: nick(kill.victimId) }),
      extra: dict[kill.weapon]?.name ?? kill.weapon,
      point: kill.x === null || kill.z === null ? null : [kill.x, kill.z],
    }))
    if (scene.teamWon > 0) {
      const team = teamNames.get(scene.teamWon) ?? t('battlePage.team', { n: scene.teamWon })
      entries.push({ key: 'end', time: scene.endTimeMs, text: t('battlePage.victory', { team }), extra: '', point: null })
    }
    return entries.sort((a, b) => a.time - b.time)
  }, [scene, players, dict, teamNames, locale])

  const eventMarks = useMemo(() => [...new Set(events.map(({ time }) =>
    Math.min(100, Math.max(0, Math.round(time / scene.endTimeMs * 100))),
  ))], [events, scene.endTimeMs])

  useEffect(() => {
    if (!playing) return
    let last = performance.now()
    let lastUpdate = last
    const advance = (now: number) => {
      const delta = Math.min(250, Math.max(0, now - last))
      last = now
      timeRef.current = Math.min(scene.endTimeMs, timeRef.current + delta * Number(speed))
      const ended = timeRef.current >= scene.endTimeMs
      if (ended || now - lastUpdate >= 100) {
        setTime(timeRef.current)
        lastUpdate = now
      }
      if (ended) setPlaying(false)
      else raf = requestAnimationFrame(advance)
    }
    let raf = requestAnimationFrame(advance)
    return () => cancelAnimationFrame(raf)
  }, [playing, speed, scene.endTimeMs])

  const showMapOnSmallScreen = () => {
    const viewport = viewportRef.current
    if (viewport && viewport.getBoundingClientRect().bottom < 120) viewport.scrollIntoView({ block: 'start' })
  }

  const seek = (ms: number, key: EventKey | null = null) => {
    timeRef.current = Math.max(0, Math.min(scene.endTimeMs, ms))
    setTime(timeRef.current)
    setPlaying(false)
    setView('replay')
    setSelectedEvent(key)
  }

  const chooseEvent = (event: ReplayEvent) => {
    seek(event.time, event.key)
    if (event.point !== null) {
      const point = event.point
      const kind = mapForPoint(scene, mapKind, point)
      if (kind !== null) {
        setMapKind(kind)
        setCameras((previous) => {
          const camera = previous[kind]
          return camera.zoom === 1 ? previous : { ...previous, [kind]: { ...camera, center: point } }
        })
        setLayers((previous) => ({ ...previous, kills: true }))
      }
    }
    showMapOnSmallScreen()
  }

  const focusPlayer = (userId: string) => {
    if (focusUserId === userId) {
      setFocusUserId(null)
      return
    }
    const player = players.get(userId)
    const units = tracks.get(userId)
    if (!player || !units) return
    setFocusUserId(userId)
    const airOnly = units.every((unit) => unit.source === 'air')
    setLayers((previous) => ({
      ...previous,
      team1: previous.team1 || player.team === 1,
      team2: previous.team2 || player.team === 2,
      air: previous.air || airOnly,
      trajectories: true,
    }))
    if (mapKind === 'ground' && scene.map.air && airOnly &&
        !units.some((unit) => unit.path.some(([, x, z]) => containsPoint(scene.worldBounds, [x, z])))) setMapKind('air')
  }

  const selected = events.find((event) => event.key === selectedEvent)
  const selectedOnMap = selected?.point ? mapForPoint(scene, mapKind, selected.point) : null
  const focused = focusUserId === null ? undefined : players.get(focusUserId)
  const focusedVehicles = focused
    ? [...new Set((tracks.get(focused.userId) ?? []).map((unit) => dict[unit.model]?.name ?? unit.model).filter(Boolean))]
    : []
  const overview = view === 'overview'
  const hasAirTracks = scene.units.some((unit) => unit.source === 'air')
  const hasOtherUnits = scene.units.some((unit) => unit.userId === null || !players.has(unit.userId))
  const atOrAfter = events.findIndex((event) => event.time >= time)
  const prevEvent = overview || atOrAfter === 0 ? undefined : events[atOrAfter < 0 ? events.length - 1 : atOrAfter - 1]
  const nextEvent = events.find((event) => overview || event.time > time)
  const clock = formatReplayTime(time)
  const duration = formatReplayTime(scene.endTimeMs)
  const layerOptions = [
    { key: 'trajectories', label: t('scene.toggle.traj'), swatch: 'path', show: scene.units.length > 0 },
    { key: 'kills', label: t('scene.toggle.kills'), swatch: 'kill', show: scene.kills.some((kill) => kill.x !== null && kill.z !== null) },
    { key: 'zones', label: t('scene.toggle.zones'), swatch: 'zone', show: scene.zones.length > 0 && !(terrain.image && zonesOnImage) },
    { key: 'team1', label: t('scene.toggle.team1'), swatch: 't1', show: roster.some(([team]) => team === 1) },
    { key: 'team2', label: t('scene.toggle.team2'), swatch: 't2', show: roster.some(([team]) => team === 2) },
    { key: 'air', label: t('scene.toggle.air'), swatch: 'air', show: hasAirTracks },
    { key: 'other', label: t('scene.toggle.other'), swatch: 'other', show: hasOtherUnits },
  ] as const

  return (
    <div className="scene-grid">
      <div className="scene-main">
        <div className="scene-toolbar">
          <SegControl<View>
            ariaLabel={t('scene.view.aria')}
            options={[{ value: 'overview', label: t('scene.view.overview') }, { value: 'replay', label: t('scene.view.replay') }]}
            value={view}
            onChange={(mode) => {
              if (mode === view) return
              setTime(timeRef.current)
              setPlaying(false)
              setSelectedEvent(null)
              setView(mode)
            }}
          />
          {scene.map.air && (
            <SegControl<MapKind>
              ariaLabel={t('scene.map.aria')}
              options={[{ value: 'ground', label: t('scene.map.ground') }, { value: 'air', label: t('scene.map.air') }]}
              value={mapKind}
              onChange={setMapKind}
            />
          )}
        </div>

        <div className="scene-transport">
          <div className="scene-transport-row">
            <button
              type="button"
              className="btn gold scene-play"
              disabled={scene.endTimeMs <= 1}
              onClick={() => {
                if (playing) {
                  setTime(timeRef.current)
                  setPlaying(false)
                  return
                }
                if (timeRef.current >= scene.endTimeMs) seek(0)
                setView('replay')
                setSelectedEvent(null)
                setPlaying(true)
              }}
            >
              {t(playing ? 'scene.pause' : 'scene.play')}
            </button>
            <SegControl
              ariaLabel={t('scene.speed.aria')}
              options={SPEEDS.map((value) => ({ value, label: `${value}×` }))}
              value={speed}
              onChange={setSpeed}
            />
            <div className="scene-event-nav" role="group" aria-label={t('scene.feed')}>
              <button type="button" aria-label={t('scene.event.previous')} title={t('scene.event.previous')} disabled={!prevEvent} onClick={() => { if (prevEvent) chooseEvent(prevEvent) }}>←</button>
              <button type="button" aria-label={t('scene.event.next')} title={t('scene.event.next')} disabled={!nextEvent} onClick={() => { if (nextEvent) chooseEvent(nextEvent) }}>→</button>
            </div>
            <div className="scene-clock">{overview ? duration : <><strong>{clock}</strong> / {duration}</>}</div>
          </div>
          <div className="scene-timeline">
            <div className="scene-timeline-marks" aria-hidden="true">
              {eventMarks.map((mark) => <span key={mark} style={{ left: `${mark}%` }} />)}
            </div>
            <input
              type="range"
              min={0}
              max={scene.endTimeMs}
              value={overview ? 0 : Math.round(time)}
              disabled={scene.endTimeMs <= 1}
              aria-label={t('scene.timeline.aria')}
              aria-valuetext={overview ? formatReplayTime(0) : clock}
              onChange={(event) => seek(Number(event.currentTarget.value))}
              onKeyDown={(event) => {
                if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) return
                event.preventDefault()
                const direction = event.key === 'ArrowLeft' || event.key === 'ArrowDown' ? -1 : 1
                seek((overview ? 0 : timeRef.current) + direction * 5_000)
              }}
            />
          </div>
        </div>

        <div className="scene-viewport" ref={viewportRef}>
          <SceneMap
            scene={scene}
            bounds={bounds}
            image={terrain.image}
            zonesOnImage={zonesOnImage}
            players={players}
            layers={layers}
            focusUserId={focusUserId}
            selectedKill={typeof selectedEvent === 'number' ? selectedEvent : null}
            overview={overview}
            playing={playing}
            pausedTime={playing || overview ? 0 : time}
            timeRef={timeRef}
            camera={cameras[mapKind]}
            onCamera={(camera) => setCameras((previous) => ({ ...previous, [mapKind]: camera }))}
            onHit={(hit) => {
              if (hit.kind === 'unit') {
                focusPlayer(hit.userId)
                setPane('players')
              } else {
                const event = events.find((entry) => entry.key === hit.index)
                if (event) chooseEvent(event)
              }
            }}
          />
        </div>

        {selected && (
          <div className="scene-selection" role="status">
            <time>{formatReplayTime(selected.time)}</time>
            <span>
              <strong>{selected.text}</strong>
              {selected.extra && <span className="scene-selection-detail">{selected.extra}</span>}
              {selected.key !== 'end' && selectedOnMap === null && (
                <span className="scene-selection-detail">{t(selected.point ? 'scene.event.outside' : 'scene.event.noLocation')}</span>
              )}
            </span>
          </div>
        )}

        <div className="scene-layers" role="group" aria-label={t('scene.layers')}>
          {layerOptions.filter((option) => option.show).map(({ key, label, swatch }) => (
            <button key={key} type="button" aria-pressed={layers[key]} onClick={() => setLayers((previous) => ({ ...previous, [key]: !previous[key] }))}>
              <span className={`scene-swatch scene-swatch--${swatch}`} aria-hidden="true" />
              {label}
            </button>
          ))}
        </div>

        {!terrain.image && (
          <div className="scene-map-status" role="status">
            <span>{t(terrain.loading ? 'scene.map.loading' : 'scene.mapMissing')}</span>
            {terrain.failed && <button type="button" className="scene-text-button" onClick={terrain.retry}>{t('player.refresh.retry')}</button>}
          </div>
        )}
        {scene.units.length === 0 && <div className="scene-map-status">{t('scene.noUnits')}</div>}
      </div>

      <aside className="scene-side">
        <SegControl<Pane>
          ariaLabel={t('scene.panel.aria')}
          options={[{ value: 'events', label: t('scene.feed') }, { value: 'players', label: t('scene.players') }]}
          value={pane}
          onChange={setPane}
        />
        {pane === 'events' ? (
          <>
            <div className="scene-side-summary">{tp('common.kills', scene.kills.length)}</div>
            {events.length === 0 ? <p className="scene-side-empty">{t('scene.feed.empty')}</p> : (
              <div className="scene-feed-list">
                {events.slice(0, eventLimit).map((event) => (
                  <button
                    key={event.key}
                    type="button"
                    aria-current={selectedEvent === event.key ? 'true' : undefined}
                    className={`scene-event${!overview && time >= event.time ? ' has-happened' : ''}`}
                    onClick={() => chooseEvent(event)}
                    title={t('scene.feed.jump')}
                  >
                    <time>{formatReplayTime(event.time)}</time>
                    <span className={event.key === 'end' ? 'scene-event-dot is-result' : 'scene-event-dot'} />
                    <span className="scene-event-body">
                      {event.text}
                      {event.extra && <small>{event.extra}</small>}
                    </span>
                  </button>
                ))}
                {events.length > eventLimit && (
                  <button type="button" className="btn scene-more" onClick={() => setEventLimit((limit) => limit + EVENT_PAGE_SIZE)}>{t('battles.more')}</button>
                )}
              </div>
            )}
          </>
        ) : (
          <div className="scene-roster">
            {focused && (
              <div className="scene-driver">
                <div>
                  <strong>{focused.nick}</strong>
                  {focusedVehicles.length > 0 && <small>{focusedVehicles.join(' · ')}</small>}
                </div>
                <button type="button" className="scene-text-button" onClick={() => setFocusUserId(null)}>{t('scene.focus.clear')}</button>
              </div>
            )}
            {roster.length === 0 && <p className="scene-side-empty">{t('scene.noUnits')}</p>}
            {roster.map(([team, members]) => (
              <div className="scene-roster-team" key={team}>
                <h3>{teamNames.get(team) ?? t('battlePage.team', { n: team })}</h3>
                <div className="scene-roster-list">
                  {members.map((player) => (
                    <button
                      key={player.userId}
                      type="button"
                      className="scene-roster-player"
                      aria-pressed={focusUserId === player.userId}
                      aria-label={t('scene.focus.set', { nick: player.nick })}
                      onClick={() => { focusPlayer(player.userId); showMapOnSmallScreen() }}
                    >
                      <span className={`scene-swatch scene-swatch--t${team}`} aria-hidden="true" />
                      {player.nick}
                    </button>
                  ))}
                </div>
              </div>
            ))}
          </div>
        )}
      </aside>
    </div>
  )
}

import assert from 'node:assert/strict'
import test from 'node:test'
import { constants, gzipSync, zstdCompressSync, zstdDecompressSync } from 'node:zlib'
import {
  compressEventsJson,
  decodeEventsPayload,
  encodeEventsJson,
  inflateEventsBlob,
  isColumnarEventsBlob,
  isGzipEventsBlob,
  isZstdEventsBlob,
} from './events-codec.js'

/** Millisecond timestamps and metre coordinates on a centimetre grid. */
function path(length: number, start: number, step: number) {
  return Array.from({ length }, (_, index) => ({
    t: 1_000 + index * 1_000,
    x: start + index * step + 0.01,
    y: 100 - (index % 7) - 0.04,
    z: -start - index * 3 - 0.15,
  }))
}

const events = {
  teamWon: 1,
  players: [{ slot: 0, userId: '1', name: 'Pilot', clanTag: '╔TST╕', title: 'title_x', team: 1 }],
  kills: [{ time: 1, killerPos: { t: 1, x: 2, y: 3, z: 4 } }],
  damage: [],
  chat: [],
  units: [
    { userId: '1', model: 'tankModels/us_m1', source: 'ground', path: path(300, 5_000, 4) },
    { userId: '', model: 'structures/radar', source: 'ground', path: Array.from({ length: 90 }, (_, i) => ({ t: i * 500, x: 938, y: 102, z: -13434 })) },
    { userId: '2', model: 'f_16', source: 'air', path: path(500, -20_000, 160) },
  ],
  zones: [],
  endTime: 600_000,
}

test('centimetre trajectories round-trip byte for byte in columnar v3', () => {
  const json = JSON.stringify(events)
  const blob = encodeEventsJson(json)
  assert.ok(isColumnarEventsBlob(blob))
  assert.deepEqual(blob.subarray(0, 5), Buffer.from('WTEV\x03'))
  assert.ok(!isZstdEventsBlob(blob) && !isGzipEventsBlob(blob))
  assert.equal(inflateEventsBlob(blob).toString('utf8'), json)
  assert.deepEqual(decodeEventsPayload(blob), events)
  assert.ok(blob.byteLength < compressEventsJson(Buffer.from(json, 'utf8')).byteLength, 'columns are smaller than zstd-JSON')
  const padded = new Uint8Array(blob.byteLength + 5)
  padded.set(blob, 5)
  assert.equal(inflateEventsBlob(padded.subarray(5)).toString('utf8'), json, 'Uint8Array with an offset')
})

function binaryBody(metadata: unknown, columns: number[]): Buffer {
  const json = Buffer.from(JSON.stringify(metadata))
  const length = Buffer.alloc(4)
  length.writeUInt32LE(json.length)
  return Buffer.concat([length, json, Buffer.from(columns)])
}

function binaryBlob(body: Buffer): Buffer {
  return Buffer.concat([Buffer.from('WTEV\x03'), zstdCompressSync(body)])
}

test('v3 groups tracks by axis and restores velocity and acceleration residuals', () => {
  const body = binaryBody({ units: [
    { path: { n: 4, b: [4, 4, 4, 4] } },
    { path: { n: 1, b: [1, 1, 1, 1] } },
  ] }, [
    20, 20, 0, 0, 6,    // t
    1, 4, 0, 0, 18,     // x
    0, 2, 2, 0, 15,     // y
    3, 0, 0, 0, 14,     // z
  ])
  const payload = { units: [
    { path: [
      { t: 10, x: -0.01, y: 0, z: -0.02 },
      { t: 20, x: 0.01, y: 0.01, z: -0.02 },
      { t: 30, x: 0.03, y: 0.03, z: -0.02 },
      { t: 40, x: 0.05, y: 0.06, z: -0.02 },
    ] },
    { path: [{ t: 3, x: 0.09, y: -0.08, z: 0.07 }] },
  ] }
  assert.deepEqual(decodeEventsPayload(binaryBlob(body)), payload)
  const encoded = encodeEventsJson(JSON.stringify(payload))
  assert.deepEqual(encoded.subarray(0, 5), Buffer.from('WTEV\x03'))
  assert.deepEqual(zstdDecompressSync(encoded.subarray(5)), body)
})

test('v3 preserves extreme signed coordinates and irregular replay timestamps', () => {
  const edge = (2 ** 40 - 1) / 100
  const times = [10, 20, 30, 40, 40, 90, 5000, 4999, 2 ** 40 - 1, 1 - 2 ** 40]
  const samples = times.map((t, index) => {
    const x = index % 2 === 0 ? -edge : edge
    return { t, x, y: -x, z: index % 3 === 0 ? edge : -edge }
  })
  const json = JSON.stringify({ units: [{ path: samples }] })
  const blob = encodeEventsJson(json)
  assert.ok(isColumnarEventsBlob(blob))
  assert.equal(inflateEventsBlob(blob).toString('utf8'), json)
})

test('paths that cannot be represented in columns retain their original points', () => {
  const mixed = {
    teamWon: 0,
    units: [
      { model: 'a', path: path(50, 10, 3) },
      { model: 'sub-centimetre', path: [{ t: 1, x: 0.512, y: 2, z: 3 }, { t: 2, x: 1.25, y: 2, z: 3 }] },
      { model: 'лишний ключ', path: [{ t: 1, x: 1, y: 2, z: 3, speed: 4 }] },
      { model: 'другой порядок', path: [{ x: 1, t: 1, y: 2, z: 3 }] },
      { model: 'огромные', path: [{ t: 1, x: 2 ** 41, y: 2, z: 3 }] },
      { model: 'пусто', path: [] },
      { model: 'без траектории' },
      { model: 'null', path: null },
      'не объект',
    ],
  }
  const json = JSON.stringify(mixed)
  const blob = encodeEventsJson(json)
  assert.ok(isColumnarEventsBlob(blob))
  assert.equal(inflateEventsBlob(blob).toString('utf8'), json)
  assert.deepEqual(decodeEventsPayload(blob), mixed)
})

test('plain zstd preserves the exact input when columnar encoding is ineligible', () => {
  for (const json of [
    JSON.stringify({ teamWon: 1, kills: [{ time: 1 }], units: [] }),
    JSON.stringify({ teamWon: 1 }),
    JSON.stringify([1, 2, 3]),
    // A path object in the input would collide with column metadata.
    JSON.stringify({ units: [{ path: { t: [1], x: [1], y: [1], z: [1] } }, { path: path(3, 1, 1) }] }),
    JSON.stringify({ units: [{ path: { n: 1, b: [1, 1, 1, 1] } }, { path: path(3, 1, 1) }] }),
    JSON.stringify({ units: [{ path: path(3, 1, 1) }] }, null, 2),
    'не JSON',
  ]) {
    const blob = encodeEventsJson(json)
    assert.ok(isZstdEventsBlob(blob), json)
    assert.equal(inflateEventsBlob(blob).toString('utf8'), json)
  }
})

test('zstd-JSON и gzip прежних версий читаются', () => {
  const json = Buffer.from(JSON.stringify(events), 'utf8')
  for (const blob of [compressEventsJson(json), gzipSync(json)]) {
    assert.deepEqual(inflateEventsBlob(blob), json)
    assert.deepEqual(decodeEventsPayload(blob), events)
  }
  const gzip = gzipSync(json)
  const padded = new Uint8Array(gzip.byteLength + 3)
  padded.set(gzip, 3)
  assert.deepEqual(inflateEventsBlob(padded.subarray(3)), json)
})

test('columnar v1 and v2 decode their original units into metres', () => {
  const columns = { units: [{ path: { t: [5, 6], x: [11, -2], y: [-4, 10], z: [3, -8] } }] }
  const frame = zstdCompressSync(Buffer.from(JSON.stringify(columns)))
  for (const [version, scale] of [[1, 1], [2, 100]] as const) {
    const blob = Buffer.concat([Buffer.from(`WTEV${String.fromCharCode(version)}`), frame])
    assert.ok(isColumnarEventsBlob(blob))
    assert.deepEqual(decodeEventsPayload(blob), {
      units: [{ path: [
        { t: 5, x: 11 / scale, y: -4 / scale, z: 3 / scale },
        { t: 11, x: 9 / scale, y: 6 / scale, z: -5 / scale },
      ] }],
    })
  }
})

test('unknown events blob versions are rejected', () => {
  assert.throws(() => inflateEventsBlob(new Uint8Array([1, 2, 3, 4])), /Unknown events_blob format/)
  assert.throws(() => inflateEventsBlob(new Uint8Array()), /Unknown events_blob format/)
  assert.throws(() => decodeEventsPayload(Buffer.from('WTEV')), /Unknown events_blob format/)
  assert.throws(() => decodeEventsPayload(Buffer.from('WTEV\x04unknown')), /Unknown events_blob format/)
})

test('corrupt columnar blobs are rejected', () => {
  const header = Buffer.from('WTEV\x02')
  const columnar = (document: unknown) => Buffer.concat([
    header,
    zstdCompressSync(Buffer.from(JSON.stringify(document), 'utf8'), {
      params: { [constants.ZSTD_c_compressionLevel]: 3 },
    }),
  ])
  const cases: [unknown, RegExp][] = [
    [{ teamWon: 1 }, /missing units array/],
    [{ units: [{ path: { t: [1], x: [1], y: [1] } }] }, /must be arrays/],
    [{ units: [{ path: { t: [1, 2], x: [1], y: [1], z: [1] } }] }, /invalid lengths/],
    [{ units: [{ path: { t: [], x: [], y: [], z: [] } }] }, /invalid lengths/],
    [{ units: [{ path: { t: [1, null], x: [1, 1], y: [1, 1], z: [1, 1] } }] }, /not an integer/],
    [{ units: [{ path: { t: [1, '2'], x: [1, 1], y: [1, 1], z: [1, 1] } }] }, /not an integer/],
    [{ units: [{ path: { t: [0.5], x: [1], y: [1], z: [1] } }] }, /not an integer/],
    [{ units: [{ path: { t: [2 ** 39, 2 ** 39], x: [1, 1], y: [1, 1], z: [1, 1] } }] }, /out of range/],
  ]
  for (const [document, error] of cases) {
    assert.throws(() => decodeEventsPayload(columnar(document)), error, JSON.stringify(document))
  }
  assert.throws(() => decodeEventsPayload(Buffer.concat([header, Buffer.from('garbage')])))
})

test('v3 rejects malformed envelopes, counts and column lengths', () => {
  assert.throws(() => decodeEventsPayload(binaryBlob(Buffer.alloc(3))), /missing metadata length/)
  assert.throws(() => decodeEventsPayload(binaryBlob(Buffer.from([100, 0, 0, 0]))), /truncated metadata/)
  const cases: [unknown, number[], RegExp][] = [
    [{}, [], /missing units array/],
    [{ units: [{ path: { n: 0, b: [1, 1, 1, 1] } }] }, [], /invalid trajectory point count/],
    [{ units: [{ path: { n: 2 ** 30, b: [] } }] }, [], /invalid trajectory point count/],
    [{ units: [{ path: { n: 1, b: [1] } }] }, [], /missing trajectory column lengths/],
    [{ units: [{ path: { n: 2, b: [1, 2, 2, 2] } }] }, [], /invalid trajectory column length/],
    [{ units: [{ path: { n: 1, b: [8, 1, 1, 1] } }] }, [], /invalid trajectory column length/],
    [{ units: [{ path: { n: 1, b: [1, 1, 1, 1] } }] }, [0, 0, 0], /truncated trajectory columns/],
    [{ units: [] }, [0], /unused trajectory bytes/],
  ]
  for (const [metadata, columns, error] of cases) {
    assert.throws(() => decodeEventsPayload(binaryBlob(binaryBody(metadata, columns))), error)
  }
})

test('v3 bounds each residual to its lane and validates restored point ranges', () => {
  const cases: [number[], RegExp][] = [
    [[128], /truncated trajectory residual/],
    [Array(7).fill(128), /trajectory residual is too long/],
    [[0, 0], /unused trajectory column bytes/],
    [[128, 128, 128, 128, 128, 64], /point value is out of range/],
  ]
  for (const [time, error] of cases) {
    const metadata = { units: [{ path: { n: 1, b: [time.length, 1, 1, 1] } }] }
    assert.throws(() => decodeEventsPayload(binaryBlob(binaryBody(metadata, [...time, 0, 0, 0]))), error)
  }
})

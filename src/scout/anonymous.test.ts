import assert from 'node:assert/strict'
import test from 'node:test'
import {
  ANONYMOUS_WINDOWS_SEC,
  fakeFirstName,
  fakeFirstNames,
  guessAnonymous,
  guessTeamPlayers,
  looksAnonymous,
  type TeamRecoveryAnchor,
} from './anonymous.js'

const names = fakeFirstNames(['Abraham5625', 'Kazuhiko4134', 'Cassidy35', 'not a fake', 'smoke5112'])

test('anonymiser names are a listed first name and 1–4 digits', () => {
  assert.deepEqual([...names].sort(), ['Abraham', 'Cassidy', 'Kazuhiko'])
  assert.equal(fakeFirstName('Akiyuki61'), 'Akiyuki')
  assert.equal(fakeFirstName('kexik1234'), null)
  assert.equal(fakeFirstName('Abraham56250'), null)
  assert.equal(fakeFirstName('Abraham'), null)
  assert.equal(looksAnonymous('Abraham1', names), true)
  // The last word: the squadron tag may stay in front of it.
  assert.equal(looksAnonymous('-BLOB1- Kazuhiko977', names), true)
  // Shaped like a fake, but a real nick's name is not on the list.
  assert.equal(looksAnonymous('Smoke5112', names), false)
})

test('the lone fake row is the squadron\'s only recent anonymous player; ties and doubt give no guess', () => {
  const now = 10_000_000
  const recent = { userId: '1', nick: 'Otamanchikk', lastSeen: now - 3_600 }
  const older = { userId: '2', nick: 'Other', lastSeen: now - 2 * 86_400 }
  const unread = ['Loupak', 'Abraham5625']
  // The 6 h window holds one: the older candidate does not matter.
  assert.deepEqual(guessAnonymous(unread, names, [recent, older], new Set(), now), { index: 1, userId: '1', nick: 'Otamanchikk' })
  // Nobody in 6 h: the 3 days hold one.
  assert.deepEqual(guessAnonymous(unread, names, [older], new Set(), now), { index: 1, userId: '2', nick: 'Other' })
  // Two in the first window holding any: no guess.
  assert.equal(guessAnonymous(unread, names, [recent, { ...older, lastSeen: now - 60 }], new Set(), now), null)
  // A candidate recognised by their own nick on the screenshot is not hiding.
  assert.deepEqual(guessAnonymous(unread, names, [recent, older], new Set(['1']), now)?.userId, '2')
  // Beyond the last window, two fake rows, or none: no guess.
  assert.equal(guessAnonymous(unread, names, [{ ...older, lastSeen: now - ANONYMOUS_WINDOWS_SEC.at(-1)! - 1 }], new Set(), now), null)
  assert.equal(guessAnonymous(['Abraham5625', 'Cassidy35'], names, [recent], new Set(), now), null)
  assert.equal(guessAnonymous(['Loupak'], names, [recent], new Set(), now), null)
})

test('guessTeamPlayers recovers 1-anon and 2+-anon via co-play anchor and lexicographic userId bounds', () => {
  const now = 10_000_000
  // Recognised rows in strict lexicographic userId order (tied scores at battle start):
  // row 0: '100', row 1: [anon A -> '200'], row 2: '300', row 3: '400', row 4: [anon B -> '500'], row 5: '600', row 6: '700', row 7: '800'
  const recognised = [
    { userId: '100', row: 0 },
    { userId: '300', row: 2 },
    { userId: '400', row: 3 },
    { userId: '600', row: 5 },
    { userId: '700', row: 6 },
    { userId: '800', row: 7 },
  ]
  const anchor: TeamRecoveryAnchor = {
    endTime: now - 600,
    members: [
      { userId: '100', nick: 'P1', isAnonymous: false },
      { userId: '200', nick: 'AnonA', isAnonymous: true },
      { userId: '300', nick: 'P3', isAnonymous: false },
      { userId: '400', nick: 'P4', isAnonymous: false },
      { userId: '500', nick: 'AnonB', isAnonymous: true },
      { userId: '600', nick: 'P6', isAnonymous: false },
      { userId: '700', nick: 'P7', isAnonymous: false },
      { userId: '800', nick: 'P8', isAnonymous: false },
    ],
  }
  const multi = guessTeamPlayers(
    recognised,
    [
      { index: 0, row: 4, text: 'Kazuhiko4134' },
      { index: 1, row: 1, text: 'Abraham5625' },
    ],
    names,
    [],
    [anchor],
    now,
  )
  assert.deepEqual(multi, [
    { index: 1, userId: '200', nick: 'AnonA', kind: 'anonymous' },
    { index: 0, userId: '500', nick: 'AnonB', kind: 'anonymous' },
  ])

  // If lexicographic order is broken (scores no longer tied), 2+-anon assignment refuses to guess.
  const untied = recognised.map((r) => (r.row === 0 ? { ...r, userId: '999' } : r))
  assert.deepEqual(
    guessTeamPlayers(
      untied,
      [
        { index: 0, row: 4, text: 'Kazuhiko4134' },
        { index: 1, row: 1, text: 'Abraham5625' },
      ],
      names,
      [],
      [anchor],
      now,
    ),
    [],
  )

  // Clan-candidate fallback disambiguates two recent clan anons using lexicographic userId bounds.
  const clanFallback = guessTeamPlayers(
    recognised,
    [{ index: 0, row: 1, text: 'Abraham5625' }],
    names,
    [
      { userId: '250', nick: 'InsideBounds', lastSeen: now - 1_200 },
      { userId: '550', nick: 'OutsideBounds', lastSeen: now - 1_200 },
    ],
    [],
    now,
  )
  assert.deepEqual(clanFallback, [{ index: 0, userId: '250', nick: 'InsideBounds', kind: 'anonymous' }])
})

test('guessTeamPlayers recovers a single non-anonymous OCR miss only with a fresh high-overlap anchor and valid userId bounds', () => {
  const now = 10_000_000
  const recognised = [
    { userId: '100', row: 0 },
    { userId: '200', row: 1 },
    { userId: '300', row: 2 },
    // row 3 unread non-anon -> should match '400' inside ('300', '500')
    { userId: '500', row: 4 },
    { userId: '600', row: 5 },
    { userId: '700', row: 6 },
    { userId: '800', row: 7 },
  ]
  const freshAnchor: TeamRecoveryAnchor = {
    endTime: now - 900, // 15 min ago <= 30 min
    members: [
      { userId: '100', nick: 'P1', isAnonymous: false },
      { userId: '200', nick: 'P2', isAnonymous: false },
      { userId: '300', nick: 'P3', isAnonymous: false },
      { userId: '400', nick: 'MissedOcr', isAnonymous: false },
      { userId: '500', nick: 'P5', isAnonymous: false },
      { userId: '600', nick: 'P6', isAnonymous: false },
      { userId: '700', nick: 'P7', isAnonymous: false },
      { userId: '800', nick: 'P8', isAnonymous: false },
    ],
  }
  const unread = [{ index: 0, row: 3, text: 'GarbledNick' }]
  assert.deepEqual(
    guessTeamPlayers(recognised, unread, names, [], [freshAnchor], now),
    [{ index: 0, userId: '400', nick: 'MissedOcr', kind: 'ocr' }],
  )

  // Stale anchor (> 30 min) is rejected for OCR recovery.
  assert.deepEqual(
    guessTeamPlayers(recognised, unread, names, [], [{ ...freshAnchor, endTime: now - 2_400 }], now),
    [],
  )
  // Missing player whose userId falls outside ('300', '500') is rejected.
  const badIdAnchor: TeamRecoveryAnchor = {
    ...freshAnchor,
    members: freshAnchor.members.map((m) => (m.userId === '400' ? { ...m, userId: '950' } : m)),
  }
  assert.deepEqual(guessTeamPlayers(recognised, unread, names, [], [badIdAnchor], now), [])
  // Fewer than 6 recognised rows is rejected for OCR recovery.
  assert.deepEqual(guessTeamPlayers(recognised.slice(0, 5), unread, names, [], [freshAnchor], now), [])
})

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseWtNick } from './voice-tracker.js'

test('Discord WT nicks accept parentheses with or without a separating space', () => {
  for (const displayName of ['Pilot (Name)', 'Pilot(Name)', 'Pilot  (Name)', 'Pilot\t(Name)']) {
    assert.equal(parseWtNick(displayName), 'Pilot', displayName)
  }
})

test('Discord WT nicks trim surrounding whitespace and stop at the first parenthesis', () => {
  assert.equal(parseWtNick('  Pilot(Name) (Role)  '), 'Pilot')
  assert.equal(parseWtNick('  Pilot  (Name)  '), 'Pilot')
})

test('Discord names without parentheses keep the entire nick', () => {
  assert.equal(parseWtNick('  Pilot_Name  '), 'Pilot_Name')
  assert.equal(parseWtNick('Pilot Name'), 'Pilot Name')
  assert.equal(parseWtNick(''), '')
})

import assert from 'node:assert/strict'
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { readGaijinCredentials } from './wt-gaijin-login.js'

test('Gaijin recovery reads a private opt-in credentials file from its browser profile', async (t) => {
  const profile = await mkdtemp(join(tmpdir(), 'wt-gaijin-login-'))
  t.after(() => rm(profile, { recursive: true }))
  const file = join(profile, 'gaijin-login.json')
  const credentials = { login: 'test@example.test', password: 'pass with spaces and ${literal characters}' }

  assert.equal(await readGaijinCredentials(profile), null)
  await writeFile(file, JSON.stringify(credentials), { mode: 0o600 })
  assert.deepEqual(await readGaijinCredentials(profile), credentials)
})

test('Gaijin recovery rejects a malformed or shared credentials file and keeps its content private', async (t) => {
  const profile = await mkdtemp(join(tmpdir(), 'wt-gaijin-login-'))
  t.after(() => rm(profile, { recursive: true }))
  const file = join(profile, 'gaijin-login.json')
  const warning = t.mock.method(console, 'warn', () => undefined)
  const credentials = { login: 'test@example.test', password: 'fixture-password' }

  await writeFile(file, '{"password":"fixture-password"}', { mode: 0o600 })
  assert.equal(await readGaijinCredentials(profile), null)
  if (process.platform !== 'win32') {
    await writeFile(file, JSON.stringify(credentials))
    await chmod(file, 0o644)
    assert.equal(await readGaijinCredentials(profile), null)
  }
  assert.ok(warning.mock.calls.length > 0)
  assert.ok(warning.mock.calls.every(({ arguments: args }) => !String(args[0]).includes(credentials.password)))
})

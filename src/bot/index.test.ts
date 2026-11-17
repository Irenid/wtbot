import assert from 'node:assert/strict'
import test from 'node:test'
import { ApplicationFlagsBitField, Client, GatewayIntentBits, REST, Routes } from 'discord.js'
import { config } from '../config.js'
import { startBot } from './index.js'
import { commands } from './commands/index.js'
import { botText, LOCALES } from '../i18n/index.js'

test('a failed application lookup rejects startup before login instead of disabling screenshot scouting', async (t) => {
  t.mock.getter(config, 'token', () => 'test-token')
  const failure = new Error('Connect Timeout Error')
  t.mock.method(REST.prototype, 'get', async () => { throw failure })
  const login = t.mock.method(Client.prototype, 'login', async () => 'test-token')

  await assert.rejects(startBot(), (error: unknown) => {
    assert.ok(error instanceof Error)
    assert.match(error.message, /Could not read Discord application flags/)
    assert.equal(error.cause, failure)
    return true
  })
  assert.equal(login.mock.callCount(), 0)
})

for (const flag of ['GatewayMessageContent', 'GatewayMessageContentLimited', null] as const) {
  test(`startup requests message content only when allowed by ${flag ?? 'neither flag'}`, async (t) => {
    t.mock.getter(config, 'token', () => 'test-token')
    const flags = flag === null ? 0 : ApplicationFlagsBitField.Flags[flag]
    const get = t.mock.method(REST.prototype, 'get', async () => ({ flags }))
    t.mock.method(Client.prototype, 'login', async () => 'test-token')
    t.mock.method(console, 'warn', () => undefined)

    const client = await startBot()
    try {
      assert.equal(get.mock.calls[0]?.arguments[0], Routes.currentApplication())
      assert.equal(client.options.intents.has(GatewayIntentBits.MessageContent), flag !== null)
      assert.equal(client.options.intents.has(GatewayIntentBits.GuildMessages), true)
    } finally {
      await client.destroy()
    }
  })
}


test('wtbot leaves nickname commands and member events to rulebot', async (t) => {
  t.mock.getter(config, 'token', () => 'test-token')
  const flags = ApplicationFlagsBitField.Flags.GatewayGuildMembers | ApplicationFlagsBitField.Flags.GatewayGuildMembersLimited
  t.mock.method(REST.prototype, 'get', async () => ({ flags }))
  t.mock.method(Client.prototype, 'login', async () => 'test-token')
  t.mock.method(console, 'warn', () => undefined)
  const client = await startBot()
  try {
    assert.equal(client.options.intents.has(GatewayIntentBits.GuildMembers), false)
    assert.equal(commands.has('nicknames'), false)
    for (const locale of LOCALES) {
      const settings = commands.get('settings')!.definition(botText(locale)).toJSON()
      assert.equal(settings.options?.some((option) => option.name === 'nicknames'), false)
    }
  } finally {
    await client.destroy()
  }
})

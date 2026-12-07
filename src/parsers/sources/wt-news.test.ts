import assert from 'node:assert/strict'
import { afterEach, beforeEach, test } from 'node:test'
import { closeDb, getLatestItems, initDb } from '../../db/index.js'
import { buildNewsEmbed } from '../../bot/news-announcer.js'
import {
  extractPatchnoteExcerpt,
  NEWS_SOURCE,
  parseForumNewsList,
  parsePatchnotesList,
  runNewsPoll,
  type StoredNewsData,
} from './wt-news.js'
import { resetWtTransportState } from './wt-request.js'

beforeEach(() => {
  initDb(':memory:', { allowCreate: true })
  resetWtTransportState()
})

afterEach(() => {
  closeDb()
})

test('parsePatchnotesList, extractPatchnoteExcerpt, and parseForumNewsList decode official news payloads', () => {
  const list = parsePatchnotesList({
    status: 200,
    result: [
      { id: 470, title: 'Update 2.61.0.63', titleshort: 'Minor fixes', kind: 'patchnote', version: '2.61.0.63', date: 1796600000 },
    ],
  })
  assert.equal(list.length, 1)
  assert.equal(list[0]?.version, '2.61.0.63')

  const excerpt = extractPatchnoteExcerpt({
    status: 200,
    result: {
      id: 470,
      content: [
        { t: 'h2', v: 'Ground Vehicles' },
        { t: 'list', v: ['Fixed armor bug.', 'Adjusted BR.'] },
      ],
    },
  })
  assert.match(excerpt, /\*\*Ground Vehicles\*\*/)
  assert.match(excerpt, /• Fixed armor bug\./)

  const forum = parseForumNewsList({
    topic_list: {
      topics: [
        { id: 1, title: 'Pinned', slug: 'pinned', pinned: true },
        { id: 364110, title: 'Devblog: New Jet', slug: 'devblog-new-jet', pinned: false, created_at: '2026-12-07T10:00:00Z', excerpt: '<b>Details</b>' },
      ],
    },
  })
  assert.equal(forum.length, 1)
  assert.equal(forum[0]?.id, 364110)
  assert.equal(forum[0]?.excerpt, 'Details')
})

test('runNewsPoll stores localized patchnotes and forum items and buildNewsEmbed picks guild locale', async (t) => {
  t.mock.method(globalThis, 'fetch', async (url: string | URL | Request) => {
    const href = String(url)
    resetWtTransportState()
    if (href.includes('/patchnotes/warthunder/en/470/')) {
      return Response.json({ status: 200, result: { id: 470, content: [{ t: 'text', v: 'English notes.' }] } })
    }
    if (href.includes('/patchnotes/warthunder/ru/470/')) {
      return Response.json({ status: 200, result: { id: 470, content: [{ t: 'text', v: 'Русские заметки.' }] } })
    }
    if (href.includes('/patchnotes/warthunder/en/')) {
      return Response.json({
        status: 200,
        result: [{ id: 470, title: 'Update 2.61.0.63', kind: 'patchnote', version: '2.61.0.63', date: 1796600000 }],
      })
    }
    if (href.includes('/patchnotes/warthunder/ru/')) {
      return Response.json({
        status: 200,
        result: [{ id: 470, title: 'Обновление 2.61.0.63', kind: 'patchnote', version: '2.61.0.63', date: 1796600000 }],
      })
    }
    return Response.json({
      topic_list: {
        topics: [{ id: 364110, title: 'Devblog', slug: 'devblog', pinned: false, created_at: '2026-12-07T10:00:00Z', excerpt: 'Summary' }],
      },
    })
  })

  const result = await runNewsPoll(new AbortController().signal)
  assert.match(result.summary, /2 changed/)
  const stored = getLatestItems(10, NEWS_SOURCE)
  assert.equal(stored.length, 2)
  const patchItem = stored.find((i) => i.externalId === 'patchnote:470')!
  const data = patchItem.data as StoredNewsData

  const enEmbed = buildNewsEmbed(data, 'en').toJSON()
  const ruEmbed = buildNewsEmbed(data, 'ru').toJSON()
  assert.equal(enEmbed.title, 'Update 2.61.0.63')
  assert.equal(enEmbed.description, 'English notes.')
  assert.equal(ruEmbed.title, 'Обновление 2.61.0.63')
  assert.equal(ruEmbed.description, 'Русские заметки.')
})

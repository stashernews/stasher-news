/* eslint-env jest */
import resolvers, { hitsToItems, attachHighlights } from '@/api/resolvers/search'
import { LIMIT } from '@/lib/cursor'

jest.mock('../../../components/editor', () => ({ __esModule: true, SNEditor: 'textarea' }))
jest.mock('../../../api/payIn', () => ({ __esModule: true, default: {} }))
jest.mock('../../../lib/lexical/server/html', () => ({ __esModule: true, lexicalHTMLGenerator: async () => '' }))
jest.mock('../../../lib/siteSettings', () => ({ getSiteSettings: async () => ({}) }))
jest.mock('../../../api/search/model-id', () => ({ resolveOpensearchModelId: async () => 'a' }))

const capture = () => {
  const models = { $queryRawUnsafe: jest.fn().mockResolvedValue([]) }
  return { models, sql: () => models.$queryRawUnsafe.mock.calls[0][0], args: () => models.$queryRawUnsafe.mock.calls[0].slice(1) }
}

test('only positive integer hit ids reach the statement, as numbers', async () => {
  const { models, sql } = capture()
  const hits = [
    { _source: { id: 5 } }, { _source: { id: '5; SELECT pg_sleep(0), 0' } }, { _source: { id: 'abc' } },
    { _source: { id: null } }, { _source: { id: 0 } }, { _source: { id: '7' } }
  ]
  await hitsToItems(hits, { me: null, models, orderBy: '' })
  expect(sql()).toContain('VALUES (5, 0),(7, 1)')
  expect(sql()).not.toContain('pg_sleep')
})

test('a hit list with no usable id queries nothing', async () => {
  const { models } = capture()
  await expect(hitsToItems([{ _source: { id: 'x' } }], { me: null, models, orderBy: '' })).resolves.toEqual([])
  expect(models.$queryRawUnsafe).not.toHaveBeenCalled()
})

// Item.id is a 32-bit integer column. Only a number that is a safe integer in
// that range, or a string of decimal digits whose value is, may name an item:
// Number() alone turns a boolean, an array, exponent or hex notation, a
// padded string and a leading zero into an id.
const hit = (id, highlight) => ({ _source: { id }, ...(highlight && { highlight }) })

test.each([['a number', 7], ['a decimal string', '7']])('accepts %s', async (_, id) => {
  const { models, sql } = capture()
  await hitsToItems([hit(id)], { me: null, models, orderBy: '' })
  expect(sql()).toContain('VALUES (7, 0)')
})

test.each([
  ['a boolean', true], ['an array', [7]], ['a float', 1.5], ['exponent notation', '1e3'],
  ['hex notation', '0x10'], ['a blank string', ''], ['a padded string', ' 5'],
  ['a string with a trailing space', '5 '], ['a signed string', '+5'],
  ['a leading zero', '007'], ['zero as a string', '0'], ['digits followed by text', '7abc'],
  ['zero', 0], ['a negative number', -1], ['an id beyond the 32-bit range', 2147483648]
])('rejects %s', async (_, id) => {
  const { models } = capture()
  await expect(hitsToItems([hit(id)], { me: null, models, orderBy: '' })).resolves.toEqual([])
  expect(models.$queryRawUnsafe).not.toHaveBeenCalled()
})

test('a hit list mixing accepted and rejected ids builds the statement from the accepted ones only', async () => {
  const { models, sql } = capture()
  await hitsToItems([hit(7), hit(true), hit('8'), hit([9]), hit('1e3'), hit('007')], { me: null, models, orderBy: '' })
  expect(sql()).toContain('VALUES (7, 0),(8, 1)')
})

test('attachHighlights attaches highlights only to items whose id was accepted', () => {
  const items = [{ id: 1, title: 'one' }, { id: 7, title: 'seven' }, { id: 1000, title: 'thousand' }]
  const hits = [
    hit(true, { title: ['***boolean***'] }),
    hit(7, { title: ['***seven***'] }),
    hit('1e3', { title: ['***exponent***'] })
  ]
  const out = attachHighlights(items, hits)
  expect(out.map(item => item.searchTitle)).toEqual(['one', '***seven***', 'thousand'])
})

test('attachHighlights skips a hit without a usable _source', () => {
  const items = [{ id: 5, title: 'plain title' }]
  const hits = [
    { _source: { id: 5 }, highlight: { title: ['***hi***'] } },
    { _source: null }
  ]
  const out = attachHighlights(items, hits)
  expect(out[0].searchTitle).toBe('***hi***')
})

// A hit page is full even when its last hit cannot be hydrated: the cursor must
// advance by the hits consumed, or pagination silently ends whenever an
// OpenSearch document names an item the DB no longer has.
function hitPage (size, lastId) {
  return Array.from({ length: size }, (_, i) => ({ _source: { id: i < size - 1 ? i + 1 : lastId } }))
}

function searchContext (hits) {
  const hydrated = hits.map(h => h._source).filter(s => Number.isInteger(s.id)).map(s => ({ id: s.id, title: 't' }))
  const models = { $queryRawUnsafe: jest.fn(async () => hydrated) }
  const search = {
    search: jest.fn(async (req) => req.size === 0
      ? { body: { suggest: {} } }
      : { body: { hits: { hits } } })
  }
  return { me: null, models, search, userLoader: { load: jest.fn() } }
}

test('search: a full hit page with an unusable last id still returns a next cursor', async () => {
  const hits = hitPage(LIMIT, 'not-an-id')
  const ctx = searchContext(hits)
  const out = await resolvers.Query.search(null, { q: 'x' }, ctx)
  expect(out.items).toHaveLength(LIMIT - 1)
  expect(out.cursor).not.toBeNull()
})

test('search: a short hit page still returns no next cursor', async () => {
  const hits = hitPage(LIMIT - 1, LIMIT - 1)
  const ctx = searchContext(hits)
  const out = await resolvers.Query.search(null, { q: 'x' }, ctx)
  expect(out.items).toHaveLength(LIMIT - 1)
  expect(out.cursor).toBeNull()
})

test('related: a full hit page with an unusable last id still returns a next cursor', async () => {
  const hits = hitPage(5, null)
  const ctx = searchContext(hits)
  const out = await resolvers.Query.related(null, { title: 'x', limit: 5 }, ctx)
  expect(out.items).toHaveLength(4)
  expect(out.cursor).not.toBeNull()
})

test('related: a short hit page still returns no next cursor', async () => {
  const hits = hitPage(4, 4)
  const ctx = searchContext(hits)
  const out = await resolvers.Query.related(null, { title: 'x', limit: 5 }, ctx)
  expect(out.items).toHaveLength(4)
  expect(out.cursor).toBeNull()
})

/* eslint-env jest */
import resolvers, { assertCommentableParent, authorOrLive, authorOrLiveOrDeletedWhere } from '@/api/resolvers/item'

jest.mock('../../../components/editor', () => ({ __esModule: true, SNEditor: 'textarea' }))
jest.mock('../../../api/payIn', () => ({ __esModule: true, default: {} }))
jest.mock('../../../lib/lexical/server/html', () => ({ __esModule: true, lexicalHTMLGenerator: async () => '' }))

const HIDDEN = 8001
const FUNDED = ['FUNDED', 'EXPIRED', 'AWARDED', 'REFUNDED', 'ROLLED_OVER']

const LIVE = { AND: [{ feeStatus: { not: 'PENDING_FEE' } }, { OR: [{ bountyPiconeros: 0n }, { bountyStatus: { in: FUNDED } }] }] }

test('Item.parent applies the fee and bounty gate for a stranger, admitting a deleted tombstone', async () => {
  let captured
  const models = { item: { findFirst: async (args) => { captured = args; return null } } }
  const reply = { id: 8002, parentId: HIDDEN }
  await resolvers.Item.parent(reply, null, { models, me: { id: 9 } })
  expect(captured.where).toEqual({
    id: HIDDEN,
    OR: [
      { userId: 9 },
      { deletedAt: { not: null } },
      LIVE
    ]
  })
})

test.each(['parent', 'root'])('Item.%s sanitizes a deleted job for non-authors', async (field) => {
  const deletedJob = {
    id: HIDDEN,
    userId: 77,
    parentId: null,
    createdAt: new Date('2026-01-01T00:00:00Z'),
    deletedAt: new Date('2026-02-01T00:00:00Z'),
    subNames: ['jobs'],
    title: 'deleted by author',
    text: '*deleted by author*',
    company: 'Acme',
    location: 'Berlin',
    remote: true,
    uploadId: 44,
    url: 'https://example.com/job',
    pollCost: 100,
    imgproxyUrls: { x: { url: 'signed' } },
    xPreview: { statusUrl: 'https://x.com/status/1' },
    bountyPiconeros: 0n,
    bountyStatus: 'UNFUNDED'
  }
  const models = {
    item: { findFirst: async () => deletedJob },
    $queryRawUnsafe: async () => [deletedJob]
  }
  const reply = { id: 8002, parentId: HIDDEN, rootId: HIDDEN }
  await expect(resolvers.Item[field](reply, null, { models, me: { id: 9 } })).resolves.toMatchObject({
    ...deletedJob,
    company: null,
    location: null,
    remote: null,
    uploadId: null,
    url: null,
    pollCost: null,
    imgproxyUrls: null,
    xPreview: null
  })
  await expect(resolvers.Item[field](reply, null, { models, me: { id: 77 } })).resolves.toBe(deletedJob)
})

test('Item.parent applies the gate for an anonymous caller without the author override', async () => {
  let captured
  const models = { item: { findFirst: async (args) => { captured = args; return null } } }
  await resolvers.Item.parent({ id: 8002, parentId: HIDDEN }, null, { models, me: null })
  expect(captured.where.OR).toEqual([{ deletedAt: { not: null } }, LIVE])
})

test('Item.root puts the same gate in its statement, admitting a deleted tombstone', async () => {
  let captured
  const models = { $queryRawUnsafe: async (...args) => { captured = args; return [] } }
  const reply = { id: 8002, rootId: HIDDEN }
  await resolvers.Item.root(reply, null, { models, me: null })
  const [sql, arg] = captured
  expect(arg).toBe(HIDDEN)
  expect(sql).toContain('("Item"."deletedAt" IS NOT NULL OR (COALESCE("Item"."feeStatus", \'FEE_NOT_REQUIRED\') <> \'PENDING_FEE\'')
  // itemQueryWithMeta wraps the gate in an outer SELECT that itself JOINs on
  // "Item"."userId" and filters turf pins on deletedAt, so the "no author
  // override" invariant is asserted on the gate predicate authorOrLive(null)
  // emits, not on the wrapped statement.
  expect(authorOrLive(null)).not.toContain('"Item"."userId" = ')
  await resolvers.Item.root(reply, null, { models, me: { id: 7 } })
  expect(captured[0]).toContain('("Item"."userId" = 7 OR "Item"."deletedAt" IS NOT NULL OR (COALESCE("Item"."feeStatus"')
})

test('Item.root never trusts a preloaded root: every read goes through the guarded query', async () => {
  let captured
  const models = { $queryRawUnsafe: async (...args) => { captured = args; return [] } }
  const reply = { id: 8002, rootId: HIDDEN, root: { id: HIDDEN, title: 'deleted by author' } }
  const root = await resolvers.Item.root(reply, null, { models, me: null })
  expect(root ?? null).toBeNull()
  expect(captured).toBeDefined()
})

test('a reply cannot be planted under a gate-hidden parent', async () => {
  let captured
  const models = { item: { findFirst: async (args) => { captured = args; return null } } }
  await expect(assertCommentableParent({ models, me: { id: 9 }, parentId: HIDDEN })).rejects.toThrow('cannot comment on unpaid item')
  expect(captured.where.OR).toEqual([{ userId: 9 }, LIVE])
  const hidden = { item: { findFirst: async () => null } }
  await expect(assertCommentableParent({ models: hidden, me: null, parentId: HIDDEN })).rejects.toThrow('cannot comment on unpaid item')
  await expect(assertCommentableParent({ models: { item: { findFirst: async () => ({ id: HIDDEN }) } }, me: { id: 9 }, parentId: HIDDEN })).resolves.toBeUndefined()
})

test('Item.parentOtsHash applies the parent gate but admits deleted tombstones', async () => {
  const calls = []
  const models = {
    item: {
      findFirst: async (args) => {
        calls.push(args)
        return { otsHash: 'ots-parent' }
      }
    }
  }
  const reply = { id: 8002, parentId: HIDDEN }
  await expect(resolvers.Item.parentOtsHash(reply, null, { models, me: { id: 9 } })).resolves.toBe('ots-parent')
  expect(calls[0].where).toEqual({ id: HIDDEN, ...authorOrLiveOrDeletedWhere({ id: 9 }) })

  await resolvers.Item.parentOtsHash(reply, null, { models, me: null })
  expect(calls[1].where).toEqual({ id: HIDDEN, ...authorOrLiveOrDeletedWhere(null) })

  const hidden = { item: { findFirst: async () => null } }
  await expect(resolvers.Item.parentOtsHash(reply, null, { models: hidden, me: null })).resolves.toBeNull()
})

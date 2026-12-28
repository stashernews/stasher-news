/* eslint-env jest */
import { GqlInputError } from '@/lib/error'
import { onBegin, applyPendingItemUpdate } from '@/api/payIn/types/itemUpdate'
import { serializePayInArgs } from '@/api/payIn/lib/payInArgs'
import { logWarn } from '@/lib/logger'

// A deletion that lands while an edit waits for the Item row lock. The
// resolver checks deletedAt before its transaction and applyPendingItemUpdate
// before it takes the lock, so only the reread under the lock can see it.

// Same import seams as itemUpdate.bountyAmount.test.js next to this file.
jest.mock('../../../../components/editor', () => ({
  __esModule: true,
  SNEditor: 'textarea'
}))

jest.mock('../../../../api/payIn', () => ({
  __esModule: true,
  default: {}
}))

jest.mock('../../../../lib/lexical/server/html', () => ({
  __esModule: true,
  lexicalHTMLGenerator: async () => ''
}))

jest.mock('../../../../lib/lexical/server/mentions', () => ({
  __esModule: true,
  extractMentions: () => ({ userNames: [], itemIds: [] })
}))

jest.mock('../../../../api/payIn/lib/item', () => ({
  __esModule: true,
  getMentions: async () => [],
  getItemMentions: async () => [],
  withQuotedItemId: itemIds => itemIds,
  getSubs: async () => [],
  performBotBehavior: async () => {}
}))

jest.mock('../../../../api/payIn/lib/upload', () => ({
  __esModule: true,
  getTempImgproxyUrls: async () => ({})
}))

jest.mock('../../../../api/resolvers/item', () => {
  const actual = jest.requireActual('../../../../api/resolvers/item')
  return { ...actual, __esModule: true, getItem: jest.fn(async () => ({})) }
})

jest.mock('../../../../lib/logger', () => ({
  __esModule: true,
  logWarn: jest.fn()
}))

jest.mock('../../../../lib/alert', () => ({ __esModule: true, alert: jest.fn() }))

const DELETED_AT = new Date('2026-11-30T00:00:00Z')
const liveRow = () => ({
  id: 1,
  userId: 7,
  text: 'body',
  subNames: [],
  imgproxyUrls: null,
  mentions: [],
  itemUploads: [],
  itemReferrers: [],
  threadSubscriptions: [],
  deletedAt: null
})
const tombstone = () => ({ ...liveRow(), deletedAt: DELETED_AT })

// Unlike the other itemUpdate stubs this one exposes $queryRaw, so
// applyItemUpdate takes the row lock and the read that follows it is the one
// made under the lock. No statement may be written before that read refuses.
const editTx = (rowUnderLock) => ({
  payIn: { findUnique: async () => ({ id: 3, piconeros: 0n, moneroSubaddressMajor: null, moneroPaymentId: null }) },
  item: { findUnique: jest.fn(async () => rowUnderLock), update: jest.fn(async () => liveRow()) },
  $queryRaw: jest.fn(async () => []),
  $executeRaw: jest.fn(async () => 1)
})

const pendingModels = (rowUnderLock) => {
  const models = {
    pendingItemUpdate: {
      findUnique: async () => ({ id: 5, payInId: 1, itemId: 1, oldText: 'body', args: serializePayInArgs({ id: 1, userId: 7, text: 'deferred edit', uploadIds: [] }) })
    },
    itemPayIn: { findUnique: jest.fn(async () => ({ item: { mentions: [], itemReferrers: [] } })) },
    tx: null
  }
  models.$transaction = async fn => {
    models.tx = {
      pendingItemUpdate: { deleteMany: jest.fn(async () => ({ count: 1 })) },
      payIn: { deleteMany: jest.fn(async () => ({ count: 1 })) },
      item: {
        // the lifecycle read before the lock sees the row live; the reread
        // under the lock sees whatever the deletion left
        findUnique: jest.fn(async q => (q.select ? { deletedAt: null, text: 'body', subNames: [], userId: 7 } : rowUnderLock)),
        update: jest.fn(async () => liveRow())
      },
      $queryRaw: jest.fn(async () => []),
      $executeRaw: jest.fn(async () => 1)
    }
    return fn(models.tx)
  }
  return models
}

beforeEach(() => jest.clearAllMocks())

test('a pending link edit without a snapshot respects a later item update', async () => {
  const models = pendingModels({ ...liveRow(), updatedAt: new Date(2000), url: 'https://example.com/new' })
  models.pendingItemUpdate.findUnique = async () => ({
    id: 5,
    itemId: 1,
    oldText: 'body',
    createdAt: new Date(1000),
    args: serializePayInArgs({ id: 1, userId: 7, url: 'https://example.com/old' })
  })
  await expect(applyPendingItemUpdate(models, { id: 1, piconeros: 0n })).resolves.toBe(false)
  expect(models.tx.item.update).not.toHaveBeenCalled()
})

test('a later URL correction survives settlement of a pending edit', async () => {
  const tx = editTx({ ...liveRow(), url: 'https://example.com/original' })
  tx.payIn.findUnique = async () => ({ id: 1, moneroPaymentId: 'abc' })
  const models = pendingModels({ ...liveRow(), url: 'https://example.com/correction' })
  tx.pendingItemUpdate = { create: async ({ data }) => { models.pendingItemUpdate.findUnique = async () => ({ ...data, id: 5 }) } }
  await onBegin(tx, 1, { id: 1, userId: 7, url: 'https://example.com/deferred' })
  await expect(applyPendingItemUpdate(models, { id: 1, piconeros: 0n })).resolves.toBe(false)
  expect(models.tx.item.update).not.toHaveBeenCalled()
  expect(models.tx.payIn.deleteMany).toHaveBeenCalled()
})

describe('a deletion that lands while the edit waits for the row lock', () => {
  test('the immediate path rejects with the resolver’s error for a deleted item and writes nothing', async () => {
    const tx = editTx(tombstone())
    const err = await onBegin(tx, 3, { id: 1, userId: 7, text: 'late edit' }).catch(e => e)
    expect(err).toBeInstanceOf(GqlInputError)
    expect(err.message).toBe('item is deleted')
    expect(tx.item.update).not.toHaveBeenCalled()
    expect(tx.$executeRaw).not.toHaveBeenCalled()
  })

  test('the immediate path still applies the edit to a live row', async () => {
    const tx = editTx(liveRow())
    await expect(onBegin(tx, 3, { id: 1, userId: 7, text: 'ordinary edit' })).resolves.toEqual({})
    expect(tx.item.update).toHaveBeenCalledTimes(1)
  })

  test('the deferred path drops the edit through the drop path instead of writing onto the tombstone', async () => {
    const models = pendingModels(tombstone())
    await expect(applyPendingItemUpdate(models, { id: 1, piconeros: 0n })).resolves.toBe(false)
    expect(models.tx.item.update).not.toHaveBeenCalled()
    // the drop: the fee payIn is deleted in the same, still usable transaction
    expect(models.tx.payIn.deleteMany).toHaveBeenCalledWith({ where: { id: 1 } })
    expect(models.tx.$executeRaw).toHaveBeenCalledTimes(1)
    expect(logWarn).toHaveBeenCalledWith(expect.stringContaining('dropped deferred edit'), { payInId: 1, itemId: 1 })
    expect(models.itemPayIn.findUnique).not.toHaveBeenCalled() // no paid side effects
  })

  test('the deferred path still applies the edit to a live row', async () => {
    const models = pendingModels(liveRow())
    await expect(applyPendingItemUpdate(models, { id: 1, piconeros: 0n })).resolves.toBe(true)
    expect(models.tx.item.update).toHaveBeenCalledTimes(1)
    expect(models.tx.payIn.deleteMany).not.toHaveBeenCalled()
  })
})

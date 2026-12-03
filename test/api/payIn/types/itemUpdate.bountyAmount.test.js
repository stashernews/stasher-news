/* eslint-env jest */
import { applyItemUpdate, applyPendingItemUpdate } from '@/api/payIn/types/itemUpdate'
import { serializePayInArgs } from '@/api/payIn/lib/payInArgs'

// Same import seams as test/api/item-monero-wall.test.js: applyItemUpdate's
// graph reaches ESM-only lexical dependencies and the item resolvers.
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

const ONE_XMR = 1_000_000_000_000n
const FIVE_XMR = 5_000_000_000_000n

const bountyRow = (bountyStatus, bountyPiconeros = ONE_XMR) => ({
  id: 1,
  userId: 7,
  text: 'bounty body',
  bountyStatus,
  bountyPiconeros,
  subNames: [],
  imgproxyUrls: null,
  mentions: [],
  itemUploads: [],
  itemReferrers: [],
  threadSubscriptions: []
})

// No $queryRaw on the stub client, so the row lock and the pin cleanup are
// skipped, as in test/api/item-monero-wall.test.js.
const editTx = old => ({
  item: { findUnique: jest.fn(async () => old), update: jest.fn(async () => old) },
  $executeRaw: jest.fn(async () => 1)
})
const writtenData = tx => tx.item.update.mock.calls[0][0].data

describe('applyItemUpdate: bounty amount', () => {
  test('drops a changed amount on a funded bounty and keeps the rest of the edit', async () => {
    const tx = editTx(bountyRow('FUNDED'))
    await applyItemUpdate(tx, { piconeros: 0n }, { id: 1, userId: 7, text: 'new body', bountyPiconeros: FIVE_XMR })
    expect('bountyPiconeros' in writtenData(tx)).toBe(false)
    expect(writtenData(tx).text).toBe('new body')
  })

  test('drops a changed amount once funding is in progress', async () => {
    const tx = editTx(bountyRow('PENDING_FUNDING'))
    await applyItemUpdate(tx, { piconeros: 0n }, { id: 1, userId: 7, title: 'new title', bountyPiconeros: FIVE_XMR })
    expect('bountyPiconeros' in writtenData(tx)).toBe(false)
    expect(writtenData(tx).title).toBe('new title')
  })

  test('writes a changed amount while the bounty is still unfunded', async () => {
    const tx = editTx(bountyRow('UNFUNDED'))
    await applyItemUpdate(tx, { piconeros: 0n }, { id: 1, userId: 7, title: 'new title', bountyPiconeros: FIVE_XMR })
    expect(writtenData(tx).bountyPiconeros).toBe(FIVE_XMR)
  })

  test('writes an unchanged amount on a funded bounty', async () => {
    const tx = editTx(bountyRow('FUNDED'))
    await applyItemUpdate(tx, { piconeros: 0n }, { id: 1, userId: 7, title: 'new title', bountyPiconeros: ONE_XMR })
    expect(writtenData(tx).bountyPiconeros).toBe(ONE_XMR)
  })

  test('leaves an ordinary post edit untouched', async () => {
    const tx = editTx(bountyRow('UNFUNDED', 0n))
    await applyItemUpdate(tx, { piconeros: 0n }, { id: 1, userId: 7, title: 'new title' })
    expect('bountyPiconeros' in writtenData(tx)).toBe(false)
  })
})

describe('applyPendingItemUpdate: bounty amount', () => {
  // A deferred edit travels through stored arguments. The lifecycle read
  // selects three columns; applyItemUpdate then reads the whole row.
  const pendingModels = (item, args) => {
    const models = {
      pendingItemUpdate: {
        findUnique: async () => ({ id: 5, payInId: 1, itemId: item.id, oldText: item.text, args: serializePayInArgs(args) })
      },
      itemPayIn: { findUnique: async () => ({ item: { mentions: [], itemReferrers: [] } }) },
      tx: null
    }
    models.$transaction = async fn => {
      models.tx = {
        pendingItemUpdate: { deleteMany: async () => ({ count: 1 }) },
        item: {
          findUnique: async q => (q.select ? { deletedAt: null, text: item.text, subNames: [] } : item),
          update: jest.fn(async () => item)
        },
        $executeRaw: async () => 1
      }
      return fn(models.tx)
    }
    return models
  }

  test('applies a deferred edit without the amount when funding began after it was staged', async () => {
    const item = bountyRow('FUNDED')
    const models = pendingModels(item, { id: 1, userId: 7, text: 'new body', bountyPiconeros: FIVE_XMR, uploadIds: [] })
    await expect(applyPendingItemUpdate(models, { id: 1, piconeros: 0n })).resolves.toBe(true)
    const data = writtenData(models.tx)
    expect('bountyPiconeros' in data).toBe(false)
    expect(data.text).toBe('new body')
  })

  test('applies a deferred edit with its amount while the bounty is still unfunded', async () => {
    const item = bountyRow('UNFUNDED')
    const models = pendingModels(item, { id: 1, userId: 7, text: 'new body', bountyPiconeros: FIVE_XMR, uploadIds: [] })
    await expect(applyPendingItemUpdate(models, { id: 1, piconeros: 0n })).resolves.toBe(true)
    expect(writtenData(models.tx).bountyPiconeros).toBe(FIVE_XMR)
  })
})

/* eslint-env jest */
import { onPaidSideEffects } from '@/api/payIn/types/itemUpdate'
import { notifyItemMentions, notifyMentions } from '@/lib/webPush'
import { MAX_ITEM_MENTIONS_PER_ITEM, MAX_MENTIONS_PER_ITEM } from '@/lib/constants'

// Same import seams as test/api/payIn/types/itemUpdate.bountyAmount.test.js:
// onPaidSideEffects' module reaches ESM-only lexical dependencies and the item
// resolvers.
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

jest.mock('../../../../lib/webPush', () => ({
  __esModule: true,
  notifyMentions: jest.fn(() => Promise.resolve()),
  notifyItemMentions: jest.fn(() => Promise.resolve())
}))

const now = new Date()
const modelsFor = (feeStatus, over = {}) => ({
  itemPayIn: {
    findUnique: async () => ({
      item: {
        id: 5,
        userId: 7,
        feeStatus,
        updatedAt: now,
        mentions: [{ userId: 8, createdAt: now }],
        itemReferrers: [{ createdAt: now, refereeItem: { id: 6 } }],
        user: { id: 7 },
        ...over
      }
    })
  }
})

beforeEach(() => jest.clearAllMocks())

test('an edit to an unpaid item pushes nothing', async () => {
  await onPaidSideEffects(modelsFor('PENDING_FEE'), 1)
  expect(notifyMentions).not.toHaveBeenCalled()
  expect(notifyItemMentions).not.toHaveBeenCalled()
})

test('an edit to a bio pushes nothing', async () => {
  await onPaidSideEffects(modelsFor('FEE_PAID', { bio: true }), 1)
  expect(notifyMentions).not.toHaveBeenCalled()
  expect(notifyItemMentions).not.toHaveBeenCalled()
})

test('an edit to a live item still notifies fresh mentions', async () => {
  await onPaidSideEffects(modelsFor('FEE_PAID'), 1)
  expect(notifyMentions).toHaveBeenCalledTimes(1)
  expect(notifyMentions).toHaveBeenCalledWith(expect.objectContaining({ userIds: [8] }))
  expect(notifyItemMentions).toHaveBeenCalledTimes(1)
  expect(notifyItemMentions).toHaveBeenCalledWith(expect.objectContaining({ refereeItems: [{ id: 6 }] }))
})

test('fresh mentions and item mentions are capped at the per-item limit', async () => {
  const mentions = Array.from({ length: MAX_MENTIONS_PER_ITEM + 10 }, (_, i) => ({ userId: 100 + i, createdAt: now }))
  const itemReferrers = Array.from({ length: MAX_ITEM_MENTIONS_PER_ITEM + 10 }, (_, i) => ({
    createdAt: now,
    refereeItem: { id: 200 + i, userId: 300 + i }
  }))
  await onPaidSideEffects(modelsFor('FEE_PAID', { mentions, itemReferrers }), 1)
  expect(notifyMentions).toHaveBeenCalledTimes(1)
  expect(notifyMentions.mock.calls[0][0].userIds).toHaveLength(MAX_MENTIONS_PER_ITEM)
  expect(notifyItemMentions).toHaveBeenCalledTimes(1)
  expect(notifyItemMentions.mock.calls[0][0].refereeItems).toHaveLength(MAX_ITEM_MENTIONS_PER_ITEM)
})

test('only newly created or refreshed non-quoted mentions trigger notifications', async () => {
  process.env.NEXT_PUBLIC_URL = 'https://stasher.news'
  const older = new Date(now.getTime() - 60_000)
  await onPaidSideEffects(modelsFor('FEE_PAID', {
    url: 'https://stasher.news/items/6',
    parentId: null,
    subNames: ['tech'],
    mentions: [
      { userId: 8, createdAt: older },
      { userId: 9, createdAt: now }
    ],
    itemReferrers: [
      { createdAt: now, refereeItem: { id: 6, userId: 10 } },
      { createdAt: older, refereeItem: { id: 7, userId: 11 } },
      { createdAt: now, refereeItem: { id: 8, userId: 12 } }
    ]
  }), 1)
  expect(notifyMentions).toHaveBeenCalledWith(expect.objectContaining({ userIds: [9] }))
  expect(notifyItemMentions).toHaveBeenCalledWith(expect.objectContaining({ refereeItems: [{ id: 8, userId: 12 }] }))
})

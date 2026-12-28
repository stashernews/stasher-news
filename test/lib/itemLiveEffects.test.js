/* eslint-env jest */
import { runItemLiveSideEffects } from '@/lib/itemLiveEffects'
import {
  notifyItemMentions,
  notifyItemParents,
  notifyMentions,
  notifyTerritorySubscribers,
  notifyThreadSubscribers,
  notifyUserSubscribers
} from '@/lib/webPush'
import { MAX_ITEM_MENTIONS_PER_ITEM, MAX_MENTIONS_PER_ITEM } from '@/lib/constants'

jest.mock('../../lib/webPush', () => ({
  __esModule: true,
  notifyMentions: jest.fn(() => Promise.resolve()),
  notifyItemMentions: jest.fn(() => Promise.resolve()),
  notifyItemParents: jest.fn(() => Promise.resolve()),
  notifyThreadSubscribers: jest.fn(() => Promise.resolve()),
  notifyUserSubscribers: jest.fn(() => Promise.resolve()),
  notifyTerritorySubscribers: jest.fn(() => Promise.resolve())
}))

jest.mock('../../api/verifiedBadge', () => ({
  __esModule: true,
  maybeGrantVerifiedBadge: jest.fn(() => Promise.resolve())
}))

beforeAll(() => {
  process.env.NEXT_PUBLIC_URL = 'https://stasher.news'
})

beforeEach(() => {
  jest.clearAllMocks()
})

test('runItemLiveSideEffects skips all notifications for bios', async () => {
  await runItemLiveSideEffects({}, {
    id: 10,
    userId: 7,
    bio: true,
    parentId: null,
    mentions: [{ userId: 8 }],
    itemReferrers: [{ refereeItem: { id: 9, userId: 8 } }]
  })
  expect(notifyMentions).not.toHaveBeenCalled()
  expect(notifyItemMentions).not.toHaveBeenCalled()
  expect(notifyUserSubscribers).not.toHaveBeenCalled()
  expect(notifyTerritorySubscribers).not.toHaveBeenCalled()
  expect(notifyItemParents).not.toHaveBeenCalled()
  expect(notifyThreadSubscribers).not.toHaveBeenCalled()
})

test('runItemLiveSideEffects batches mentions, caps counts, and puts quoted item first', async () => {
  const mentions = Array.from({ length: MAX_MENTIONS_PER_ITEM + 5 }, (_, i) => ({ userId: 100 + i }))
  const itemReferrers = Array.from({ length: MAX_ITEM_MENTIONS_PER_ITEM + 5 }, (_, i) => ({
    refereeItem: { id: 200 + i, userId: 300 + i }
  }))
  const quotedId = 200 + MAX_ITEM_MENTIONS_PER_ITEM + 4

  await runItemLiveSideEffects({}, {
    id: 10,
    userId: 7,
    bio: false,
    parentId: null,
    url: `https://stasher.news/items/${quotedId}`,
    subNames: ['tech'],
    mentions,
    itemReferrers
  })

  expect(notifyMentions).toHaveBeenCalledTimes(1)
  expect(notifyMentions.mock.calls[0][0].userIds).toHaveLength(MAX_MENTIONS_PER_ITEM)
  expect(notifyItemMentions).toHaveBeenCalledTimes(1)
  const refs = notifyItemMentions.mock.calls[0][0].refereeItems
  expect(refs).toHaveLength(MAX_ITEM_MENTIONS_PER_ITEM)
  expect(refs[0].id).toBe(quotedId)
})

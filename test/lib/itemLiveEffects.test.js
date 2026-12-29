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

/* eslint-env jest */
import { applyItemUpdate } from '@/api/payIn/types/itemUpdate'
import { extractMentions } from '@/lib/lexical/server/mentions'
import { getMentions, getItemMentions } from '@/api/payIn/lib/item'

jest.mock('../../../../components/editor', () => ({ __esModule: true, SNEditor: 'textarea' }))
jest.mock('../../../../api/payIn', () => ({ __esModule: true, default: {} }))
jest.mock('../../../../lib/lexical/server/html', () => ({ __esModule: true, lexicalHTMLGenerator: async () => '' }))
jest.mock('../../../../lib/lexical/server/mentions', () => ({
  __esModule: true,
  extractMentions: jest.fn(() => ({ userNames: [], itemIds: [] }))
}))
jest.mock('../../../../api/payIn/lib/item', () => ({
  __esModule: true,
  getMentions: jest.fn(async () => []),
  getItemMentions: jest.fn(async () => []),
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

beforeEach(() => {
  jest.clearAllMocks()
})

const legacyBio = () => ({
  id: 5,
  userId: 7,
  bio: true,
  text: 'old @alice https://stasher.news/items/9',
  url: null,
  subNames: [],
  imgproxyUrls: null,
  deletedAt: null,
  mentions: [{ userId: 8 }],
  itemReferrers: [{ refereeId: 9 }],
  itemUploads: [],
  threadSubscriptions: []
})

test('applyItemUpdate skips mention extraction and clears legacy rows on bio text edits', async () => {
  const update = jest.fn(async ({ data }) => ({ ...legacyBio(), ...data, updatedAt: new Date() }))
  const tx = {
    item: { findUnique: async () => legacyBio(), update },
    itemMention: { updateMany: jest.fn() },
    $executeRaw: jest.fn(async () => 1)
  }

  await applyItemUpdate(tx, { piconeros: 0n }, { id: 5, userId: 7, text: 'new @bob https://stasher.news/items/10' })

  expect(extractMentions).not.toHaveBeenCalled()
  expect(getMentions).not.toHaveBeenCalled()
  expect(getItemMentions).not.toHaveBeenCalled()
  expect(tx.itemMention.updateMany).not.toHaveBeenCalled()
  const writeData = update.mock.calls[0][0].data
  expect(writeData.mentions).toEqual({ deleteMany: { userId: { in: [8] } }, createMany: { data: [] } })
  expect(writeData.itemReferrers).toEqual({ deleteMany: { refereeId: { in: [9] } }, create: [] })
})

test('applyItemUpdate clears legacy bio mentions and item references on text-less bio edits', async () => {
  const update = jest.fn(async ({ data }) => ({ ...legacyBio(), ...data, updatedAt: new Date() }))
  const tx = {
    item: { findUnique: async () => legacyBio(), update },
    itemMention: { updateMany: jest.fn() },
    $executeRaw: jest.fn(async () => 1)
  }

  await applyItemUpdate(tx, { piconeros: 0n }, { id: 5, userId: 7, title: "@alice's bio" })

  expect(extractMentions).not.toHaveBeenCalled()
  expect(getMentions).not.toHaveBeenCalled()
  expect(getItemMentions).not.toHaveBeenCalled()
  const writeData = update.mock.calls[0][0].data
  expect(writeData.mentions).toEqual({ deleteMany: { userId: { in: [8] } }, createMany: { data: [] } })
  expect(writeData.itemReferrers).toEqual({ deleteMany: { refereeId: { in: [9] } }, create: [] })
})

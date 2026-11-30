/* eslint-env jest */
import { onPaidSideEffects } from '@/api/payIn/types/itemUpdate'
import { notifyItemMention, notifyMention } from '@/lib/webPush'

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
  notifyMention: jest.fn(() => Promise.resolve()),
  notifyItemMention: jest.fn(() => Promise.resolve())
}))

const now = new Date()
const modelsFor = (feeStatus) => ({
  itemPayIn: {
    findUnique: async () => ({
      item: {
        id: 5,
        userId: 7,
        feeStatus,
        updatedAt: now,
        mentions: [{ userId: 8, createdAt: now }],
        itemReferrers: [{ createdAt: now, refereeItem: { id: 6 } }],
        user: { id: 7 }
      }
    })
  }
})

beforeEach(() => jest.clearAllMocks())

test('an edit to an unpaid item pushes nothing', async () => {
  await onPaidSideEffects(modelsFor('PENDING_FEE'), 1)
  expect(notifyMention).not.toHaveBeenCalled()
  expect(notifyItemMention).not.toHaveBeenCalled()
})

test('an edit to a live item still notifies fresh mentions', async () => {
  await onPaidSideEffects(modelsFor('FEE_PAID'), 1)
  expect(notifyMention).toHaveBeenCalledTimes(1)
  expect(notifyItemMention).toHaveBeenCalledTimes(1)
})

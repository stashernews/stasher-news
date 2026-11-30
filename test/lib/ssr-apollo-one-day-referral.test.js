/* eslint-env jest */
import { oneDayReferral } from '@/api/ssrApollo'

jest.mock('../../api/models', () => ({
  __esModule: true,
  default: {
    item: { findUnique: async () => ({ id: 5, userId: 2, parentId: null }) },
    user: { findUnique: async () => ({ id: 3 }) },
    sub: { findUnique: async () => ({ name: 'bitcoin', userId: 4 }) },
    oneDayReferral: { create: jest.fn(() => Promise.resolve()) }
  }
}))
jest.mock('../../pages/api/auth/[...nextauth]', () => ({ getAuthOptions: () => ({}) }))
jest.mock('../../lib/auth', () => ({ multiAuthMiddleware: async req => req }))
jest.mock('../../lib/domains', () => ({
  __esModule: true,
  getDomainBranding: async () => null,
  SN_MAIN_DOMAIN: { protocol: 'https:' }
}))

// keep the heavy resolvers/payIn/lexical chain and other ESM-only modules out
// of the import graph; the same set test/api/graphql-selection-budget.test.js
// stubs to load the Apollo schema. The cap under test lives in oneDayReferral,
// which only touches api/models.
jest.mock('../../api/resolvers', () => ({ __esModule: true, default: [] }))
jest.mock('../../api/search', () => ({ __esModule: true, default: {} }))
jest.mock('../../lib/lexical/server/loader', () => ({ lexicalStateLoader: () => ({}) }))
jest.mock('../../lib/monero-wall/loader', () => ({ createMoneroWallLoader: () => ({}), createRootItemLoader: () => ({}) }))
jest.mock('../../lib/monero-wall/rating-loader', () => ({ createMoneroWallRatingLoader: () => ({}) }))
jest.mock('../../api/loaders', () => ({ createUserLoader: () => ({}), createSubLoader: () => ({}) }))
jest.mock('../../lib/creatorRewards', () => ({ createCreatorRewardLoader: () => ({}) }))
jest.mock('../../api/monero/lwsClient', () => ({ lwsClient: {} }))

const models = require('../../api/models').default

test('oneDayReferral writes at most two rows per request, however many entries the header carries', async () => {
  const header = Array.from({ length: 50 }, (_, i) => `item-${i + 1}`).join('; ')
  oneDayReferral({ headers: { 'x-stacker-news-referrer': header } }, { me: { id: 11 } })
  await new Promise(resolve => setImmediate(resolve))
  expect(models.oneDayReferral.create).toHaveBeenCalledTimes(2)
})

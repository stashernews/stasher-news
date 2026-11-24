/* eslint-env jest */
import { adminServer } from '@/pages/api/admin/graphql'
import { CONTRIBUTOR_NEXT_RUN } from '@/components/admin/contributor-client'
afterAll(() => adminServer.stop())

test('private API serializes snapshot money exactly and hides raw candidate secrets', async () => {
  const models = {
    rewardDistribution: { findUnique: async () => ({ id: 7, periodEnd: new Date(), status: 'COMPLETE', contributorPoolMode: 'SHADOW', contributorBudgetPiconeros: 0n, contributorParams: { scored: [{ itemId: 9, authorId: 2, share: '9007199254740993', recipientAddress: 'secret' }] } }) },
    item: { findMany: async () => [] }
  }
  const result = await adminServer.executeOperation({ query: '{ adminContributorSnapshot(id: 7) { id mode appliedBudget posts { itemId available share score } } }' }, { contextValue: { models } })
  expect(result.body.singleResult.errors).toBeUndefined()
  expect(result.body.singleResult.data.adminContributorSnapshot).toMatchObject({ mode: 'SHADOW', appliedBudget: '0', posts: [{ itemId: 9, available: false, share: '9007199254740993', score: null }] })
})

test('eligibility mutation requires the private client marker', async () => {
  const result = await adminServer.executeOperation({ query: 'mutation { adminSetContributorEligibility(id: 7, expectedVersion: "x", disqualified: false, reason: "reviewed") { applied } }' })
  expect(result.http.status).toBe(403)
})

test('private schema returns recorded tipper accounts without exposing extra user fields', async () => {
  const models = {
    rewardDistribution: { findUnique: async () => ({ id: 7, periodEnd: new Date(), status: 'COMPLETE', contributorPoolMode: 'SHADOW', contributorParams: { scored: [{ itemId: 9, authorId: 2, n: 1, trustedTipperIds: [10] }] } }) },
    item: { findMany: async () => [] },
    user: { findMany: async () => [{ id: 10, name: 'alice', privateKey: 'canary' }] }
  }
  const result = await adminServer.executeOperation({ query: '{ adminContributorSnapshot(id: 7) { posts { trustedTipperAccounts { id name } } } }' }, { contextValue: { models } })
  expect(result.body.singleResult.errors).toBeUndefined()
  expect(result.body.singleResult.data.adminContributorSnapshot.posts[0].trustedTipperAccounts).toEqual([{ id: 10, name: 'alice' }])
})

test('next-run query reports an off pool with no scoring', async () => {
  const models = { platformFeeConfig: { findUnique: async () => ({ contributorPoolMode: 'OFF' }) } }
  const result = await adminServer.executeOperation({ query: '{ adminContributorNextRun { mode configuredMode candidates posts { itemId } } }' }, { contextValue: { models } })
  expect(result.body.singleResult.errors).toBeUndefined()
  expect(result.body.singleResult.data.adminContributorNextRun).toMatchObject({ mode: 'OFF', configuredMode: 'OFF', candidates: null, posts: [] })
})

// The card's real client document through the real schema: catches nullable
// field and winner-shape mismatches that shorter queries skip. The canned
// $queryRaw row order matches the selection's query sequence (counts, weeks,
// posts, tips, comments).
const SHADOW_CONFIG = {
  contributorPoolMode: 'SHADOW',
  contributorShareBps: 1500,
  contributorTopN: 5,
  contributorWinnerCapBps: 4000,
  contributorCombinedCapBps: 0,
  contributorMinTipPiconeros: 500000000n,
  contributorTrustThreshold: 0.1,
  contributorMinTrustedTippers: 3,
  contributorTipperCapBps: 3334,
  contributorBreadthTarget: 5,
  contributorReciprocityMult: 0.5,
  contributorReciprocityDays: 30,
  contributorCommentBonusBps: 500,
  contributorCommentBonusMax: 8,
  contributorMinAccountAgeDays: 14,
  contributorLengthFloor: 0.6,
  contributorLengthScaleWords: 100,
  contributorLengthCapWords: 1500,
  distributionExcludedCuratorIds: []
}
const POST = { id: 9, authorId: 2, createdAt: new Date('2026-11-20T10:00:00Z'), title: 'A post', text: 'word '.repeat(400), url: null, pollCost: null, bountyPiconeros: '0', weightedDownVotes: 0, disqualified: false, turf: 'news', authorCreatedAt: new Date('2026-01-01T00:00:00Z'), recipientAddress: 'addr', ownUploads: 0 }
const TIPS = [10, 11, 12, 13].map(tipperId => ({ postId: 9, tipperId, piconeros: '1000000000', trust: 0.5, reciprocal: false }))

test('next-run query serves the card document for an off pool', async () => {
  const models = { platformFeeConfig: { findUnique: async () => ({ contributorPoolMode: 'OFF' }) } }
  const result = await adminServer.executeOperation({ query: CONTRIBUTOR_NEXT_RUN }, { contextValue: { models } })
  expect(result.body.singleResult.errors).toBeUndefined()
  expect(result.body.singleResult.data.adminContributorNextRun).toMatchObject({ mode: 'OFF', configuredMode: 'OFF', posts: [] })
})

test('next-run query survives a selection failure with a warning', async () => {
  const models = { platformFeeConfig: { findUnique: async () => ({ ...SHADOW_CONFIG }) }, $queryRaw: async () => { throw new Error('selection db down') } }
  const result = await adminServer.executeOperation({ query: CONTRIBUTOR_NEXT_RUN }, { contextValue: { models } })
  expect(result.body.singleResult.errors).toBeUndefined()
  const view = result.body.singleResult.data.adminContributorNextRun
  expect(view).toMatchObject({ mode: 'SHADOW', posts: [] })
  expect(view.warnings).toContainEqual(expect.stringMatching(/could not be computed/i))
})

test('next-run query maps a real selection to the card', async () => {
  const raw = [[], [], [POST], TIPS, []]
  const models = {
    platformFeeConfig: { findUnique: async () => ({ ...SHADOW_CONFIG }) },
    $queryRaw: async () => raw.shift() ?? [],
    item: { findMany: async () => [{ id: 9, title: 'A post', deletedAt: null, user: { name: 'alice' } }] },
    user: { findMany: async ({ where }) => (where?.name ? [] : TIPS.map(t => ({ id: t.tipperId, name: `tipper${t.tipperId}` }))) }
  }
  const result = await adminServer.executeOperation({ query: CONTRIBUTOR_NEXT_RUN }, { contextValue: { models } })
  expect(result.body.singleResult.errors).toBeUndefined()
  const view = result.body.singleResult.data.adminContributorNextRun
  expect(view).toMatchObject({ mode: 'SHADOW', configuredMode: 'SHADOW' })
  expect(view.posts[0]).toMatchObject({ itemId: 9, title: 'A post', authorName: 'alice', available: true, trustedTippers: 4 })
  expect(view.posts[0].weight).toBeGreaterThan(0)
})

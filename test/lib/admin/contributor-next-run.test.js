/* eslint-env jest */
import { contributorNextRunView, readContributorNextRun } from '@/lib/admin/contributor-next-run'

const CONFIG = {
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
  contributorLengthCapWords: 1500
}

const decision = { effectiveMode: 'SHADOW', configuredMode: 'SHADOW', resolved: { ok: true, errors: [] }, excludedCuratorIds: [], weekStart: new Date('2026-11-30T00:00:00Z') }
const selection = {
  window: [new Date('2026-11-16T00:00:00Z'), new Date('2026-11-23T00:00:00Z')],
  catchUpWeeks: 1,
  candidates: 12,
  ineligible: { too_new: 3, self_tip: 1 },
  eligible: 9,
  qualifying: 4,
  nearMisses: 2,
  winners: [{
    itemId: 9, authorId: 2, turf: 'news', tipperCount: 5, trustedTippers: 4, trustedTipperIds: [10], base: 1.5, B: 1.2, E: 2, G: 1.1, S: 27.6, words: 812.4, L: 1.3, weight: 8.1
  }]
}
const labels = new Map([[9, { id: 9, title: 'A post', deletedAt: null, user: { name: 'alice' } }]])
const tipperNames = new Map([[10, 'bob']])

test('maps a live shadow selection to the admin view', () => {
  const view = contributorNextRunView({ decision, selection, labels, tipperNames })
  expect(view).toMatchObject({
    mode: 'SHADOW',
    configuredMode: 'SHADOW',
    windowStart: '2026-11-16T00:00:00.000Z',
    windowEnd: '2026-11-23T00:00:00.000Z',
    catchUpWeeks: 1,
    candidates: 12,
    eligible: 9,
    qualifying: 4,
    nearMisses: 2
  })
  expect(view.exclusions).toEqual([{ reason: 'too_new', count: 3 }, { reason: 'self_tip', count: 1 }])
  expect(view.warnings).toEqual([])
  expect(view.posts[0]).toMatchObject({ rank: 1, itemId: 9, title: 'A post', authorName: 'alice', available: true, tippers: 5, trustedTippers: 4, score: 27.6, words: 812, weight: 8.1, trustedTipperAccounts: [{ id: 10, name: 'bob' }], share: null, rawShare: null, trims: [] })
})

test('an OFF decision renders an empty view', () => {
  const view = contributorNextRunView({ decision: { ...decision, effectiveMode: 'OFF', configuredMode: 'OFF' } })
  expect(view).toMatchObject({ mode: 'OFF', configuredMode: 'OFF', candidates: null, posts: [] })
})

test('a missing item is unavailable and keeps a stable label', () => {
  const view = contributorNextRunView({ decision, selection, labels: new Map() })
  expect(view.posts[0]).toMatchObject({ itemId: 9, title: null, authorName: null, available: false })
})

test('a selection failure becomes a warning, not a throw', async () => {
  const models = {
    platformFeeConfig: { findUnique: async () => ({ ...CONFIG }) }
  }
  const view = await readContributorNextRun(models, { select: async () => { throw new Error('selection down') } })
  expect(view.mode).toBe('SHADOW')
  expect(view.posts).toEqual([])
  expect(view.warnings).toContainEqual(expect.stringMatching(/could not be computed/i))
})

test('a missing configured mode renders as unknown, not null', () => {
  const view = contributorNextRunView({ decision: { ...decision, configuredMode: null } })
  expect(view.configuredMode).toBe('UNKNOWN')
})

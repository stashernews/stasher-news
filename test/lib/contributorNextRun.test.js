/* eslint-env jest */
import { readContributorDecision } from '@/lib/contributorNextRun'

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

const modelsFor = config => ({ platformFeeConfig: { findUnique: async () => config } })

test('a shadow pool keeps its configured and effective mode', async () => {
  const decision = await readContributorDecision(modelsFor({ ...CONFIG }))
  expect(decision.effectiveMode).toBe('SHADOW')
  expect(decision.configuredMode).toBe('SHADOW')
  expect(decision.weekStart).toBeInstanceOf(Date)
  expect(Array.isArray(decision.excludedCuratorIds)).toBe(true)
})

test('ACTIVE degrades to SHADOW without a valid ACTIVE curator budget', async () => {
  const decision = await readContributorDecision(modelsFor({ ...CONFIG, contributorPoolMode: 'ACTIVE' }))
  expect(decision.effectiveMode).toBe('SHADOW')
  expect(decision.configuredMode).toBe('ACTIVE')
})

test('invalid contributor config is OFF and reports the raw configured mode', async () => {
  const decision = await readContributorDecision(modelsFor({ ...CONFIG, contributorPoolMode: 'BOGUS' }))
  expect(decision.effectiveMode).toBe('OFF')
  expect(decision.resolved.ok).toBe(false)
  expect(decision.configuredMode).toBe('BOGUS')
})

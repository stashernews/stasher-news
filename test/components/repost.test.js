/* eslint-env jest */
import { quoteTurfAddition } from '@/components/repost'

jest.mock('../../components/editor', () => ({ __esModule: true, SNEditor: 'textarea' }))
jest.mock('next/router', () => ({ useRouter: () => ({ push: jest.fn() }) }))

describe('quoteTurfAddition', () => {
  const me = { id: 7, privates: { postingFeeFloorPiconeros: 1_000_000_000n } }
  const turf = (post, feesToOwner = true, userId = 42) => ({ name: 't', userId, postPremiumPiconeros: post, feesToOwner })

  test('floor minus the turf discount', () => {
    expect(quoteTurfAddition(turf(-300000000), me)).toEqual({ owned: false, amount: 700_000_000n })
  })
  test('floor plus the turf premium', () => {
    expect(quoteTurfAddition(turf(500000000), me).amount).toBe(1_500_000_000n)
  })
  test('a discount the site fee no longer covers quotes the site-wide fee', () => {
    const lowered = { id: 7, privates: { postingFeeFloorPiconeros: 200_000_000n } }
    expect(quoteTurfAddition(turf(-300000000), lowered).amount).toBe(200_000_000n)
  })
  test('a turf whose fees go to the rewards pool quotes the floor', () => {
    expect(quoteTurfAddition(turf(-300000000, false), me).amount).toBe(1_000_000_000n)
    expect(quoteTurfAddition(turf(500000000, false), me).amount).toBe(1_000_000_000n)
  })
  test('owned turfs are free', () => {
    expect(quoteTurfAddition(turf(-300000000, true, 7), me)).toEqual({ owned: true, amount: 0n })
  })
  test('caps quoted turf premiums at siteSettings.maxTurfPremiumPiconeros', () => {
    expect(quoteTurfAddition(turf(5_000_000_000), me, { maxTurfPremiumPiconeros: '1500000000' }).amount).toBe(2_500_000_000n)
  })
})

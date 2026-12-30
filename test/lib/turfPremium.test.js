/* eslint-env jest */
import {
  lowestPremiumPiconeros,
  discountTakesFeeToZero, effectivePremiumPiconeros, clampPremiumPiconeros
} from '@/lib/turfPremium'

describe('turf premium and discount grid', () => {
  test('lowest position: the static limit binds at the default site fees', () => {
    expect(lowestPremiumPiconeros(1_000_000_000n, 'post')).toBe(-300_000_000n)
    expect(lowestPremiumPiconeros(600_000_000n, 'comment')).toBe(-200_000_000n)
  })

  test('lowest position: the site fee binds once it is within one limit of zero', () => {
    expect(lowestPremiumPiconeros(300_000_000n, 'post')).toBe(-200_000_000n)
    expect(lowestPremiumPiconeros(200_000_000n, 'post')).toBe(-100_000_000n)
    expect(lowestPremiumPiconeros(100_000_000n, 'post')).toBe(0n)
    expect(lowestPremiumPiconeros(0n, 'post')).toBe(0n)
    expect(lowestPremiumPiconeros(200_000_000n, 'comment')).toBe(-100_000_000n)
    expect(lowestPremiumPiconeros(100_000_000n, 'comment')).toBe(0n)
  })

  test('lowest position stays on the grid for an off-grid site fee', () => {
    // 0.25 mXMR: the deepest step strictly below it is 0.2
    expect(lowestPremiumPiconeros(250_000_000n, 'post')).toBe(-200_000_000n)
  })

  test('never-free mirror', () => {
    expect(discountTakesFeeToZero(-300_000_000n, 1_000_000_000n)).toBe(false)
    expect(discountTakesFeeToZero(-200_000_000n, 200_000_000n)).toBe(true)
    expect(effectivePremiumPiconeros(-300_000_000n, 1_000_000_000n)).toBe(-300_000_000n)
    expect(effectivePremiumPiconeros(-300_000_000n, 200_000_000n)).toBe(0n)
    expect(effectivePremiumPiconeros(500_000_000n, 0n)).toBe(500_000_000n)
    expect(effectivePremiumPiconeros(undefined, 1_000_000_000n)).toBe(0n)
    expect(effectivePremiumPiconeros(-200000000, 600000000n)).toBe(-200_000_000n)
  })

  test('effective adjustment honors operator premium cap and kind discount limit', () => {
    expect(effectivePremiumPiconeros(5_000_000_000n, 1_000_000_000n, 1_500_000_000n, 'post')).toBe(1_500_000_000n)
    expect(effectivePremiumPiconeros(-400_000_000n, 1_000_000_000n, 1_500_000_000n, 'post')).toBe(-300_000_000n)
    expect(effectivePremiumPiconeros(-300_000_000n, 600_000_000n, 1_500_000_000n, 'comment')).toBe(-200_000_000n)
    expect(effectivePremiumPiconeros(-300_000_000n, 200_000_000n, 1_500_000_000n, 'post')).toBe(0n)
  })

  test('runtime clamp to the static bounds', () => {
    expect(clampPremiumPiconeros(-400_000_000n, 10_000_000_000n, 'post')).toBe(-300_000_000n)
    expect(clampPremiumPiconeros(-200_000_001n, 10_000_000_000n, 'comment')).toBe(-200_000_000n)
    expect(clampPremiumPiconeros(5_000_000_000n, 1_000_000_000n, 'post')).toBe(1_000_000_000n)
    expect(clampPremiumPiconeros(-100_000_000n, 10_000_000_000n, 'comment')).toBe(-100_000_000n)
  })
})

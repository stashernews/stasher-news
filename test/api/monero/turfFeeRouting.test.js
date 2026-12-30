/* eslint-env jest */
import {
  turfOwnerFeesEnabled, premiumPiconeros, postFeePiconerosForSubs,
  commentFeePiconerosForSubs, postFloorPiconerosForSubs, commentFloorPiconerosForSubs,
  resolveOwnerFeeRoute, resolveOwnerFeeRouteForSub, ownerFeeAccount,
  MAX_TURF_PREMIUM_PICONEROS
} from '@/api/monero/turfFeeRouting'
import { territorySchema } from '@/lib/validate'
import { USER_ID } from '@/lib/constants'

const config = { postingFeeFloorPiconeros: 1_000_000_000n, commentFeePiconeros: 600_000_000n, maxTurfPremiumPiconeros: 10_000_000_000n }
const sub = (name, userId, post = 0n, comment = 0n) => ({
  name, userId, postPremiumPiconeros: post, commentPremiumPiconeros: comment
})

describe('turfOwnerFeesEnabled', () => {
  afterEach(() => { delete process.env.TURF_OWNER_FEES })
  it('is off by default', () => {
    delete process.env.TURF_OWNER_FEES
    expect(turfOwnerFeesEnabled()).toBe(false)
  })
  it('is on only for exactly "1"', () => {
    process.env.TURF_OWNER_FEES = '1'
    expect(turfOwnerFeesEnabled()).toBe(true)
    process.env.TURF_OWNER_FEES = 'true'
    expect(turfOwnerFeesEnabled()).toBe(false)
  })
})

describe('premium math', () => {
  beforeEach(() => { process.env.TURF_OWNER_FEES = '1' })
  afterEach(() => { delete process.env.TURF_OWNER_FEES })

  it('sums floor + premium per non-owned sub for posts', () => {
    expect(postFeePiconerosForSubs(config, [sub('a', 1, 500_000_000n)])).toBe(1_500_000_000n)
    expect(postFeePiconerosForSubs(config, [sub('a', 1, 100n), sub('b', 2, 200n)])).toBe(2_000_000_300n)
  })
  it('adds single-sub comment premium only (multi-turf roots collect none)', () => {
    expect(commentFeePiconerosForSubs(config, [sub('a', 1, 0n, 700_000_000n)])).toBe(1_300_000_000n)
    expect(commentFeePiconerosForSubs(config, [sub('a', 1, 0n, 700_000_000n), sub('b', 2)])).toBe(600_000_000n)
  })
  it('floor-only helpers quote the platform FALLBACK charge even with stored premiums', () => {
    expect(postFloorPiconerosForSubs(config, [sub('a', 1, 500_000_000n), sub('b', 2, 200n)])).toBe(2_000_000_000n)
    expect(commentFloorPiconerosForSubs(config, [sub('a', 1, 0n, 700_000_000n)])).toBe(600_000_000n)
  })
  it('tolerates missing premium fields (legacy rows)', () => {
    expect(premiumPiconeros(config, {}, 'post')).toBe(0n)
    expect(commentFeePiconerosForSubs(config, [{}])).toBe(600_000_000n)
  })
  it('prices comments from commentFeePiconeros, decoupled from the post floor', () => {
    expect(postFloorPiconerosForSubs(config, [sub('a', 1)])).toBe(1_000_000_000n)
    expect(commentFloorPiconerosForSubs(config, [sub('a', 1)])).toBe(600_000_000n)
    expect(commentFeePiconerosForSubs(config, [sub('a', 1, 0n, 700_000_000n)])).toBe(1_300_000_000n)
  })
})

describe('premiumPiconeros flag gate + config clamp', () => {
  afterEach(() => { delete process.env.TURF_OWNER_FEES })

  test('TURF_OWNER_FEES off: stored premiums are zeroed on read (kill-switch)', () => {
    delete process.env.TURF_OWNER_FEES
    const s = sub('turf', 2, 5_000_000_000n, 3_000_000_000n)
    expect(premiumPiconeros(config, s, 'post')).toBe(0n)
    expect(premiumPiconeros(config, s, 'comment')).toBe(0n)
  })

  test('flag on: stored premium above maxTurfPremiumPiconeros is clamped', () => {
    process.env.TURF_OWNER_FEES = '1'
    const tightConfig = { postingFeeFloorPiconeros: 1_000_000_000n, maxTurfPremiumPiconeros: 1_000_000_000n }
    const s = sub('turf', 2, 5_000_000_000n, 500_000_000n)
    expect(premiumPiconeros(tightConfig, s, 'post')).toBe(1_000_000_000n)
    expect(premiumPiconeros(tightConfig, s, 'comment')).toBe(500_000_000n)
  })

  test('flag on, missing config max: falls back to the static 0.01 XMR ceiling', () => {
    process.env.TURF_OWNER_FEES = '1'
    const s = sub('turf', 2, 99_000_000_000n, 0n)
    expect(premiumPiconeros(undefined, s, 'post')).toBe(MAX_TURF_PREMIUM_PICONEROS)
  })

  test('flag off: fee helpers quote floor-only even with stored premiums', () => {
    delete process.env.TURF_OWNER_FEES
    const s = sub('turf', 2, 5_000_000_000n, 3_000_000_000n)
    expect(postFeePiconerosForSubs(config, [s])).toBe(1_000_000_000n)
    expect(commentFeePiconerosForSubs(config, [s])).toBe(600_000_000n)
  })
})

describe('resolveOwnerFeeRoute', () => {
  const ownerAccount = { id: 9, ownerUserId: 42, address: 'addr' }
  const models = {
    sub: { findUnique: async ({ where }) => where.name === 'mine' ? sub('mine', 42) : null },
    moneroAccount: { findFirst: async ({ where }) => where.ownerUserId === 42 ? ownerAccount : null }
  }

  afterEach(() => { delete process.env.TURF_OWNER_FEES })

  it('routes when exactly one non-owned sub and its owner has a wallet', async () => {
    process.env.TURF_OWNER_FEES = '1'
    const route = await resolveOwnerFeeRoute(models, { subs: [sub('mine', 42)], userId: 7 })
    expect(route).toEqual({ sub: sub('mine', 42), ownerAccount })
  })

  it('routes for one owned + one non-owned sub (unambiguous single owner)', async () => {
    process.env.TURF_OWNER_FEES = '1'
    const route = await resolveOwnerFeeRoute(models, { subs: [sub('mine', 42), sub('yours', 7)], userId: 7 })
    expect(route?.sub.name).toBe('mine')
  })

  it('never routes cross-posts (2+ non-owned)', async () => {
    process.env.TURF_OWNER_FEES = '1'
    expect(await resolveOwnerFeeRoute(models, { subs: [sub('a', 1), sub('b', 2)], userId: 7 })).toBeNull()
  })

  it('never routes when upload fees are present', async () => {
    process.env.TURF_OWNER_FEES = '1'
    expect(await resolveOwnerFeeRoute(models, { subs: [sub('mine', 42)], userId: 7, uploadFeesPiconeros: 1n })).toBeNull()
  })

  it('never routes without the env gate', async () => {
    delete process.env.TURF_OWNER_FEES
    expect(await resolveOwnerFeeRoute(models, { subs: [sub('mine', 42)], userId: 7 })).toBeNull()
  })

  it('never routes when the owner has no registered wallet (fallback = platform)', async () => {
    process.env.TURF_OWNER_FEES = '1'
    const noWallet = {
      sub: { findUnique: async () => sub('x', 99) },
      moneroAccount: { findFirst: async () => null }
    }
    expect(await resolveOwnerFeeRoute(noWallet, { subs: [sub('x', 99)], userId: 7 })).toBeNull()
  })

  it('never routes platform-owned turfs (USER_ID.stasher) even with a wallet registered', async () => {
    process.env.TURF_OWNER_FEES = '1'
    const platform = {
      sub: { findUnique: async () => sub('bounties', USER_ID.stasher) },
      moneroAccount: { findFirst: async () => ({ id: 1, ownerUserId: USER_ID.stasher, address: 'addr' }) }
    }
    expect(await resolveOwnerFeeRoute(platform, { subs: [sub('bounties', USER_ID.stasher)], userId: 7 })).toBeNull()
    expect(await resolveOwnerFeeRouteForSub(platform, 'bounties')).toBeNull()
  })

  it('resolveOwnerFeeRouteForSub returns null for unknown turf', async () => {
    expect(await resolveOwnerFeeRouteForSub(models, 'nope')).toBeNull()
  })
})

describe('territorySchema premium and discount bounds', () => {
  beforeEach(() => { process.env.TURF_OWNER_FEES = '1' })
  afterEach(() => { delete process.env.TURF_OWNER_FEES })
  const base = { name: 'freenamex', desc: 'd', postTypes: ['LINK'], billingType: 'MONTHLY', nsfw: false }
  const argsWith = config => ({
    models: { sub: { findMany: async () => [] }, platformFeeConfig: { findUnique: async () => config } }
  })
  const args = argsWith({ postingFeeFloorPiconeros: 1_000_000_000n, commentFeePiconeros: 600_000_000n })

  it('accepts premiums and discounts within bounds', async () => {
    await expect(territorySchema(args).validate({ ...base, postPremiumPiconeros: 5_000_000_000n, commentPremiumPiconeros: -200_000_000n }))
      .resolves.toBeTruthy()
    await expect(territorySchema(args).validate({ ...base, postPremiumPiconeros: -300_000_000n }))
      .resolves.toBeTruthy()
  })
  it('rejects discounts below the static limits', async () => {
    await expect(territorySchema(args).validate({ ...base, postPremiumPiconeros: -300_000_001n }))
      .rejects.toThrow('must be at least -0.3 mXMR')
    await expect(territorySchema(args).validate({ ...base, commentPremiumPiconeros: -300_000_000n }))
      .rejects.toThrow('must be at least -0.2 mXMR')
  })
  it('rejects a discount that would take the fee to zero', async () => {
    const lowered = argsWith({ postingFeeFloorPiconeros: 200_000_000n, commentFeePiconeros: 100_000_000n })
    await expect(territorySchema(lowered).validate({ ...base, postPremiumPiconeros: -200_000_000n }))
      .rejects.toThrow("a discount can't take the fee to zero")
    await expect(territorySchema(lowered).validate({ ...base, commentPremiumPiconeros: -100_000_000n }))
      .rejects.toThrow("a discount can't take the fee to zero")
    await expect(territorySchema(lowered).validate({ ...base, postPremiumPiconeros: -100_000_000n }))
      .resolves.toBeTruthy()
  })
  it('rejects premiums above the static ceiling', async () => {
    await expect(territorySchema(args).validate({ ...base, postPremiumPiconeros: 10_000_000_001n }))
      .rejects.toThrow('must be at most 0.01 XMR')
  })
  it('honors raised and lowered maxTurfPremiumPiconeros from fee config', async () => {
    const raised = argsWith({ postingFeeFloorPiconeros: 1_000_000_000n, commentFeePiconeros: 600_000_000n, maxTurfPremiumPiconeros: 50_000_000_000n })
    await expect(territorySchema(raised).validate({ ...base, postPremiumPiconeros: 30_000_000_000n }))
      .resolves.toBeTruthy()
    await expect(territorySchema(raised).validate({ ...base, postPremiumPiconeros: 50_000_000_001n }))
      .rejects.toThrow('must be at most 0.05 XMR')

    const lowered = argsWith({ postingFeeFloorPiconeros: 1_000_000_000n, commentFeePiconeros: 600_000_000n, maxTurfPremiumPiconeros: 2_000_000_000n })
    await expect(territorySchema(lowered).validate({ ...base, postPremiumPiconeros: 2_000_000_001n }))
      .rejects.toThrow('must be at most 0.002 XMR')
  })
  it('still enforces the static limits when no fee config is reachable', async () => {
    const noConfig = { models: { sub: { findMany: async () => [] } } }
    await expect(territorySchema(noConfig).validate({ ...base, postPremiumPiconeros: -300_000_001n }))
      .rejects.toThrow()
    await expect(territorySchema(noConfig).validate({ ...base, postPremiumPiconeros: -300_000_000n }))
      .resolves.toBeTruthy()
  })
  it('skips the site-fee bound while the feature gate is off, so a stored discount cannot block a dormant save', async () => {
    delete process.env.TURF_OWNER_FEES
    const lowered = argsWith({ postingFeeFloorPiconeros: 200_000_000n, commentFeePiconeros: 100_000_000n })
    await expect(territorySchema(lowered).validate({ ...base, postPremiumPiconeros: -300_000_000n }))
      .resolves.toBeTruthy()
    await expect(territorySchema(lowered).validate({ ...base, commentPremiumPiconeros: -200_000_000n }))
      .resolves.toBeTruthy()
    await expect(territorySchema(lowered).validate({ ...base, postPremiumPiconeros: -300_000_001n }))
      .rejects.toThrow('must be at least -0.3 mXMR')
  })
})

describe('discounts', () => {
  beforeEach(() => { process.env.TURF_OWNER_FEES = '1' })
  afterEach(() => { delete process.env.TURF_OWNER_FEES })

  test('a stored discount rides the fee math as a negative delta', () => {
    const s = sub('turf', 2, -300_000_000n, -200_000_000n)
    expect(postFeePiconerosForSubs(config, [s])).toBe(700_000_000n)
    expect(commentFeePiconerosForSubs(config, [s])).toBe(400_000_000n)
    expect(postFloorPiconerosForSubs(config, [s])).toBe(1_000_000_000n)
  })

  test('a discount deeper than the static limit is clamped to it', () => {
    const s = sub('turf', 2, -900_000_000n, -900_000_000n)
    expect(premiumPiconeros(config, s, 'post')).toBe(-300_000_000n)
    expect(premiumPiconeros(config, s, 'comment')).toBe(-200_000_000n)
  })

  test('a discount the site fee no longer covers is dropped: the site-wide fee applies', () => {
    const lowered = { postingFeeFloorPiconeros: 200_000_000n, commentFeePiconeros: 100_000_000n, maxTurfPremiumPiconeros: 10_000_000_000n }
    const s = sub('turf', 2, -300_000_000n, -200_000_000n)
    expect(premiumPiconeros(lowered, s, 'post')).toBe(0n)
    expect(premiumPiconeros(lowered, s, 'comment')).toBe(0n)
    expect(postFeePiconerosForSubs(lowered, [s])).toBe(200_000_000n)
    expect(premiumPiconeros(lowered, sub('turf', 2, -100_000_000n), 'post')).toBe(-100_000_000n)
  })

  test('gate off: stored discounts read as zero, fees quote floor-only', () => {
    delete process.env.TURF_OWNER_FEES
    const s = sub('turf', 2, -300_000_000n, -200_000_000n)
    expect(premiumPiconeros(config, s, 'post')).toBe(0n)
    expect(postFeePiconerosForSubs(config, [s])).toBe(1_000_000_000n)
    expect(commentFeePiconerosForSubs(config, [s])).toBe(600_000_000n)
  })
})

describe('ownerFeeAccount', () => {
  const account = { id: 9, ownerUserId: 42, address: 'addr' }
  const platformAccount = { id: 10, ownerUserId: USER_ID.stasher, address: 'platform' }
  const stubModels = { moneroAccount: { findFirst: async ({ where }) => where.ownerUserId === 42 ? account : where.ownerUserId === USER_ID.stasher ? platformAccount : null } }
  afterEach(() => { delete process.env.TURF_OWNER_FEES })

  test('the owner account when every precondition holds', async () => {
    process.env.TURF_OWNER_FEES = '1'
    expect(await ownerFeeAccount(stubModels, sub('mine', 42))).toBe(account)
  })
  test('null while the gate is off', async () => {
    expect(await ownerFeeAccount(stubModels, sub('mine', 42))).toBeNull()
  })
  test('null for platform-owned turfs and for rows without an owner id', async () => {
    process.env.TURF_OWNER_FEES = '1'
    expect(await ownerFeeAccount(stubModels, sub('bounties', USER_ID.stasher))).toBeNull()
    expect(await ownerFeeAccount(stubModels, {})).toBeNull()
  })
  test('null when the owner has no registered wallet', async () => {
    process.env.TURF_OWNER_FEES = '1'
    expect(await ownerFeeAccount(stubModels, sub('orphan', 99))).toBeNull()
  })
})

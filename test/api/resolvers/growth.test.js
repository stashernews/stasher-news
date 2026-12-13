/* eslint-env jest */

// Real-DB regression for the growth resolvers' spend classification — the
// /statistics/graphs (mine) and /stashers/[sub]/[when] (global + sub) series.
// Donations (DONATE) and paid boosts (BOOST) must carry their own labels
// instead of collapsing into TERRITORY, paid boosts must reach every territory
// that carries the boosted item's root thread, and unique-spender counts must
// stay per category with a deduplicated total.
//
// Fixtures are created inside ONE Prisma transaction and rolled back with a
// test-local sentinel; any other error surfaces. Requires the disposable
// migrated DATABASE_URL (see .github/workflows/test.yml for the DB setup).

import { randomUUID } from 'node:crypto'
import { PrismaClient } from '@prisma/client'
import resolvers from '@/api/resolvers/growth'
import { legacySatsSeriesToMXmr } from '@/lib/format'

const prisma = new PrismaClient()

afterAll(async () => {
  await prisma.$disconnect()
})

const FROM = new Date('2036-02-04T08:00:00.000Z')
const TO = new Date('2036-02-04T10:00:00.000Z')
const RANGE = { when: 'custom', from: String(FROM.getTime()), to: String(TO.getTime()) }
const T30 = new Date('2036-02-04T09:30:00.000Z')
const MID = '2036-02-04T09:00:00.000Z'
const FIRST = '2036-02-04T08:00:00.000Z'
const LAST = '2036-02-04T10:00:00.000Z'

const M = piconeros => piconeros * 1_000_000_000n

const EXPECTED = {
  personal: {
    amount: { DONATE: 2100, BOOST: 25, TERRITORY: 10, POSTING: 2, DOWNVOTE: 5 },
    count: { DONATE: 1, BOOST: 2, TERRITORY: 4, POSTING: 1, DOWNVOTE: 1 },
    distinct: { DONATE: 1, BOOST: 1, TERRITORY: 1, POSTING: 1, DOWNVOTE: 1, total: 1 },
    summary: [2142, 9]
  },
  global: {
    amount: { DONATE: 2108.888, BOOST: 39, TERRITORY: 10, POSTING: 2, DOWNVOTE: 5, OTHER: 1 },
    count: { DONATE: 2, BOOST: 5, TERRITORY: 4, POSTING: 1, DOWNVOTE: 1, OTHER: 1 },
    distinct: { DONATE: 2, BOOST: 2, TERRITORY: 1, POSTING: 1, DOWNVOTE: 1, OTHER: 1, total: 2 },
    summary: [2165.888, 14]
  },
  territoryX: {
    amount: { BOOST: 28, TERRITORY: 10, POSTING: 2, DOWNVOTE: 5 },
    count: { BOOST: 3, TERRITORY: 4, POSTING: 1, DOWNVOTE: 1 },
    distinct: { BOOST: 2, TERRITORY: 1, POSTING: 1, DOWNVOTE: 1, total: 2 },
    summary: [45, 9]
  },
  territoryY: {
    amount: { BOOST: 36 },
    count: { BOOST: 4 },
    distinct: { BOOST: 2, total: 2 },
    summary: [36, 4]
  }
}

const ROLLBACK = Symbol('growth-fixture-rollback')
async function withFixture (run) {
  try {
    await prisma.$transaction(async tx => {
      await run(tx)
      throw ROLLBACK
    }, { timeout: 60000, maxWait: 10000 })
  } catch (err) {
    if (err !== ROLLBACK) throw err
  }
}

let feeSeq = 0
const hash = () => randomUUID().replaceAll('-', '')

async function createUser (tx) {
  const rows = await tx.$queryRaw`INSERT INTO users DEFAULT VALUES RETURNING id::int AS id`
  return rows[0].id
}

const createPayIn = (tx, userId, payInType) =>
  tx.payIn.create({ data: { userId, payInType, payInState: 'PAID', piconeros: 0n } })

function createSub (tx, userId, name) {
  return tx.sub.create({
    data: { name, userId, postTypes: ['DISCUSSION', 'LINK', 'POLL'], rankingType: 'WOT', billingType: 'ONCE', billingCost: 0 }
  })
}

function createFee (tx, { payInId, feeType, piconeros, postId, subName, state = 'CONFIRMED', confirmedAt = T30, donationRewardsPct, major = 1 }) {
  feeSeq += 1
  return tx.feeObservation.create({
    data: {
      txHash: hash(),
      payInId,
      feeType,
      postId,
      subName,
      recipientMajor: major,
      recipientMinor: feeSeq,
      piconeros,
      state,
      confirmedAt: state === 'CONFIRMED' ? confirmedAt : null,
      donationRewardsPct
    }
  })
}

// One mixed payer (a), one secondary donor/booster (b), territories x/y,
// modern + legacy + y-only items, and the three exclusion rows.
async function seedFixtures (tx) {
  const a = await createUser(tx)
  const b = await createUser(tx)
  const owner = await createUser(tx)
  const subs = { x: await createSub(tx, owner, 'x'), y: await createSub(tx, owner, 'y') }

  // Modern membership model: the post lives in x AND y via ItemSub; the reply
  // carries no membership of its own — its boosts follow the root's territories.
  const modernPost = await tx.item.create({
    data: { userId: owner, title: 'growth modern post', status: 'ACTIVE', promoBoostPiconeros: 123n, subs: { create: [{ subName: 'x' }, { subName: 'y' }] } }
  })
  const reply = await tx.item.create({
    data: { userId: owner, title: 'growth reply', status: 'ACTIVE', parentId: modernPost.id }
  })
  // Legacy membership: Item.subName denormalization only.
  const legacyPost = await tx.item.create({
    data: { userId: owner, title: 'growth legacy post', status: 'ACTIVE', subName: 'x' }
  })
  const legacyReply = await tx.item.create({
    data: { userId: owner, title: 'growth legacy reply', status: 'ACTIVE', parentId: legacyPost.id }
  })
  const yOnlyPost = await tx.item.create({
    data: { userId: owner, title: 'growth y post', status: 'ACTIVE', subName: 'x', subs: { create: [{ subName: 'y' }] } }
  })
  const yOnlyReply = await tx.item.create({
    data: { userId: owner, title: 'growth y reply', status: 'ACTIVE', parentId: yOnlyPost.id, subName: 'x' }
  })

  // Payer a: donation (partial rewards share — analytics counts the FULL paid
  // amount), boosts on the modern post + its reply, all four territory fee
  // types, a posting fee and a downvote on the legacy post.
  await createFee(tx, { payInId: (await createPayIn(tx, a, 'DONATE')).id, feeType: 'DONATE', piconeros: M(2100n), donationRewardsPct: 25, major: 3 })
  await createFee(tx, { payInId: (await createPayIn(tx, a, 'BOOST')).id, feeType: 'BOOST', piconeros: M(20n), postId: modernPost.id, major: 5 })
  await createFee(tx, { payInId: (await createPayIn(tx, a, 'BOOST')).id, feeType: 'BOOST', piconeros: M(5n), postId: reply.id, major: 5 })
  for (const [feeType, mXmr] of [['TERRITORY_CREATE', 1n], ['TERRITORY_BILLING', 2n], ['TERRITORY_UNARCHIVE', 3n], ['TERRITORY_UPDATE', 4n]]) {
    await createFee(tx, { payInId: (await createPayIn(tx, a, feeType)).id, feeType, piconeros: M(mXmr), subName: 'x', major: 2 })
  }
  await createFee(tx, { payInId: (await createPayIn(tx, a, 'ITEM_CREATE')).id, feeType: 'POSTING', piconeros: M(2n), postId: legacyPost.id })
  await tx.observedDownvote.create({
    data: { txHash: hash(), postId: legacyPost.id, downvoterId: a, paymentId: hash(), piconeros: M(5n), state: 'CONFIRMED', confirmedAt: T30 }
  })

  // Payer b: second donation, boosts exclusive to one territory each, and a
  // PayIn-linked TIP_UNWALLETED (an unrecognized source => OTHER).
  await createFee(tx, { payInId: (await createPayIn(tx, b, 'DONATE')).id, feeType: 'DONATE', piconeros: M(8n) + 888_000_000n, major: 3 })
  await createFee(tx, { payInId: (await createPayIn(tx, b, 'BOOST')).id, feeType: 'BOOST', piconeros: M(4n), postId: yOnlyPost.id, subName: 'x', major: 5 })
  await createFee(tx, { payInId: (await createPayIn(tx, b, 'BOOST')).id, feeType: 'BOOST', piconeros: M(7n), postId: yOnlyReply.id, major: 5 })
  await createFee(tx, { payInId: (await createPayIn(tx, b, 'BOOST')).id, feeType: 'BOOST', piconeros: M(3n), postId: legacyReply.id, major: 5 })
  await createFee(tx, { payInId: (await createPayIn(tx, b, 'TIP')).id, feeType: 'TIP_UNWALLETED', piconeros: M(1n) })

  // Exclusions: an unlinked tip receipt (no PayIn join), an unconfirmed boost,
  // and a confirmed boost exactly at the range end (half-open window).
  await createFee(tx, { payInId: null, feeType: 'TIP_UNWALLETED', piconeros: M(500n), postId: modernPost.id })
  await createFee(tx, { payInId: (await createPayIn(tx, a, 'BOOST')).id, feeType: 'BOOST', piconeros: M(900n), postId: modernPost.id, state: 'DETECTED', major: 5 })
  await createFee(tx, { payInId: (await createPayIn(tx, a, 'BOOST')).id, feeType: 'BOOST', piconeros: M(800n), postId: modernPost.id, confirmedAt: TO, major: 5 })

  return { a, subs }
}

function scenarioCase (seeded, key) {
  const mine = key === 'personal'
  const sub = key === 'global' ? 'all' : key.replace('territoryY', 'y').replace('territoryX', 'x')
  return [
    mine ? { mine: true } : { sub },
    { models: seeded.tx, ...(mine ? { me: { id: seeded.a } } : { subLoader: { load: async name => seeded.subs[name] } }) }
  ]
}

function bucketAt (rows, iso) {
  const row = rows.find(r => new Date(r.time).toISOString() === iso)
  expect(row).toBeDefined()
  return row.data
}
const byName = data => Object.fromEntries(data.map(({ name, value }) => [name, Number(value)]))

describe('growth resolvers — spend classification', () => {
  test.each([
    ['personal', 'personal'],
    ['global', 'global'],
    ['territory x', 'territoryX'],
    ['territory y', 'territoryY']
  ])('classifies mixed spend, action counts and unique payers for %s', async (_, key) => {
    await withFixture(async tx => {
      const seeded = { ...(await seedFixtures(tx)), tx }
      const [args, ctx] = scenarioCase(seeded, key)

      const spending = byName(bucketAt(legacySatsSeriesToMXmr(await resolvers.Query.spendingGrowth(null, { ...RANGE, ...args }, ctx)), MID))
      const counts = byName(bucketAt(await resolvers.Query.itemGrowth(null, { ...RANGE, ...args }, ctx), MID))
      const distinct = byName(bucketAt(await resolvers.Query.spenderGrowth(null, { ...RANGE, ...args }, ctx), MID))
      expect(spending).toEqual(EXPECTED[key].amount)
      expect(counts).toEqual(EXPECTED[key].count)
      expect(distinct).toEqual(EXPECTED[key].distinct)

      const totals = await resolvers.Query.growthTotals(null, { ...RANGE, ...args }, ctx)
      expect([Number(totals.spending) / 1e6, totals.items]).toEqual(EXPECTED[key].summary)
    })
  })

  test('preserves the empty hour and range-end exclusion', async () => {
    await withFixture(async tx => {
      await seedFixtures(tx)
      const ctx = { models: tx, subLoader: { load: async name => ({ name }) } }

      const spending = legacySatsSeriesToMXmr(await resolvers.Query.spendingGrowth(null, RANGE, ctx))
      const items = await resolvers.Query.itemGrowth(null, RANGE, ctx)
      const spenders = await resolvers.Query.spenderGrowth(null, RANGE, ctx)
      for (const rows of [spending, items, spenders]) {
        expect(rows.map(r => new Date(r.time).toISOString())).toEqual([FIRST, MID, LAST])
        expect(rows[0].data).toEqual([])
        expect(rows[2].data).toEqual([])
      }
    })
  })
})

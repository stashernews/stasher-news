/* eslint-env jest */
import { runReverseStaleDetectionsOnce } from '@/worker/reverseStaleDetections'
import { reverseBoostDetected } from '@/worker/rewardsWalletObserver'
import { reverseDownvotePenalty } from '@/api/monero/downvote'
import { alert } from '@/lib/alert'
import { STALE_DETECTED_EXPIRY_MS } from '@/lib/constants'

// The worker imports reverseBoostDetected from the observer directly (only
// reverseTip is DI'd), so the BOOST reversal is assertable only by mocking the
// observer at the module boundary (webhook.test.js pattern — also keeps the
// observer's heavier module graph out of jest). lib/alert is mocked so operator
// pages are assertable without a network side effect.
jest.mock(`${process.cwd()}/worker/rewardsWalletObserver`, () => ({
  reverseBoostDetected: jest.fn().mockResolvedValue(undefined)
}))
jest.mock(`${process.cwd()}/api/monero/downvote`, () => ({
  reverseDownvotePenalty: jest.fn().mockResolvedValue(undefined)
}))
jest.mock(`${process.cwd()}/lib/alert`, () => ({
  alert: jest.fn()
}))

beforeEach(() => { jest.clearAllMocks() })

const STALE = new Date(Date.now() - (STALE_DETECTED_EXPIRY_MS + 60_000))
const FRESH = new Date()

function tipRow (overrides) {
  return {
    id: 1n,
    postId: 42,
    tipperId: 5,
    paymentId: 'aabb',
    piconeros: 1000000000n,
    rankPiconeros: 700000000n,
    height: null,
    detectedAt: STALE,
    state: 'DETECTED',
    webhookEventId: 'w1',
    ...overrides
  }
}

function claimTx (execs) {
  return {
    $executeRaw: async (...args) => { execs.push({ sql: args[0], vals: args.slice(1) }); return 1 },
    $queryRaw: async (...args) => { execs.push({ sql: args[0], vals: args.slice(1) }); return [{ id: 42 }] },
    feeObservation: { count: async () => 0 },
    observedSubFee: { count: async () => 0 },
    payIn: { findUnique: async () => null },
    item: { findUnique: async () => ({ id: 42, parentId: null }) }
  }
}

test('reverses the corrected amount and rank delta if they changed after the stale-tip scan', async () => {
  const execs = []
  const reversals = []
  const corrected = tipRow({ piconeros: 500000000n, rankPiconeros: 350000000n })
  const models = {
    observedTip: {
      findMany: async () => [tipRow({ id: 1n })],
      findFirst: async () => null
    },
    observedDownvote: { findMany: async () => [], findFirst: async () => null },
    feeObservation: { findMany: async () => [] },
    observedSubFee: { findMany: async () => [] },
    item: { findUnique: async () => ({ id: 42, parentId: null }) },
    $transaction: async (fn) => {
      return await fn({
        ...claimTx(execs),
        $queryRaw: async (sql) => { execs.push({ sql }); return [corrected] }
      })
    }
  }
  const monero = { deleteWebhook: async () => {} }
  const out = await runReverseStaleDetectionsOnce({
    models,
    monero,
    reverse: async (...args) => { reversals.push(args) }
  })
  expect(out.tips).toBe(1)
  const claim = execs.find(e => String(e.sql).includes("state = 'REORGED'"))
  expect(claim).toBeDefined()
  expect(reversals).toEqual([[42, 5, corrected.piconeros, corrected.rankPiconeros, expect.anything()]])
})

test('skips rows with a height (they may still confirm) and fresh rows', async () => {
  const models = {
    observedTip: {
      // mock normalization (see report): emulate the DB applying the scan's
      // where clause, so height-set/fresh rows never reach the sweep loop and
      // a missing height/detectedAt term in the where fails this test loudly
      findMany: async ({ where }) => [tipRow({ id: 2n, height: 900 }), tipRow({ id: 3n, detectedAt: FRESH })]
        .filter(r => r.state === where.state &&
          (where.height === null ? r.height === null : true) &&
          (where.detectedAt?.lt ? r.detectedAt < where.detectedAt.lt : true)),
      findFirst: async () => null
    },
    observedDownvote: { findMany: async () => [], findFirst: async () => null },
    feeObservation: { findMany: async () => [] },
    observedSubFee: { findMany: async () => [] },
    $transaction: async (fn) => { await fn(claimTx([])) }
  }
  const out = await runReverseStaleDetectionsOnce({ models, monero: {}, reverse: async () => { throw new Error('must not reverse') } })
  expect(out.tips).toBe(0)
})

test('a lost claim (concurrent webhook advanced the row) reverses nothing', async () => {
  const execs = []
  const models = {
    observedTip: {
      findMany: async () => [tipRow({ id: 4n })],
      findFirst: async () => null
    },
    observedDownvote: { findMany: async () => [], findFirst: async () => null },
    feeObservation: { findMany: async () => [] },
    observedSubFee: { findMany: async () => [] },
    $transaction: async (fn) => {
      const tx = { ...claimTx(execs), $executeRaw: async () => 0, $queryRaw: async () => [] }
      return await fn(tx)
    }
  }
  const out = await runReverseStaleDetectionsOnce({ models, monero: {}, reverse: async () => { throw new Error('must not reverse') } })
  expect(out.tips).toBe(0)
})

// --- ObservedDownvote (penalty applied ONLY by the NULL->height transition,
// so only height-set DETECTED rows have something to reverse) ---

// Emulates the DB applying the scan's WHERE clause so a missing/incorrect
// height term in the sweep fails these tests loudly (mock normalization, same
// idiom as the tip "skips rows with a height" test above).
function filterDownvotes (rows, where) {
  return rows.filter(r =>
    r.state === where.state &&
    (where.height === null
      ? r.height === null
      : where.height?.not === null
        ? r.height !== null
        : true) &&
    (where.detectedAt?.lt ? r.detectedAt < where.detectedAt.lt : true))
}

function downvoteRow (overrides) {
  return {
    id: 7n,
    postId: 42,
    downvoterId: 5,
    paymentId: 'dd01',
    piconeros: 1000000000n,
    height: null,
    detectedAt: STALE,
    state: 'DETECTED',
    ...overrides
  }
}

test('a stale NULL-height DETECTED downvote is NOT reversed (no penalty was ever applied)', async () => {
  const execs = []
  const models = {
    observedTip: { findMany: async () => [], findFirst: async () => null },
    observedDownvote: {
      findMany: async ({ where }) => filterDownvotes([downvoteRow({ height: null })], where),
      findFirst: async () => null
    },
    feeObservation: { findMany: async () => [] },
    observedSubFee: { findMany: async () => [] },
    $transaction: async (fn) => { await fn(claimTx(execs)) }
  }
  const out = await runReverseStaleDetectionsOnce({ models, monero: {}, reverse: async () => {} })
  expect(out.downvotes).toBe(0)
  expect(reverseDownvotePenalty).not.toHaveBeenCalled()
  expect(execs.map(e => String(e.sql)).some(s => s.includes('"ObservedDownvote"') && s.includes("state = 'REORGED'"))).toBe(false)
})

test('a stale DETECTED downvote whose penalty WAS applied (verified height set) is reversed', async () => {
  const execs = []
  const models = {
    observedTip: { findMany: async () => [], findFirst: async () => null },
    observedDownvote: {
      findMany: async ({ where }) => filterDownvotes([downvoteRow({ height: 2186635 })], where),
      findFirst: async () => null
    },
    feeObservation: { findMany: async () => [] },
    observedSubFee: { findMany: async () => [] },
    $transaction: async (fn) => { await fn(claimTx(execs)) }
  }
  const out = await runReverseStaleDetectionsOnce({ models, monero: {}, reverse: async () => {} })
  expect(out.downvotes).toBe(1)
  expect(reverseDownvotePenalty).toHaveBeenCalledTimes(1)
  expect(reverseDownvotePenalty).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({ id: 42 }),
    5,
    1000000000n
  )
  const claim = execs.map(e => String(e.sql)).find(s => s.includes('"ObservedDownvote"') && s.includes("state = 'REORGED'"))
  expect(claim).toContain('height IS NOT NULL')
})

test('fee reversal soft-deletes the live item only when NO CONFIRMED receipt exists', async () => {
  const execs = []
  let confirmedCount = 0
  const models = {
    observedTip: { findMany: async () => [], findFirst: async () => null },
    observedDownvote: { findMany: async () => [], findFirst: async () => null },
    feeObservation: {
      findMany: async () => [{ id: 1n, payInId: 10, postId: 42, piconeros: 2500000000n, height: null, detectedAt: STALE, state: 'DETECTED' }]
    },
    observedSubFee: { findMany: async () => [] },
    $transaction: async (fn) => {
      const tx = {
        $executeRaw: async (...args) => { execs.push(args[0]); return 1 },
        $queryRaw: async (sql) => { execs.push(sql); return [{ id: 42 }] },
        feeObservation: { count: async () => confirmedCount },
        observedSubFee: { count: async () => 0 }
      }
      await fn(tx)
    }
  }
  const out = await runReverseStaleDetectionsOnce({ models, monero: {}, reverse: async () => {} })
  expect(out.fees).toBe(1)
  expect(out.itemsAbandoned).toBe(1)
  const del = execs.map(String).find(s => s.includes('*deleted — fee never confirmed*'))
  expect(del).toBeDefined()
  // the soft-delete blanks the media map and the tweet preview to SQL NULL
  // too (deleteItemByAuthor's contract) and only touches a live row
  expect(del).toContain('"imgproxyUrls" = NULL')
  expect(del).toContain('"xPreview" = NULL')
  expect(del).toContain('"deletedAt" IS NULL')

  // now the confirmed-receipt case: item must NOT be deleted
  confirmedCount = 1
  execs.length = 0
  const out2 = await runReverseStaleDetectionsOnce({ models, monero: {}, reverse: async () => {} })
  expect(out2.fees).toBe(1)
  expect(out2.itemsAbandoned).toBe(0)
  expect(execs.map(String).find(s => s.includes('*deleted — fee never confirmed*'))).toBeUndefined()
})

// --- platform-routed BOOST + TERRITORY_* fee legs (FeeObservation branch) ---

function feeRow (overrides) {
  return {
    id: 1n,
    payInId: 10,
    postId: 42,
    piconeros: 2500000000n,
    height: null,
    detectedAt: STALE,
    state: 'DETECTED',
    ...overrides
  }
}

function feeModels ({ fee, confirmedCount = 0, payIn = null, claimResult = 1, sub = null } = {}) {
  const subUpdateMany = jest.fn().mockResolvedValue({ count: 1 })
  const subUpdate = jest.fn(async ({ data }) => ({ ...(sub ?? {}), ...data }))
  const writes = []
  const tx = {
    $executeRaw: async (...args) => {
      const strings = args[0]
      const vals = args.slice(1)
      const sql = Array.isArray(strings) ? strings.join('?') : String(strings)
      writes.push({ sql, vals })
      if (sql.includes('UPDATE "FeeObservation"') && sql.includes("state = 'REORGED'")) return claimResult
      return 1
    },
    $queryRaw: async (...args) => {
      const strings = args[0]
      const sql = Array.isArray(strings) ? strings.join('?') : String(strings)
      if (sql.includes('FROM "Sub"') && sql.includes('FOR UPDATE')) return sub ? [{ name: sub.name }] : []
      return []
    },
    feeObservation: { count: async () => confirmedCount },
    observedSubFee: { count: async () => 0 },
    payIn: { findUnique: async () => payIn },
    sub: {
      updateMany: subUpdateMany,
      update: subUpdate,
      findUnique: async () => sub
    }
  }
  const models = {
    observedTip: { findMany: async () => [], findFirst: async () => null },
    observedDownvote: { findMany: async () => [], findFirst: async () => null },
    feeObservation: { findMany: async () => [fee] },
    observedSubFee: { findMany: async () => [] },
    $transaction: async (fn) => { await fn(tx) }
  }
  return { models, tx, subUpdateMany, subUpdate, writes }
}

test('a stale platform-routed BOOST fee reverses its boost weight via reverseBoostDetected', async () => {
  const payIn = { id: 10, payInType: 'BOOST' }
  const { models, tx } = feeModels({ fee: feeRow({ feeType: 'BOOST' }), payIn })
  await runReverseStaleDetectionsOnce({ models, monero: {}, reverse: async () => {} })
  expect(reverseBoostDetected).toHaveBeenCalledTimes(1)
  expect(reverseBoostDetected).toHaveBeenCalledWith(tx, payIn, 2500000000n)
})

test('a stale POSTING fee never touches boost weight (undefined feeType stays on the old path)', async () => {
  const { models } = feeModels({ fee: feeRow({ feeType: 'POSTING' }), payIn: { id: 10, payInType: 'ITEM_CREATE' } })
  await runReverseStaleDetectionsOnce({ models, monero: {}, reverse: async () => {} })
  expect(reverseBoostDetected).not.toHaveBeenCalled()
})

// Integrated (PID-bound) receipts bump boosts and open gates only at the
// verified height transition, so a stale height-NULL one applied nothing:
// it goes REORGED with no boost/territory/item side effect.
test.each(['BOOST', 'TERRITORY_BILLING', 'POSTING'])('a stale integrated %s receipt is ledger-only on reversal', async feeType => {
  const { models, subUpdateMany } = feeModels({ fee: feeRow({ feeType, paymentId: 'a1b2c3d4e5f60718' }), payIn: { id: 10, payInType: feeType === 'POSTING' ? 'ITEM_CREATE' : feeType } })
  const out = await runReverseStaleDetectionsOnce({ models, monero: {}, reverse: async () => {} })
  expect(out.fees).toBe(1)
  expect(reverseBoostDetected).not.toHaveBeenCalled()
  expect(subUpdateMany).not.toHaveBeenCalled()
  expect(out.itemsAbandoned).toBe(0)
})

test('a lost BOOST fee claim reverses no boost weight', async () => {
  const { models } = feeModels({
    fee: feeRow({ feeType: 'BOOST' }),
    payIn: { id: 10, payInType: 'BOOST' },
    claimResult: 0
  })
  await runReverseStaleDetectionsOnce({ models, monero: {}, reverse: async () => {} })
  expect(reverseBoostDetected).not.toHaveBeenCalled()
})

test('a stale TERRITORY_BILLING fee reverts Sub.billingStatus PAID -> PENDING_FEE only with zero CONFIRMED receipts', async () => {
  const D = new Date('2026-11-14T12:00:00.000Z')
  const R = new Date('2026-11-15T12:00:00.000Z')
  const RG = new Date('2026-11-19T12:00:00.000Z')
  const legacySub = {
    name: 'legacy-turf',
    status: 'ACTIVE',
    billingStatus: 'PAID',
    billingType: 'MONTHLY',
    billPaidUntil: new Date('2026-12-14T12:00:00.000Z'),
    billedLastAt: D,
    billingPayInId: 10,
    pendingBillingExpiresAt: null
  }
  const { models, subUpdateMany, writes } = feeModels({
    fee: feeRow({ feeType: 'TERRITORY_BILLING', payInId: 10 }),
    payIn: { id: 10, payInType: 'TERRITORY_BILLING', createdAt: R },
    sub: legacySub
  })
  const out = await runReverseStaleDetectionsOnce({ models, monero: {}, reverse: async () => {} })
  expect(subUpdateMany).toHaveBeenCalledWith({
    where: { billingPayInId: 10, billingStatus: 'PAID' },
    data: { billingStatus: 'PENDING_FEE' }
  })
  const insert = writes.find(w => w.sql.includes('INSERT INTO pgboss.job'))
  expect(insert).toBeTruthy()
  expect(insert.vals.find(v => v instanceof Date)).toEqual(RG)
  expect(out.territoriesReverted).toBe(1)
  expect(alert).toHaveBeenCalledWith('critical', expect.any(String), expect.stringContaining('payIn 10'),
    { dedupeKey: 'stale-territory-fee-10' })

  // partially-confirmed funding is real — billing must stay PAID
  jest.clearAllMocks()
  const confirmed = feeModels({
    fee: feeRow({ feeType: 'TERRITORY_BILLING', payInId: 10 }),
    payIn: { id: 10, payInType: 'TERRITORY_BILLING', createdAt: R },
    sub: legacySub,
    confirmedCount: 1
  })
  await runReverseStaleDetectionsOnce({ models: confirmed.models, monero: {}, reverse: async () => {} })
  expect(confirmed.subUpdateMany).not.toHaveBeenCalled()
  expect(alert).not.toHaveBeenCalledWith('critical', expect.any(String), expect.any(String),
    { dedupeKey: 'stale-territory-fee-10' })
})

test('a stale prior-link fee clears the deferred link, stops the turf and keeps the same deadline', async () => {
  const E = new Date('2026-11-20T12:00:00.000Z')
  const R = new Date('2026-11-15T12:00:00.000Z')
  const deferredSub = {
    name: 'deferred-turf',
    status: 'GRACE',
    billingStatus: 'PENDING_FEE',
    billingType: 'MONTHLY',
    billPaidUntil: new Date('2026-11-24T12:00:00.000Z'),
    billedLastAt: new Date('2026-11-14T12:00:00.000Z'),
    billingPayInId: 20,
    pendingBillingType: 'YEARLY',
    pendingBillingAutoRenew: true,
    pendingBillingExpiresAt: E,
    pendingBillingPreviousPayInId: 10
  }
  const { models, subUpdateMany, subUpdate, writes } = feeModels({
    fee: feeRow({ feeType: 'TERRITORY_BILLING', payInId: 10 }),
    payIn: { id: 10, payInType: 'TERRITORY_BILLING', createdAt: R },
    sub: deferredSub
  })
  const out = await runReverseStaleDetectionsOnce({ models, monero: {}, reverse: async () => {} })
  expect(out.territoriesReverted).toBe(1)
  expect(subUpdateMany).not.toHaveBeenCalled()
  expect(subUpdate).toHaveBeenCalledWith({
    where: { name: 'deferred-turf' },
    data: { status: 'STOPPED', statusUpdatedAt: expect.any(Date), pendingBillingPreviousPayInId: null }
  })
  const insert = writes.find(w => w.sql.includes('INSERT INTO pgboss.job'))
  expect(insert).toBeTruthy()
  expect(insert.vals.find(v => v instanceof Date)).toEqual(E)
})

test('a failed boost reversal (platform fee leg) still commits the REORGED flip and pages the operator', async () => {
  const { models } = feeModels({ fee: feeRow({ feeType: 'BOOST' }), payIn: { id: 10, payInType: 'BOOST' } })
  reverseBoostDetected.mockRejectedValueOnce(new Error('CTE boom'))
  const out = await runReverseStaleDetectionsOnce({ models, monero: {}, reverse: async () => {} })
  expect(out.fees).toBe(1) // the claim committed despite the reversal failure
  expect(alert).toHaveBeenCalledWith('critical', expect.any(String), expect.stringContaining('payIn 10'),
    { dedupeKey: 'stale-boost-reversal-failed-10' })
})

test('a stale provisional owner subFee flips REORGED without reversing boost weight or abandoning items', async () => {
  const payIn = { id: 10, payInType: 'BOOST' }
  const tx = {
    $executeRaw: jest.fn(async () => 1),
    $queryRaw: jest.fn(async () => []),
    observedSubFee: { count: jest.fn(async () => 0) },
    payIn: { findUnique: jest.fn(async () => payIn) }
  }
  const models = {
    observedTip: { findMany: async () => [], findFirst: async () => null },
    observedDownvote: { findMany: async () => [], findFirst: async () => null },
    feeObservation: { findMany: async () => [] },
    observedSubFee: { findMany: async () => [{ id: 1n, payInId: 10, piconeros: 2500000000n, height: null, detectedAt: STALE, state: 'DETECTED' }] },
    $transaction: async (fn) => { await fn(tx) }
  }
  const out = await runReverseStaleDetectionsOnce({ models, monero: {}, reverse: async () => {} })
  expect(out.subFees).toBe(1)
  expect(out.itemsAbandoned).toBe(0)
  expect(tx.$executeRaw).toHaveBeenCalledTimes(1)
  const [strings] = tx.$executeRaw.mock.calls[0]
  const sql = Array.isArray(strings) ? strings.join('') : String(strings)
  expect(sql).toContain('"ObservedSubFee"')
  expect(sql).toContain("'REORGED'")
  expect(sql).toContain('height IS NULL')
  expect(sql).toContain("state = 'DETECTED'")
  expect(reverseBoostDetected).not.toHaveBeenCalled()
  expect(tx.$queryRaw).not.toHaveBeenCalled()
  expect(tx.observedSubFee.count).not.toHaveBeenCalled()
  expect(tx.payIn.findUnique).not.toHaveBeenCalled()
  expect(alert).not.toHaveBeenCalledWith('critical', expect.any(String), expect.any(String), expect.anything())
})

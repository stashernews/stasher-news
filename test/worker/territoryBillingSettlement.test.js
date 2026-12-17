/* eslint-env jest */
import { randomBytes } from 'node:crypto'
import { PrismaClient } from '@prisma/client'
import { TERRITORY_PERIOD_COST } from '@/lib/constants'
import { datePivot } from '@/lib/time'
import { moneroUriAmountPiconeros } from '@/lib/format'
import { nextBilling, nextBillingWithGrace, territoryBillingProposalDeadline } from '@/lib/territory'
import {
  readTerritoryBillingCoverage,
  applyObservedTerritoryBilling,
  replayPendingTerritoryBilling
} from '@/api/payIn/lib/territoryBillingState'
import { applyFeeReceipt } from '@/api/monero/feeObservation'
import { territoryBilling } from '@/worker/territory'
import { backfillNullObservationHeights } from '@/worker/confirmFinalizer'
import { runRewardsWalletObserverOnce } from '@/worker/rewardsWalletObserver'
import { notifyTerritoryStatusChange } from '@/lib/webPush'
import { alert } from '@/lib/alert'
import { testPlatformFeeRecipient } from '../helpers/platformFeeRecipient'

jest.mock('../../lib/webPush', () => ({
  notifyTerritoryStatusChange: jest.fn()
}))
jest.mock('../../lib/alert', () => ({
  alert: jest.fn()
}))
jest.mock('../../lib/logger', () => ({
  __esModule: true,
  logInfo: jest.fn(),
  logWarn: jest.fn(),
  logError: jest.fn(),
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() }
}))

const prisma = new PrismaClient()
const secondPrisma = new PrismaClient()

const DAY = 24 * 60 * 60 * 1000
const ADDR = '5' + 'F'.repeat(94)
const URI = (xmr = '0.001') => `monero:${ADDR}?tx_amount=${xmr}`
const R = new Date('2026-11-15T12:00:00.000Z')
const E = new Date('2026-11-20T12:00:00.000Z')
const tag = `tbsettle${Math.random().toString(36).slice(2, 8)}`
let seq = 0
const created = { users: [], subs: [], payIns: [], pids: [], accounts: [], viewKeys: [] }
let recipient
let rewardsAccount
let minor = 700_000 + Math.floor(Math.random() * 100_000)

const nextName = () => `${tag}-${seq++}`
const nextMinor = () => minor++
const txHash = () => 'st' + randomBytes(31).toString('hex')

const waiting = (name) => prisma.$queryRaw`
  SELECT id::text, state, startafter, keepuntil FROM pgboss.job
  WHERE name = 'territoryBilling' AND state = 'created' AND data->>'subName' = ${name}
  ORDER BY startafter`

async function deleteJobs (name) {
  await prisma.$executeRaw`DELETE FROM pgboss.job WHERE name = 'territoryBilling' AND data->>'subName' = ${name}`
}

async function seedJob (name, startafter, keepuntil = new Date(Math.max(startafter.getTime(), Date.now()) + 14 * DAY)) {
  const [job] = await prisma.$queryRaw`
    INSERT INTO pgboss.job (id, name, data, startafter, keepuntil, priority, retrylimit, retrydelay, retrybackoff)
    VALUES (gen_random_uuid(), 'territoryBilling', jsonb_build_object('subName', ${name}),
      ${startafter}::timestamptz, ${keepuntil}::timestamptz, 1000, 3, 30, true)
    RETURNING id::text AS id, startafter, keepuntil`
  return job
}

async function takeJob (name) {
  const [job] = await waiting(name)
  if (!job) return null
  await prisma.$executeRaw`UPDATE pgboss.job SET state = 'active' WHERE id = ${job.id}::uuid`
  return job
}

async function user () {
  const u = await prisma.user.create({ data: { name: `${tag}u${seq++}` } })
  created.users.push(u.id)
  return u
}

async function sub (userId, data = {}) {
  const name = data.name ?? nextName()
  const row = await prisma.sub.create({
    data: {
      name,
      userId,
      rankingType: 'WOT',
      status: 'ACTIVE',
      billingStatus: 'PAID',
      billingType: 'MONTHLY',
      billingCost: 1,
      billingAutoRenew: true,
      billedLastAt: R,
      billPaidUntil: new Date('2026-12-15T12:00:00.000Z'),
      ...data
    }
  })
  created.subs.push(row)
  return row
}

async function payIn (userId, {
  payInType = 'TERRITORY_BILLING',
  createdAt = R,
  uri = URI('0.001'),
  integrated = false,
  paymentId = null,
  intentPaymentId = null,
  feeMapAmount = null,
  subName = null
} = {}) {
  const quote = uri ? moneroUriAmountPiconeros(uri) : null
  let pid = null
  let feeMap = null
  if (integrated) {
    pid = paymentId ?? randomBytes(8).toString('hex')
    const mapPid = intentPaymentId ?? pid
    created.pids.push(mapPid)
    feeMap = await prisma.subFeePidMap.create({
      data: {
        paymentId: mapPid,
        subName,
        amountPiconeros: feeMapAmount ?? quote,
        expiresAt: new Date(Date.now() + DAY),
        recipientAccountId: recipient.id,
        recipientAddress: recipient.address,
        feeType: payInType
      }
    })
  }
  const row = await prisma.payIn.create({
    data: {
      userId,
      payInType,
      payInState: 'PAID',
      piconeros: 0n,
      createdAt,
      moneroUri: uri,
      moneroPaymentId: integrated ? pid : null,
      ...(integrated ? {} : { moneroSubaddressMajor: 2, moneroSubaddressMinor: nextMinor() })
    }
  })
  created.payIns.push(row.id)
  return { payIn: row, feeMap }
}

async function seedReceipt (payIn, {
  piconeros = 1_000_000_000n,
  height = 500,
  confirmations = 0,
  state = 'DETECTED',
  hash = txHash(),
  stream = prisma
} = {}) {
  return await stream.feeObservation.create({
    data: {
      txHash: hash,
      paymentId: payIn.moneroPaymentId,
      payInId: payIn.id,
      feeType: payIn.payInType,
      recipientMajor: payIn.moneroPaymentId ? 0 : 2,
      recipientMinor: payIn.moneroPaymentId ? 0 : payIn.moneroSubaddressMinor,
      piconeros,
      height,
      confirmations,
      state,
      walletReceipt: true
    }
  })
}

async function receive (stream, payIn, feeMap, {
  piconeros = 1_000_000_000n,
  height = 500,
  confirmations = 1,
  hash = txHash()
} = {}) {
  return await applyFeeReceipt(stream, {
    feeMap,
    feePayIn: payIn,
    txHash: hash,
    piconeros,
    height,
    confirmations
  })
}

async function deferredRow (userId, {
  oldType = 'MONTHLY',
  oldUntil = new Date('2026-11-24T12:00:00.000Z'),
  oldAuto = true,
  oldCost = 1,
  targetType,
  targetAuto = true,
  status = 'ACTIVE',
  deadline = E,
  previous = true,
  payInType = 'TERRITORY_UPDATE',
  createdAt = R,
  uri = URI('0.001'),
  integrated = false,
  paymentId = null,
  intentPaymentId = null,
  feeMapAmount = null,
  currentPayIn = null,
  priorPayIn = null
} = {}) {
  const current = currentPayIn ?? await payIn(userId, { payInType, createdAt, uri, integrated, paymentId, intentPaymentId, feeMapAmount, subName: null })
  let prior = priorPayIn
  if (!prior && previous) prior = await payIn(userId, { payInType: 'TERRITORY_BILLING', createdAt: new Date(createdAt.getTime() - 20 * DAY), uri: URI('0.001') })
  const row = await sub(userId, {
    status,
    billingStatus: 'PENDING_FEE',
    billingType: oldType,
    billPaidUntil: oldUntil,
    billedLastAt: oldUntil,
    billingAutoRenew: oldAuto,
    billingCost: oldCost,
    billingPayInId: current.payIn.id,
    pendingBillingType: targetType,
    pendingBillingAutoRenew: targetAuto,
    pendingBillingExpiresAt: deadline,
    pendingBillingPreviousPayInId: prior ? prior.payIn.id : null
  })
  return { sub: row, current: current.payIn, feeMap: current.feeMap, prior: prior?.payIn }
}

beforeAll(async () => {
  recipient = await testPlatformFeeRecipient(prisma)
  rewardsAccount = await prisma.moneroAccount.create({
    data: {
      ownerUserId: null,
      address: `5Settle${tag}${'A'.repeat(80)}`,
      label: 'platform_rewards',
      network: 'STAGENET',
      status: 'ACTIVE'
    }
  })
  created.accounts.push(rewardsAccount.id)
  const vk = await prisma.moneroViewKey.create({
    data: {
      accountId: rewardsAccount.id,
      ciphertext: Buffer.from('a'.repeat(32)),
      iv: Buffer.from('a'.repeat(12)),
      tag: Buffer.from('a'.repeat(16)),
      wrappedDek: Buffer.from('a'.repeat(32)),
      dekVersion: 1
    }
  })
  created.viewKeys.push(vk.id)
})

beforeEach(() => {
  notifyTerritoryStatusChange.mockClear()
  alert.mockClear()
})

afterAll(async () => {
  for (const row of created.subs) await deleteJobs(row.name)
  await prisma.feeObservation.deleteMany({ where: { payInId: { in: created.payIns } } })
  await prisma.sub.deleteMany({ where: { id: { in: created.subs.map(s => s.id) } } })
  await prisma.subFeePidMap.deleteMany({ where: { paymentId: { in: created.pids } } })
  await prisma.payIn.deleteMany({ where: { id: { in: created.payIns } } })
  for (const id of created.viewKeys) await prisma.moneroViewKey.deleteMany({ where: { id } })
  for (const id of created.accounts) await prisma.moneroAccount.deleteMany({ where: { id } })
  await prisma.user.deleteMany({ where: { id: { in: created.users } } })
  await prisma.$disconnect()
  await secondPrisma.$disconnect()
})

describe('territoryBillingProposalDeadline', () => {
  test('caps a live proposal at the original grace end and gives a restart five days', () => {
    expect(territoryBillingProposalDeadline({
      status: 'ACTIVE',
      billPaidUntil: new Date('2026-11-17T12:00:00.000Z')
    }, R)).toEqual(new Date('2026-11-20T12:00:00.000Z'))
    expect(territoryBillingProposalDeadline({
      status: 'GRACE',
      billPaidUntil: new Date('2026-11-15T12:00:00.000Z')
    }, R)).toEqual(E)
    expect(territoryBillingProposalDeadline({
      status: 'STOPPED',
      billPaidUntil: new Date('2026-11-30T12:00:00.000Z')
    }, R)).toEqual(E)
    expect(territoryBillingProposalDeadline({
      status: 'ACTIVE',
      billPaidUntil: new Date('2027-01-01T12:00:00.000Z')
    }, R)).toEqual(E)
  })
})

describe('an expired upgrade preserves current paid coverage', () => {
  test.each([
    ['YEARLY', true],
    ['ONCE', false]
  ])('expires a %s proposal back to the old plan and prior link', async (targetType, targetAuto) => {
    const u = await user()
    const oldUntil = new Date('2026-11-24T12:00:00.000Z')
    const { sub: row, prior } = await deferredRow(u.id, {
      oldUntil,
      targetType,
      targetAuto
    })
    await territoryBilling({ data: { subName: row.name }, models: prisma, now: E })
    const after = await prisma.sub.findUnique({ where: { name: row.name } })
    expect(after).toMatchObject({
      status: 'ACTIVE',
      billingStatus: 'PAID',
      billingType: 'MONTHLY',
      billPaidUntil: oldUntil,
      billingAutoRenew: true,
      billingPayInId: prior.id,
      pendingBillingType: null,
      pendingBillingAutoRenew: null,
      pendingBillingExpiresAt: null,
      pendingBillingPreviousPayInId: null
    })
    expect(notifyTerritoryStatusChange).not.toHaveBeenCalled()
    const jobs = await waiting(row.name)
    expect(jobs).toHaveLength(1)
    expect(jobs[0].startafter).toEqual(oldUntil)
  })

  test.each([
    ['true', true],
    ['false', false]
  ])('preserves active coverage through grace and archives at grace end with reminders=%s', async (_, oldAuto) => {
    const u = await user()
    const oldUntil = new Date('2026-11-17T12:00:00.000Z')
    const graceEnd = new Date(oldUntil.getTime() + 5 * DAY)
    const { sub: row, prior } = await deferredRow(u.id, {
      oldUntil,
      oldAuto,
      targetType: 'YEARLY',
      targetAuto: false
    })
    await territoryBilling({ data: { subName: row.name }, models: prisma, now: oldUntil })
    let after = await prisma.sub.findUnique({ where: { name: row.name } })
    expect(after).toMatchObject({
      status: 'GRACE',
      billingStatus: 'PENDING_FEE',
      billingType: 'MONTHLY',
      billPaidUntil: oldUntil
    })
    expect(notifyTerritoryStatusChange).toHaveBeenCalledTimes(oldAuto ? 1 : 0)
    let jobs = await waiting(row.name)
    expect(jobs).toHaveLength(1)
    expect(jobs[0].startafter).toEqual(E)
    const firstJob = await takeJob(row.name)
    await territoryBilling({ id: firstJob.id, data: { subName: row.name }, models: prisma, now: oldUntil })
    expect(notifyTerritoryStatusChange).toHaveBeenCalledTimes(oldAuto ? 1 : 0)
    jobs = await waiting(row.name)
    expect(jobs).toHaveLength(1)
    expect(jobs[0].startafter).toEqual(E)

    await takeJob(row.name)
    await territoryBilling({ data: { subName: row.name }, models: prisma, now: E })
    after = await prisma.sub.findUnique({ where: { name: row.name } })
    expect(after).toMatchObject({
      status: 'GRACE',
      billingStatus: 'PAID',
      billingType: 'MONTHLY',
      billPaidUntil: oldUntil,
      billingAutoRenew: oldAuto,
      billingPayInId: prior.id,
      pendingBillingExpiresAt: null
    })
    expect(notifyTerritoryStatusChange).toHaveBeenCalledTimes(oldAuto ? 1 : 0)
    jobs = await waiting(row.name)
    expect(jobs).toHaveLength(1)
    expect(jobs[0].startafter).toEqual(new Date(graceEnd.getTime() + 1))

    await takeJob(row.name)
    await territoryBilling({ data: { subName: row.name }, models: prisma, now: new Date(graceEnd.getTime() + 1) })
    const archived = await prisma.sub.findUnique({ where: { name: row.name } })
    expect(archived).toMatchObject({ status: 'STOPPED', billingStatus: 'PAID', pendingBillingExpiresAt: null })
    expect(notifyTerritoryStatusChange).toHaveBeenCalledTimes((oldAuto ? 1 : 0) + 1)
    expect(await waiting(row.name)).toHaveLength(0)
  })
})

describe('only a current fully mined turf quote is applied', () => {
  test('provisional and partial restart receipts wait; the bound full receipt settles once', async () => {
    const u = await user()
    const requestedAt = new Date()
    const oldUntil = new Date(requestedAt.getTime() - 5 * DAY)
    const { sub: row, current, feeMap } = await deferredRow(u.id, {
      status: 'STOPPED',
      oldUntil,
      oldAuto: false,
      targetType: 'MONTHLY',
      targetAuto: null,
      deadline: new Date(requestedAt.getTime() + 5 * DAY),
      previous: false,
      payInType: 'TERRITORY_BILLING',
      createdAt: requestedAt,
      uri: URI('0.001'),
      integrated: true
    })
    const hash = txHash()
    await receive(prisma, current, feeMap, { piconeros: 1_000_000_000n, height: null, confirmations: 0, hash })
    let after = await prisma.sub.findUnique({ where: { name: row.name } })
    expect(after).toMatchObject({ status: 'STOPPED', billingStatus: 'PENDING_FEE', billPaidUntil: oldUntil })
    expect(await waiting(row.name)).toHaveLength(0)

    await receive(prisma, current, feeMap, { piconeros: 400_000_000n, height: 100, confirmations: 1, hash: txHash() })
    after = await prisma.sub.findUnique({ where: { name: row.name } })
    expect(after).toMatchObject({ status: 'STOPPED', billingStatus: 'PENDING_FEE', billPaidUntil: oldUntil })

    await receive(prisma, current, feeMap, { piconeros: 1_000_000_000n, height: 500, confirmations: 1, hash })
    after = await prisma.sub.findUnique({ where: { name: row.name } })
    const expectedPaidUntil = nextBilling(requestedAt, 'MONTHLY')
    expect(after).toMatchObject({
      status: 'ACTIVE',
      billingStatus: 'PAID',
      billingType: 'MONTHLY',
      billedLastAt: requestedAt,
      billPaidUntil: expectedPaidUntil,
      billingCost: TERRITORY_PERIOD_COST('MONTHLY'),
      billingAutoRenew: false,
      pendingBillingType: null,
      pendingBillingAutoRenew: null,
      pendingBillingExpiresAt: null,
      pendingBillingPreviousPayInId: null
    })
    let jobs = await waiting(row.name)
    expect(jobs).toHaveLength(1)
    expect(jobs[0].startafter).toEqual(expectedPaidUntil)
    const jobId = jobs[0].id

    await receive(prisma, current, feeMap, { piconeros: 1_000_000_000n, height: 500, confirmations: 1, hash })
    const again = await prisma.sub.findUnique({ where: { name: row.name } })
    expect(again).toEqual(after)
    jobs = await waiting(row.name)
    expect(jobs).toHaveLength(1)
    expect(jobs[0].id).toBe(jobId)
  })

  test('a mismatched integrated quote or PID records the receipt without settling', async () => {
    const u = await user()
    const requestedAt = new Date()
    const oldUntil = new Date(requestedAt.getTime() - 5 * DAY)
    const badQuote = await deferredRow(u.id, {
      status: 'STOPPED',
      oldUntil,
      targetType: 'MONTHLY',
      targetAuto: null,
      previous: false,
      payInType: 'TERRITORY_BILLING',
      createdAt: requestedAt,
      uri: URI('0.001'),
      integrated: true,
      feeMapAmount: 2_000_000_000n
    })
    await receive(prisma, badQuote.current, badQuote.feeMap, { piconeros: 1_000_000_000n, height: 100, confirmations: 1 })
    let after = await prisma.sub.findUnique({ where: { name: badQuote.sub.name } })
    expect(after).toMatchObject({ status: 'STOPPED', billingStatus: 'PENDING_FEE', billPaidUntil: oldUntil })
    expect(alert).toHaveBeenCalledWith('critical', expect.any(String), expect.stringContaining(String(badQuote.current.id)), expect.objectContaining({ dedupeKey: expect.any(String) }))

    const otherPid = randomBytes(8).toString('hex')
    created.pids.push(otherPid)
    const badPid = await deferredRow(u.id, {
      status: 'STOPPED',
      oldUntil,
      targetType: 'MONTHLY',
      targetAuto: null,
      previous: false,
      payInType: 'TERRITORY_BILLING',
      createdAt: requestedAt,
      uri: URI('0.001'),
      integrated: true,
      intentPaymentId: otherPid
    })
    await receive(prisma, badPid.current, badPid.feeMap, { piconeros: 1_000_000_000n, height: 100, confirmations: 1 })
    after = await prisma.sub.findUnique({ where: { name: badPid.sub.name } })
    expect(after).toMatchObject({ status: 'STOPPED', billingStatus: 'PENDING_FEE', billPaidUntil: oldUntil })
  })

  test.each([
    ['YEARLY', URI('0.01'), 10_000_000_000n, true],
    ['ONCE', URI('0.02'), 20_000_000_000n, false]
  ])('a %s switch settles from the old plan fields after the exact quote', async (targetType, uri, quote, targetAuto) => {
    const u = await user()
    const requestedAt = new Date()
    const oldUntil = new Date(requestedAt.getTime() + 9 * DAY)
    const { sub: row, current, feeMap } = await deferredRow(u.id, {
      oldUntil,
      oldAuto: true,
      targetType,
      targetAuto,
      deadline: territoryBillingProposalDeadline({ status: 'ACTIVE', billPaidUntil: oldUntil }, requestedAt),
      payInType: 'TERRITORY_UPDATE',
      createdAt: requestedAt,
      uri,
      integrated: true
    })
    await seedJob(row.name, new Date(requestedAt.getTime() + 30 * DAY))
    await receive(prisma, current, feeMap, { piconeros: quote, height: 500, confirmations: 1 })
    const after = await prisma.sub.findUnique({ where: { name: row.name } })
    const expectedPaidUntil = targetType === 'ONCE' ? null : nextBilling(oldUntil, targetType)
    expect(after).toMatchObject({
      status: 'ACTIVE',
      billingStatus: 'PAID',
      billingType: targetType,
      billedLastAt: oldUntil,
      billPaidUntil: expectedPaidUntil,
      billingAutoRenew: targetType !== 'ONCE',
      billingCost: TERRITORY_PERIOD_COST(targetType),
      pendingBillingType: null,
      pendingBillingAutoRenew: null,
      pendingBillingExpiresAt: null,
      pendingBillingPreviousPayInId: null
    })
    const jobs = await waiting(row.name)
    if (targetType === 'ONCE') {
      expect(jobs).toHaveLength(0)
    } else {
      expect(jobs).toHaveLength(1)
      expect(jobs[0].startafter).toEqual(expectedPaidUntil)
    }
    await receive(prisma, current, feeMap, { piconeros: quote, height: 500, confirmations: 1 })
    expect(await prisma.sub.findUnique({ where: { name: row.name } })).toEqual(after)
    expect(await waiting(row.name)).toHaveLength(jobs.length)
  })

  test('a grace renewal keeps the old paid-until base and billing cost', async () => {
    const u = await user()
    const requestedAt = new Date()
    const oldPaidUntil = new Date(requestedAt.getTime() - 2 * DAY)
    const { sub: row, current, feeMap, prior } = await deferredRow(u.id, {
      status: 'GRACE',
      oldUntil: oldPaidUntil,
      oldAuto: false,
      oldCost: 123,
      targetType: 'MONTHLY',
      targetAuto: null,
      deadline: new Date(requestedAt.getTime() + 3 * DAY),
      payInType: 'TERRITORY_BILLING',
      createdAt: requestedAt,
      uri: URI('0.001'),
      integrated: true
    })
    await receive(prisma, current, feeMap, { piconeros: 1_000_000_000n, height: 500, confirmations: 1 })
    const after = await prisma.sub.findUnique({ where: { name: row.name } })
    expect(after).toMatchObject({
      status: 'ACTIVE',
      billingStatus: 'PAID',
      billingType: 'MONTHLY',
      billedLastAt: oldPaidUntil,
      billPaidUntil: nextBilling(oldPaidUntil, 'MONTHLY'),
      billingCost: 123,
      billingAutoRenew: false,
      billingPayInId: current.id,
      pendingBillingExpiresAt: null
    })
    expect(prior).toBeTruthy()
  })

  test('a legacy subaddress invoice with an unreadable quote records the receipt and alerts without settling', async () => {
    const u = await user()
    const { payIn: legacy } = await payIn(u.id, {
      payInType: 'TERRITORY_BILLING',
      createdAt: new Date(),
      uri: `monero:${ADDR}`
    })
    const row = await sub(u.id, {
      billingStatus: 'PENDING_FEE',
      billingType: 'MONTHLY',
      billingPayInId: legacy.id,
      billPaidUntil: new Date(Date.now() - DAY),
      billedLastAt: new Date(Date.now() - 30 * DAY)
    })
    const hash = txHash()
    await runRewardsWalletObserverOnce({
      models: prisma,
      account: { id: 1, label: 'platform_rewards', address: ADDR },
      txs: [{
        hash,
        piconeros: 1_000_000_000n,
        recipient: { maj_i: 2, min_i: legacy.moneroSubaddressMinor },
        height: 1234,
        id: 1,
        payment_id: null
      }]
    })
    const obs = await prisma.feeObservation.findFirst({ where: { payInId: legacy.id } })
    expect(obs).toMatchObject({ height: 1234, state: 'DETECTED' })
    const coverage = await readTerritoryBillingCoverage(prisma, legacy)
    expect(coverage.expected).toBeNull()
    expect(await prisma.sub.findUnique({ where: { name: row.name } })).toMatchObject({ billingStatus: 'PENDING_FEE' })
    expect(alert).toHaveBeenCalledWith('critical', expect.any(String), expect.stringContaining(String(legacy.id)), expect.objectContaining({ dedupeKey: expect.any(String) }))
  })

  test('legacy NULL-height receipts promote on a mined observer sight and settle once', async () => {
    const u = await user()
    const { payIn: legacy } = await payIn(u.id, {
      payInType: 'TERRITORY_BILLING',
      createdAt: new Date(),
      uri: URI('0.001')
    })
    const oldUntil = new Date(Date.now() + 20 * DAY)
    const row = await sub(u.id, {
      billingStatus: 'PENDING_FEE',
      billingType: 'MONTHLY',
      billingPayInId: legacy.id,
      billPaidUntil: oldUntil,
      billedLastAt: oldUntil
    })
    const tx = {
      hash: txHash(),
      piconeros: 1_000_000_000n,
      recipient: { maj_i: 2, min_i: legacy.moneroSubaddressMinor },
      height: null,
      id: 1,
      payment_id: null
    }
    const account = { id: 1, label: 'platform_rewards', address: ADDR }
    await runRewardsWalletObserverOnce({ models: prisma, account, txs: [tx] })
    expect((await prisma.sub.findUnique({ where: { name: row.name } })).billingStatus).toBe('PENDING_FEE')
    await runRewardsWalletObserverOnce({ models: prisma, account, txs: [{ ...tx, height: 2222, piconeros: 1_000_000_000n }] })
    const obs = await prisma.feeObservation.findFirst({ where: { payInId: legacy.id } })
    expect(obs).toMatchObject({ height: 2222, piconeros: 1_000_000_000n })
    const after = await prisma.sub.findUnique({ where: { name: row.name } })
    expect(after).toMatchObject({ billingStatus: 'PAID', billPaidUntil: oldUntil, billedLastAt: oldUntil })
  })

  test('confirmFinalizer legacy height backfill promotes a bound receipt and gates live rows only', async () => {
    const u = await user()
    const { payIn: legacy } = await payIn(u.id, {
      payInType: 'TERRITORY_BILLING',
      createdAt: new Date(),
      uri: URI('0.001')
    })
    const row = await sub(u.id, {
      billingStatus: 'PENDING_FEE',
      billingPayInId: legacy.id,
      billPaidUntil: new Date(Date.now() - DAY),
      billedLastAt: new Date(Date.now() - 30 * DAY)
    })
    const hash = txHash()
    const fee = await prisma.feeObservation.create({
      data: {
        txHash: hash,
        payInId: legacy.id,
        feeType: 'TERRITORY_BILLING',
        recipientMajor: 2,
        recipientMinor: legacy.moneroSubaddressMinor,
        piconeros: 1_000_000_000n,
        height: null,
        confirmations: 0,
        state: 'DETECTED',
        walletReceipt: true
      }
    })
    const lws = {
      getAddressTxs: jest.fn().mockResolvedValue({
        transactions: [{
          hash,
          height: 500,
          confirmations: 5,
          piconeros: 1_000_000_000n,
          recipient: { maj_i: 2, min_i: legacy.moneroSubaddressMinor },
          payment_id: null
        }]
      })
    }
    await backfillNullObservationHeights({ models: prisma, lws, downvotes: [], fees: [fee] })
    const promoted = await prisma.feeObservation.findUnique({ where: { id: fee.id } })
    expect(promoted).toMatchObject({ height: 500, piconeros: 1_000_000_000n, confirmations: 5, state: 'DETECTED' })
    const after = await prisma.sub.findUnique({ where: { name: row.name } })
    expect(after.billingStatus).toBe('PAID')

    const u2 = await user()
    const { payIn: legacy2 } = await payIn(u2.id, {
      payInType: 'TERRITORY_BILLING',
      createdAt: new Date(),
      uri: URI('0.001')
    })
    const row2 = await sub(u2.id, {
      billingStatus: 'PENDING_FEE',
      billingPayInId: legacy2.id,
      billPaidUntil: new Date(Date.now() - DAY),
      billedLastAt: new Date(Date.now() - 30 * DAY)
    })
    const hash2 = txHash()
    const live = await prisma.feeObservation.create({
      data: {
        txHash: hash2,
        payInId: legacy2.id,
        feeType: 'TERRITORY_BILLING',
        recipientMajor: 2,
        recipientMinor: legacy2.moneroSubaddressMinor,
        piconeros: 1_000_000_000n,
        height: 500,
        confirmations: 5,
        state: 'DETECTED',
        walletReceipt: true
      }
    })
    const staleSnapshot = { ...live, height: null, confirmations: 0 }
    const lws2 = {
      getAddressTxs: jest.fn().mockResolvedValue({
        transactions: [{
          hash: hash2,
          height: 500,
          confirmations: 5,
          piconeros: 1_000_000_000n,
          recipient: { maj_i: 2, min_i: legacy2.moneroSubaddressMinor },
          payment_id: null
        }]
      })
    }
    await backfillNullObservationHeights({ models: prisma, lws: lws2, downvotes: [], fees: [staleSnapshot] })
    expect((await prisma.sub.findUnique({ where: { name: row2.name } })).billingStatus).toBe('PAID')

    const u3 = await user()
    const { payIn: legacy3 } = await payIn(u3.id, {
      payInType: 'TERRITORY_BILLING',
      createdAt: new Date(),
      uri: URI('0.001')
    })
    const row3 = await sub(u3.id, {
      billingStatus: 'PENDING_FEE',
      billingPayInId: legacy3.id,
      billPaidUntil: new Date(Date.now() - DAY),
      billedLastAt: new Date(Date.now() - 30 * DAY)
    })
    const hash3 = txHash()
    const reorged = await prisma.feeObservation.create({
      data: {
        txHash: hash3,
        payInId: legacy3.id,
        feeType: 'TERRITORY_BILLING',
        recipientMajor: 2,
        recipientMinor: legacy3.moneroSubaddressMinor,
        piconeros: 1_000_000_000n,
        height: null,
        state: 'REORGED',
        walletReceipt: true
      }
    })
    await backfillNullObservationHeights({
      models: prisma,
      lws: {
        getAddressTxs: jest.fn().mockResolvedValue({
          transactions: [{
            hash: hash3,
            height: 500,
            confirmations: 5,
            piconeros: 1_000_000_000n,
            recipient: { maj_i: 2, min_i: legacy3.moneroSubaddressMinor },
            payment_id: null
          }]
        })
      },
      downvotes: [],
      fees: [reorged]
    })
    expect((await prisma.sub.findUnique({ where: { name: row3.name } })).billingStatus).toBe('PENDING_FEE')
  })

  test('settlement after downtime derives a within-grace schedule or a terminal stopped row', async () => {
    const u = await user()
    const now = new Date()
    const inGraceCreatedAt = datePivot(now, { months: -1, days: -2 })
    const grace = await deferredRow(u.id, {
      status: 'STOPPED',
      oldUntil: datePivot(now, { days: -40 }),
      oldAuto: false,
      targetType: 'MONTHLY',
      targetAuto: null,
      previous: false,
      deadline: new Date(inGraceCreatedAt.getTime() + 5 * DAY),
      payInType: 'TERRITORY_BILLING',
      createdAt: inGraceCreatedAt,
      uri: URI('0.001'),
      integrated: true
    })
    await seedReceipt(grace.current, { piconeros: 1_000_000_000n, height: 500 })
    await territoryBilling({ data: { subName: grace.sub.name }, models: prisma, now })
    const graceAfter = await prisma.sub.findUnique({ where: { name: grace.sub.name } })
    const gracePaidUntil = nextBilling(inGraceCreatedAt, 'MONTHLY')
    const graceEnd = nextBillingWithGrace({ billPaidUntil: gracePaidUntil })
    expect(graceAfter).toMatchObject({
      status: 'GRACE',
      billingStatus: 'PAID',
      billingType: 'MONTHLY',
      billedLastAt: inGraceCreatedAt,
      billPaidUntil: gracePaidUntil,
      pendingBillingExpiresAt: null
    })
    const jobs = await waiting(grace.sub.name)
    expect(jobs).toHaveLength(1)
    expect(jobs[0].startafter).toEqual(new Date(graceEnd.getTime() + 1))

    const pastCreatedAt = datePivot(now, { months: -2, days: -10 })
    const past = await deferredRow(u.id, {
      status: 'STOPPED',
      oldUntil: datePivot(now, { days: -70 }),
      oldAuto: false,
      targetType: 'MONTHLY',
      targetAuto: null,
      previous: false,
      deadline: new Date(pastCreatedAt.getTime() + 5 * DAY),
      payInType: 'TERRITORY_BILLING',
      createdAt: pastCreatedAt,
      uri: URI('0.001'),
      integrated: true
    })
    await seedReceipt(past.current, { piconeros: 1_000_000_000n, height: 501 })
    await territoryBilling({ data: { subName: past.sub.name }, models: prisma, now })
    const pastAfter = await prisma.sub.findUnique({ where: { name: past.sub.name } })
    expect(pastAfter).toMatchObject({
      status: 'STOPPED',
      billingStatus: 'PAID',
      billingType: 'MONTHLY',
      pendingBillingExpiresAt: null
    })
    expect(await waiting(past.sub.name)).toHaveLength(0)
  })
})

describe('expiry and fee observation commit only one terminal transition', () => {
  test('a fully booked ledger wins when the expiry job acquires the lock', async () => {
    const u = await user()
    const { sub: row, current } = await deferredRow(u.id, {
      status: 'STOPPED',
      oldUntil: new Date('2026-11-01T12:00:00.000Z'),
      oldAuto: false,
      targetType: 'MONTHLY',
      targetAuto: null,
      previous: false,
      deadline: E,
      payInType: 'TERRITORY_BILLING',
      createdAt: R,
      uri: URI('0.001'),
      integrated: true
    })
    await seedReceipt(current, { piconeros: 1_000_000_000n, height: 600 })
    await territoryBilling({ data: { subName: row.name }, models: prisma, now: E })
    const after = await prisma.sub.findUnique({ where: { name: row.name } })
    expect(after).toMatchObject({
      status: 'ACTIVE',
      billingStatus: 'PAID',
      billingType: 'MONTHLY',
      billedLastAt: R,
      billPaidUntil: nextBilling(R, 'MONTHLY'),
      pendingBillingExpiresAt: null
    })
    const jobs = await waiting(row.name)
    expect(jobs).toHaveLength(1)
    expect(jobs[0].startafter).toEqual(nextBilling(R, 'MONTHLY'))
  })

  test('expiry first leaves a later receipt ledger-only and never revives the turf', async () => {
    const u = await user()
    const { sub: row, current, feeMap } = await deferredRow(u.id, {
      status: 'STOPPED',
      oldUntil: new Date('2026-11-01T12:00:00.000Z'),
      oldAuto: false,
      targetType: 'MONTHLY',
      targetAuto: null,
      previous: false,
      deadline: E,
      payInType: 'TERRITORY_BILLING',
      createdAt: R,
      uri: URI('0.001'),
      integrated: true
    })
    await territoryBilling({ data: { subName: row.name }, models: prisma, now: E })
    const expired = await prisma.sub.findUnique({ where: { name: row.name } })
    expect(expired).toMatchObject({ status: 'STOPPED', billingStatus: 'LAPSED', pendingBillingExpiresAt: null })
    const hash = txHash()
    await receive(secondPrisma, current, feeMap, { piconeros: 1_000_000_000n, height: 700, confirmations: 1, hash })
    expect(await prisma.feeObservation.count({ where: { txHash: hash } })).toBe(1)
    expect(await applyObservedTerritoryBilling(secondPrisma, current)).toBe(false)
    const unchanged = await prisma.sub.findUnique({ where: { name: row.name } })
    expect(unchanged).toEqual(expired)

    const newInvoice = await payIn(u.id, {
      payInType: 'TERRITORY_BILLING',
      createdAt: new Date(),
      uri: URI('0.002')
    })
    await prisma.sub.update({ where: { name: row.name }, data: { billingPayInId: newInvoice.payIn.id } })
    expect(await applyObservedTerritoryBilling(secondPrisma, current)).toBe(false)
    const afterReplay = await prisma.sub.findUnique({ where: { name: row.name } })
    expect(afterReplay).toMatchObject({
      status: 'STOPPED',
      billingStatus: 'LAPSED',
      billingPayInId: newInvoice.payIn.id
    })
  })

  test('a deleted deferred invoice keeps its deadline, cannot settle, and is cleared on expiry', async () => {
    const u = await user()
    const { sub: row, current, prior } = await deferredRow(u.id, { targetType: 'YEARLY' })
    await prisma.payIn.delete({ where: { id: current.id } })
    const withoutInvoice = await prisma.sub.findUnique({ where: { name: row.name } })
    expect(withoutInvoice.pendingBillingExpiresAt).toEqual(E)
    expect(withoutInvoice.billingPayInId).toBeNull()
    expect(await applyObservedTerritoryBilling(prisma, current)).toBe(false)
    await territoryBilling({ data: { subName: row.name }, models: prisma, now: E })
    const after = await prisma.sub.findUnique({ where: { name: row.name } })
    expect(after).toMatchObject({
      status: 'ACTIVE',
      billingStatus: 'PAID',
      billingType: 'MONTHLY',
      billingPayInId: prior.id,
      pendingBillingExpiresAt: null,
      pendingBillingType: null
    })
  })

  test('a two-connection observer settlement wins the lock before expiry', async () => {
    const u = await user()
    const requestedAt = new Date()
    const oldUntil = new Date(requestedAt.getTime() - 10 * DAY)
    const { sub: row, current } = await deferredRow(u.id, {
      status: 'STOPPED',
      oldUntil,
      oldAuto: false,
      targetType: 'MONTHLY',
      targetAuto: null,
      deadline: new Date(requestedAt.getTime() + 5 * DAY),
      previous: false,
      payInType: 'TERRITORY_BILLING',
      createdAt: requestedAt,
      uri: URI('0.001'),
      integrated: true
    })
    await seedReceipt(current, { piconeros: 1_000_000_000n, height: 500 })
    let lockedResolve
    let releaseResolve
    const locked = new Promise(resolve => { lockedResolve = resolve })
    const gate = new Promise(resolve => { releaseResolve = resolve })
    let signaled = false
    const observerModels = new Proxy(secondPrisma, {
      get (target, prop) {
        if (prop === '$transaction') {
          return async (fn, options) => await target.$transaction(async tx => {
            const wrappedTx = new Proxy(tx, {
              get (t, p) {
                if (p === '$queryRaw') {
                  return async (strings, ...values) => {
                    const result = await t.$queryRaw(strings, ...values)
                    if (!signaled && strings.join(' ').includes('FOR UPDATE')) {
                      signaled = true
                      lockedResolve()
                      await gate
                    }
                    return result
                  }
                }
                const value = t[p]
                return typeof value === 'function' ? value.bind(t) : value
              }
            })
            return await fn(wrappedTx)
          }, options)
        }
        const value = target[prop]
        return typeof value === 'function' ? value.bind(target) : value
      }
    })
    const observerPromise = applyObservedTerritoryBilling(observerModels, current)
    await locked
    let workerDone = false
    const workerPromise = territoryBilling({
      data: { subName: row.name },
      models: prisma,
      now: new Date(requestedAt.getTime() + 1000)
    }).then(() => { workerDone = true })
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(workerDone).toBe(false)
    releaseResolve()
    await expect(observerPromise).resolves.toBe(true)
    await workerPromise
    const paidUntil = nextBilling(requestedAt, 'MONTHLY')
    expect(await prisma.sub.findUnique({ where: { name: row.name } })).toMatchObject({
      status: 'ACTIVE',
      billingStatus: 'PAID',
      billPaidUntil: paidUntil,
      pendingBillingExpiresAt: null
    })
    const jobs = await waiting(row.name)
    expect(jobs).toHaveLength(1)
    expect(jobs[0].startafter).toEqual(paidUntil)
  })

  test('a two-connection expiry wins the lock and leaves the later observer settlement ledger-only', async () => {
    const u = await user()
    const { sub: row, current } = await deferredRow(u.id, {
      status: 'STOPPED',
      oldUntil: new Date('2026-11-01T12:00:00.000Z'),
      oldAuto: false,
      targetType: 'MONTHLY',
      targetAuto: null,
      deadline: E,
      previous: false,
      payInType: 'TERRITORY_BILLING',
      createdAt: R,
      uri: URI('0.001'),
      integrated: true
    })
    let lockedResolve
    let releaseResolve
    const locked = new Promise(resolve => { lockedResolve = resolve })
    const gate = new Promise(resolve => { releaseResolve = resolve })
    let paused = false
    const workerModels = new Proxy(prisma, {
      get (target, prop) {
        if (prop === '$transaction') {
          return async (fn, options) => await target.$transaction(async tx => {
            const wrappedTx = new Proxy(tx, {
              get (t, p) {
                if (p === 'sub') {
                  return new Proxy(t.sub, {
                    get (delegate, method) {
                      if (method === 'update') {
                        return async args => {
                          if (!paused && args?.where?.name === row.name) {
                            paused = true
                            lockedResolve()
                            await gate
                          }
                          return await delegate.update(args)
                        }
                      }
                      const value = delegate[method]
                      return typeof value === 'function' ? value.bind(delegate) : value
                    }
                  })
                }
                const value = t[p]
                return typeof value === 'function' ? value.bind(t) : value
              }
            })
            return await fn(wrappedTx)
          }, options)
        }
        const value = target[prop]
        return typeof value === 'function' ? value.bind(target) : value
      }
    })
    const workerPromise = territoryBilling({ data: { subName: row.name }, models: workerModels, now: E })
    await locked
    await secondPrisma.feeObservation.create({
      data: {
        txHash: txHash(),
        paymentId: current.moneroPaymentId,
        payInId: current.id,
        feeType: 'TERRITORY_BILLING',
        recipientMajor: 0,
        recipientMinor: 0,
        piconeros: 1_000_000_000n,
        height: 700,
        confirmations: 1,
        state: 'DETECTED',
        walletReceipt: true
      }
    })
    let observerDone = false
    const observerPromise = applyObservedTerritoryBilling(secondPrisma, current).then(result => {
      observerDone = true
      return result
    })
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(observerDone).toBe(false)
    releaseResolve()
    await workerPromise
    await expect(observerPromise).resolves.toBe(false)
    expect(observerDone).toBe(true)
    const after = await prisma.sub.findUnique({ where: { name: row.name } })
    expect(after).toMatchObject({
      status: 'STOPPED',
      billingStatus: 'LAPSED',
      pendingBillingExpiresAt: null
    })
    expect(await prisma.feeObservation.count({ where: { payInId: current.id, height: 700 } })).toBe(1)
    expect(await waiting(row.name)).toHaveLength(0)
  })

  test('a reversed prior link leaves the deferred proposal terminal on expiry', async () => {
    const u = await user()
    const { sub: row, current } = await deferredRow(u.id, {
      status: 'STOPPED',
      oldUntil: new Date('2026-11-24T12:00:00.000Z'),
      oldAuto: true,
      targetType: 'YEARLY',
      targetAuto: true,
      previous: false,
      deadline: E
    })
    await territoryBilling({ data: { subName: row.name }, models: prisma, now: E })
    const after = await prisma.sub.findUnique({ where: { name: row.name } })
    expect(after).toMatchObject({
      status: 'STOPPED',
      billingStatus: 'LAPSED',
      billingPayInId: current.id,
      pendingBillingType: null,
      pendingBillingAutoRenew: null,
      pendingBillingExpiresAt: null,
      pendingBillingPreviousPayInId: null
    })
    expect(await waiting(row.name)).toHaveLength(0)
  })

  test('replay filters to receipt-bearing rows and rotates past non-settling rows', async () => {
    const u = await user()
    const now = new Date()
    const deadline = new Date(now.getTime() + DAY)
    const noReceipt = await deferredRow(u.id, {
      status: 'GRACE',
      oldUntil: new Date(now.getTime() - DAY),
      oldAuto: false,
      targetType: 'MONTHLY',
      targetAuto: null,
      deadline,
      previous: false,
      payInType: 'TERRITORY_BILLING',
      createdAt: now,
      uri: URI('0.001')
    })
    const partialA = await deferredRow(u.id, {
      status: 'GRACE',
      oldUntil: new Date(now.getTime() - DAY),
      oldAuto: false,
      targetType: 'MONTHLY',
      targetAuto: null,
      deadline,
      previous: false,
      payInType: 'TERRITORY_BILLING',
      createdAt: now,
      uri: URI('0.001')
    })
    await seedReceipt(partialA.current, { piconeros: 100n, height: 400 })
    const partialB = await deferredRow(u.id, {
      status: 'GRACE',
      oldUntil: new Date(now.getTime() - DAY),
      oldAuto: false,
      targetType: 'MONTHLY',
      targetAuto: null,
      deadline,
      previous: false,
      payInType: 'TERRITORY_BILLING',
      createdAt: now,
      uri: URI('0.001')
    })
    await seedReceipt(partialB.current, { piconeros: 100n, height: 401 })
    const covered = await deferredRow(u.id, {
      status: 'GRACE',
      oldUntil: new Date(now.getTime() - DAY),
      oldAuto: false,
      targetType: 'MONTHLY',
      targetAuto: null,
      deadline,
      previous: false,
      payInType: 'TERRITORY_BILLING',
      createdAt: now,
      uri: URI('0.001')
    })
    await seedReceipt(covered.current, { piconeros: 1_000_000_000n, height: 402 })

    let total = 0
    let coveredAfter = null
    for (let i = 0; i < 30 && coveredAfter?.billingStatus !== 'PAID'; i++) {
      total += await replayPendingTerritoryBilling(prisma, 1)
      coveredAfter = await prisma.sub.findUnique({ where: { name: covered.sub.name } })
    }
    expect(total).toBeGreaterThanOrEqual(1)
    expect(coveredAfter.billingStatus).toBe('PAID')
    expect((await prisma.sub.findUnique({ where: { name: noReceipt.sub.name } })).billingStatus).toBe('PENDING_FEE')
    expect((await prisma.sub.findUnique({ where: { name: partialA.sub.name } })).billingStatus).toBe('PENDING_FEE')
    expect((await prisma.sub.findUnique({ where: { name: partialB.sub.name } })).billingStatus).toBe('PENDING_FEE')
  })

  test('a failed settlement queue insert rolls back to pending and replay repairs it', async () => {
    const u = await user()
    const requestedAt = new Date()
    const oldUntil = new Date(requestedAt.getTime() + 9 * DAY)
    const { sub: row, current, feeMap } = await deferredRow(u.id, {
      oldUntil,
      oldAuto: true,
      targetType: 'YEARLY',
      targetAuto: true,
      deadline: territoryBillingProposalDeadline({ status: 'ACTIVE', billPaidUntil: oldUntil }, requestedAt),
      payInType: 'TERRITORY_UPDATE',
      createdAt: requestedAt,
      uri: URI('0.01'),
      integrated: true
    })
    const realTransaction = prisma.$transaction.bind(prisma)
    const txSpy = jest.spyOn(prisma, '$transaction').mockImplementationOnce(async (fn, options) => {
      return await realTransaction(async tx => {
        const wrapped = new Proxy(tx, {
          get (target, prop) {
            if (prop === '$executeRaw') {
              return async (strings, ...values) => {
                if (strings.join(' ').includes('INSERT INTO pgboss.job')) throw new Error('queue insert failed')
                return await target.$executeRaw(strings, ...values)
              }
            }
            const value = target[prop]
            return typeof value === 'function' ? value.bind(target) : value
          }
        })
        return await fn(wrapped)
      }, options)
    })
    await receive(prisma, current, feeMap, { piconeros: 10_000_000_000n, height: 800, confirmations: 1 })
    txSpy.mockRestore()
    const pending = await prisma.sub.findUnique({ where: { name: row.name } })
    expect(pending).toMatchObject({
      status: 'ACTIVE',
      billingStatus: 'PENDING_FEE',
      billingType: 'MONTHLY',
      pendingBillingType: 'YEARLY',
      pendingBillingExpiresAt: expect.any(Date)
    })
    expect(await prisma.feeObservation.count({ where: { payInId: current.id } })).toBe(1)
    expect(await replayPendingTerritoryBilling(prisma)).toBeGreaterThanOrEqual(1)
    const settled = await prisma.sub.findUnique({ where: { name: row.name } })
    expect(settled).toMatchObject({
      status: 'ACTIVE',
      billingStatus: 'PAID',
      billingType: 'YEARLY',
      billPaidUntil: nextBilling(oldUntil, 'YEARLY'),
      pendingBillingExpiresAt: null
    })
    const jobs = await waiting(row.name)
    expect(jobs).toHaveLength(1)
    expect(jobs[0].startafter).toEqual(nextBilling(oldUntil, 'YEARLY'))
  })
})

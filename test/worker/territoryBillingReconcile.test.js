/* eslint-env jest */
import { randomBytes } from 'node:crypto'
import { PrismaClient } from '@prisma/client'
import { reconcileTerritoryBilling, parseCliArgs } from '@/scripts/reconcile-territory-billing'

const prisma = new PrismaClient()
const DAY = 24 * 60 * 60 * 1000
const E = new Date('2026-11-20T12:00:00.000Z')
const CHECK_NOW = new Date(E.getTime() + 16 * 60 * 1000)
const ADDR = '5' + 'F'.repeat(94)
const URI = 'monero:' + ADDR + '?tx_amount=0.001'
const tag = `trecon${Math.random().toString(36).slice(2, 8)}`
let seq = 0
const created = { users: [], subs: [], payIns: [], pids: [] }

const nextName = () => `${tag}_${seq++}`

async function deleteJobs (name) {
  await prisma.$executeRaw`DELETE FROM pgboss.job WHERE name = 'territoryBilling' AND data->>'subName' = ${name}`
}

async function sub (userId, data = {}) {
  const name = data.name ?? nextName()
  const row = await prisma.sub.create({
    data: {
      name,
      userId,
      rankingType: 'WOT',
      postTypes: ['LINK'],
      status: 'ACTIVE',
      billingStatus: 'PENDING_FEE',
      billingType: 'MONTHLY',
      billingCost: 1,
      billingAutoRenew: false,
      billedLastAt: new Date(E.getTime() - 20 * DAY),
      billPaidUntil: new Date(E.getTime() + 30 * DAY),
      ...data
    }
  })
  created.subs.push(row)
  return row
}

async function payIn (userId, data = {}) {
  const row = await prisma.payIn.create({
    data: {
      userId,
      payInType: 'TERRITORY_BILLING',
      payInState: 'PAID',
      piconeros: 0n,
      moneroUri: URI,
      moneroSubaddressMajor: 2,
      moneroSubaddressMinor: 700_000 + seq++,
      ...data
    }
  })
  created.payIns.push(row.id)
  return row
}

async function job (name, { state = 'created', startafter, keepuntil } = {}) {
  const [row] = await prisma.$queryRaw`
    INSERT INTO pgboss.job (id, name, data, state, startafter, keepuntil, priority, retrylimit, retrydelay, retrybackoff)
    VALUES (gen_random_uuid(), 'territoryBilling', jsonb_build_object('subName', ${name}),
      ${state}::pgboss.job_state, ${startafter}::timestamptz,
      ${keepuntil ?? new Date(Math.max(startafter.getTime(), Date.now()) + 14 * DAY)}::timestamptz,
      1000, 3, 30, true)
    RETURNING id::text AS id, state::text AS state, startafter, keepuntil`
  return row
}

async function jobsFor (name) {
  return await prisma.$queryRaw`
    SELECT id::text, state::text AS state, startafter, keepuntil FROM pgboss.job
    WHERE name = 'territoryBilling' AND data->>'subName' = ${name}
    ORDER BY id`
}

beforeAll(async () => {
  await prisma.platformFeeConfig.upsert({ where: { id: 1 }, update: {}, create: { id: 1 } })
})

async function cleanup () {
  for (const row of created.subs) await deleteJobs(row.name)
  await prisma.feeObservation.deleteMany({ where: { payInId: { in: created.payIns } } })
  await prisma.sub.deleteMany({ where: { id: { in: created.subs.map(s => s.id) } } })
  await prisma.payIn.deleteMany({ where: { id: { in: created.payIns } } })
  await prisma.user.deleteMany({ where: { id: { in: created.users } } })
  created.subs.length = 0
  created.payIns.length = 0
  created.users.length = 0
  created.pids.length = 0
}

afterEach(cleanup)

afterAll(async () => {
  await cleanup()
  await prisma.$disconnect()
})

test('CLI rejects unsupported flags and --check --apply together', () => {
  expect(parseCliArgs([])).toEqual({ apply: false })
  expect(parseCliArgs(['--check'])).toEqual({ apply: false })
  expect(parseCliArgs(['--apply'])).toEqual({ apply: true })
  expect(() => parseCliArgs(['--check', '--apply'])).toThrow()
  expect(() => parseCliArgs(['--bogus'])).toThrow()
  expect(() => parseCliArgs(['--apply', 'extra'])).toThrow()
})

test('check reports overdue/needsSchedule anomalies without writes; apply repairs created work only', async () => {
  const u = await prisma.user.create({ data: { name: `${tag}u` } })
  created.users.push(u.id)

  const legacyDuePayIn = await payIn(u.id, { payInType: 'TERRITORY_UPDATE', createdAt: new Date(E.getTime() - 5 * DAY) })
  const legacyDue = await sub(u.id, {
    billingType: 'YEARLY',
    status: 'ACTIVE',
    billingStatus: 'PENDING_FEE',
    billPaidUntil: new Date(E.getTime() + 30 * DAY),
    billedLastAt: new Date(E.getTime() + 30 * DAY),
    billingPayInId: legacyDuePayIn.id
  })
  const staleJob = await job(legacyDue.name, { startafter: new Date(E.getTime() + 365 * DAY) })
  const activeOld = await job(legacyDue.name, { state: 'active', startafter: new Date(E.getTime() - 2 * DAY) })
  const retryOld = await job(legacyDue.name, { state: 'retry', startafter: new Date(E.getTime() - 1 * DAY) })

  const futureCheck = new Date(CHECK_NOW.getTime() + 5 * DAY)
  const futurePayIn = await payIn(u.id, { payInType: 'TERRITORY_BILLING', createdAt: new Date(CHECK_NOW.getTime() - DAY) })
  const futureRow = await sub(u.id, {
    status: 'GRACE',
    billingStatus: 'PENDING_FEE',
    billingType: 'MONTHLY',
    billPaidUntil: new Date(CHECK_NOW.getTime() - DAY),
    billingPayInId: futurePayIn.id,
    pendingBillingType: 'MONTHLY',
    pendingBillingExpiresAt: futureCheck
  })
  await prisma.feeObservation.create({
    data: {
      txHash: 'recon-full-' + randomBytes(8).toString('hex'),
      payInId: futurePayIn.id,
      feeType: 'TERRITORY_BILLING',
      recipientMajor: 2,
      recipientMinor: futurePayIn.moneroSubaddressMinor,
      piconeros: 1_000_000_000n,
      height: 500,
      state: 'DETECTED',
      walletReceipt: true
    }
  })

  const earlierCheck = new Date(CHECK_NOW.getTime() + 8 * DAY)
  const earlierPayIn = await payIn(u.id, { payInType: 'TERRITORY_BILLING', createdAt: new Date(CHECK_NOW.getTime() - DAY) })
  const earlierRow = await sub(u.id, {
    status: 'GRACE',
    billingStatus: 'PENDING_FEE',
    billPaidUntil: new Date(CHECK_NOW.getTime() - DAY),
    billingPayInId: earlierPayIn.id,
    pendingBillingType: 'MONTHLY',
    pendingBillingExpiresAt: earlierCheck
  })
  const earlierJob = await job(earlierRow.name, { startafter: new Date(earlierCheck.getTime() - DAY) })

  const paid = await sub(u.id, {
    status: 'ACTIVE',
    billingStatus: 'PAID',
    billingType: 'MONTHLY',
    billPaidUntil: new Date(CHECK_NOW.getTime() + 20 * DAY)
  })
  const paidJob = await job(paid.name, { startafter: new Date(CHECK_NOW.getTime() + 20 * DAY) })

  const createPayIn = await payIn(u.id, { payInType: 'TERRITORY_CREATE' })
  const createRow = await sub(u.id, {
    status: 'ACTIVE',
    billingStatus: 'PENDING_FEE',
    billingType: 'MONTHLY',
    billPaidUntil: new Date(CHECK_NOW.getTime() + 20 * DAY),
    billingPayInId: createPayIn.id
  })
  const createJob = await job(createRow.name, { startafter: new Date(E.getTime() + 10 * DAY) })

  const unarchivePayIn = await payIn(u.id, { payInType: 'TERRITORY_UNARCHIVE' })
  const unarchiveRow = await sub(u.id, {
    status: 'ACTIVE',
    billingStatus: 'PENDING_FEE',
    billingType: 'MONTHLY',
    billPaidUntil: null,
    billingPayInId: unarchivePayIn.id
  })
  const unarchiveJob = await job(unarchiveRow.name, { startafter: new Date(E.getTime() + 11 * DAY) })

  const names = [legacyDue.name, futureRow.name, earlierRow.name, paid.name, createRow.name, unarchiveRow.name]
  const before = {}
  for (const name of names) before[name] = await jobsFor(name)
  const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {})
  let check
  try {
    check = await reconcileTerritoryBilling(prisma, { apply: false, now: CHECK_NOW, batchSize: 2 })
  } finally {
    logSpy.mockRestore()
  }
  expect(check).toEqual({
    scanned: 3,
    rescheduled: 0,
    needsSchedule: 2,
    overdue: 1,
    coveredPending: 1,
    unverifiedQuote: 0
  })
  for (const name of names) expect(await jobsFor(name)).toEqual(before[name])

  const apply = await reconcileTerritoryBilling(prisma, { apply: true, now: CHECK_NOW, batchSize: 2 })
  expect(apply.rescheduled).toBe(2)
  expect(apply.overdue).toBe(1)
  expect(apply.coveredPending).toBe(1)

  const dueJobs = (await jobsFor(legacyDue.name)).filter(j => j.state === 'created')
  expect(dueJobs).toHaveLength(1)
  expect(dueJobs[0].startafter).toEqual(E)
  expect(dueJobs[0].keepuntil.getTime() - Date.now()).toBeGreaterThanOrEqual(14 * DAY - 2000)
  expect(dueJobs[0].id).not.toBe(staleJob.id)
  const legacyAll = await jobsFor(legacyDue.name)
  expect(legacyAll.find(j => j.id === activeOld.id)).toEqual(activeOld)
  expect(legacyAll.find(j => j.id === retryOld.id)).toEqual(retryOld)

  const futureJobs = await jobsFor(futureRow.name)
  expect(futureJobs).toHaveLength(1)
  expect(futureJobs[0].startafter).toEqual(futureCheck)

  expect(await jobsFor(earlierRow.name)).toEqual([earlierJob])
  expect(await jobsFor(paid.name)).toEqual([paidJob])
  expect(await jobsFor(createRow.name)).toEqual([createJob])
  expect(await jobsFor(unarchiveRow.name)).toEqual([unarchiveJob])

  const again = await reconcileTerritoryBilling(prisma, { apply: true, now: CHECK_NOW, batchSize: 2 })
  expect(again.rescheduled).toBe(0)
  expect(again.needsSchedule).toBe(0)
  expect(await jobsFor(futureRow.name)).toEqual(futureJobs)
  expect(await jobsFor(earlierRow.name)).toEqual([earlierJob])
})

test('check reports anomaly IDs and expected/observed times', async () => {
  const u = await prisma.user.create({ data: { name: `${tag}u${seq++}` } })
  created.users.push(u.id)
  const payInRow = await payIn(u.id, { payInType: 'TERRITORY_UPDATE', createdAt: new Date(E.getTime() - 5 * DAY) })
  const row = await sub(u.id, {
    billingType: 'YEARLY',
    billingPayInId: payInRow.id,
    billPaidUntil: new Date(E.getTime() + 30 * DAY)
  })
  const stale = await job(row.name, { startafter: new Date(E.getTime() + 365 * DAY) })
  const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {})
  let output
  try {
    await reconcileTerritoryBilling(prisma, { apply: false, now: CHECK_NOW })
  } finally {
    output = logSpy.mock.calls.map(args => args.map(String).join(' ')).join('\n')
    logSpy.mockRestore()
  }
  expect(output).toContain(`subId=${row.id}`)
  expect(output).toContain(`subName=${row.name}`)
  expect(output).toContain(`payInId=${payInRow.id}`)
  expect(output).toContain(E.toISOString())
  expect(output).toContain(new Date(stale.startafter).toISOString())
})

test('a concurrent settlement between page read and row lock makes apply a no-op with the paid schedule intact', async () => {
  const u = await prisma.user.create({ data: { name: `${tag}u${seq++}` } })
  created.users.push(u.id)
  const checkAt = new Date(E.getTime() + 30 * DAY)
  const invoice = await payIn(u.id, { payInType: 'TERRITORY_BILLING', createdAt: new Date(E.getTime() - DAY) })
  const row = await sub(u.id, {
    status: 'GRACE',
    billingStatus: 'PENDING_FEE',
    billPaidUntil: new Date(E.getTime() - DAY),
    billingPayInId: invoice.id,
    pendingBillingType: 'MONTHLY',
    pendingBillingExpiresAt: checkAt
  })
  const paidUntil = new Date(E.getTime() + 40 * DAY)
  let settled = false
  let paidJob
  const models = new Proxy(prisma, {
    get (target, prop) {
      if (prop === '$transaction') {
        return async (fn, options) => {
          const result = await target.$transaction(fn, options)
          if (!settled) {
            settled = true
            await prisma.sub.update({
              where: { name: row.name },
              data: {
                status: 'ACTIVE',
                billingStatus: 'PAID',
                billingType: 'MONTHLY',
                billPaidUntil: paidUntil,
                pendingBillingType: null,
                pendingBillingAutoRenew: null,
                pendingBillingExpiresAt: null,
                pendingBillingPreviousPayInId: null
              }
            })
            paidJob = await job(row.name, { startafter: paidUntil })
          }
          return result
        }
      }
      const value = target[prop]
      return typeof value === 'function' ? value.bind(target) : value
    }
  })
  const result = await reconcileTerritoryBilling(models, { apply: true, now: CHECK_NOW })
  expect(result.rescheduled).toBe(0)
  const after = await prisma.sub.findUnique({ where: { name: row.name } })
  expect(after).toMatchObject({ status: 'ACTIVE', billingStatus: 'PAID', billPaidUntil: paidUntil })
  const jobs = (await jobsFor(row.name)).filter(j => j.state === 'created')
  expect(jobs).toHaveLength(1)
  expect(jobs[0].id).toBe(paidJob.id)
  expect(jobs[0].startafter).toEqual(paidUntil)
})

test('coverage classifies a missing invoice as unverifiedQuote and leaves it untouched', async () => {
  const u = await prisma.user.create({ data: { name: `${tag}u${seq++}` } })
  created.users.push(u.id)
  const deadline = new Date(CHECK_NOW.getTime() + 2 * DAY)
  const row = await sub(u.id, {
    status: 'GRACE',
    billingStatus: 'PENDING_FEE',
    billingPayInId: null,
    pendingBillingType: 'MONTHLY',
    pendingBillingExpiresAt: deadline
  })
  const jobsBefore = await jobsFor(row.name)
  const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {})
  let result
  try {
    result = await reconcileTerritoryBilling(prisma, { apply: false, now: CHECK_NOW })
  } finally {
    logSpy.mockRestore()
  }
  expect(result.unverifiedQuote).toBeGreaterThanOrEqual(1)
  expect(await jobsFor(row.name)).toEqual(jobsBefore)
})

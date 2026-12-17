/* eslint-env jest */
import prisma from '@/api/models'
import { scheduleTerritoryBilling } from '@/api/payIn/lib/scheduleTerritoryBilling'
import { territoryBilling } from '@/worker/territory'
import { notifyTerritoryStatusChange } from '@/lib/webPush'
import { alert } from '@/lib/alert'

jest.mock('../../lib/webPush', () => ({
  notifyTerritoryStatusChange: jest.fn()
}))
jest.mock('../../lib/alert', () => ({
  alert: jest.fn()
}))

const DAY = 24 * 60 * 60 * 1000
const D = new Date('2026-11-14T12:00:00.000Z')
const R = new Date('2026-11-15T12:00:00.000Z')
const RG = new Date('2026-11-19T12:00:00.000Z')
const E = new Date('2026-11-20T12:00:00.000Z')
const tag = `tbs${Math.random().toString(36).slice(2, 8)}`
const created = { users: [], subs: [], payIns: [] }
let seq = 0

const nextName = () => `${tag}-${seq++}`

const waiting = (name) => prisma.$queryRaw`
  SELECT id::text, state, startafter, keepuntil FROM pgboss.job
  WHERE name = 'territoryBilling' AND state = 'created' AND data->>'subName' = ${name}
  ORDER BY startafter`

async function deleteJobs (name) {
  await prisma.$executeRaw`DELETE FROM pgboss.job WHERE name = 'territoryBilling' AND data->>'subName' = ${name}`
}

afterEach(() => {
  notifyTerritoryStatusChange.mockClear()
  alert.mockClear()
})

afterAll(async () => {
  for (const row of created.subs) await deleteJobs(row.name)
  await prisma.sub.deleteMany({ where: { id: { in: created.subs.map(s => s.id) } } })
  await prisma.payIn.deleteMany({ where: { id: { in: created.payIns } } })
  await prisma.user.deleteMany({ where: { id: { in: created.users } } })
  await prisma.$disconnect()
})

async function user () {
  const u = await prisma.user.create({ data: { name: `${tag}u${seq++}` } })
  created.users.push(u.id)
  return u
}

async function payIn (userId, { payInType = 'TERRITORY_BILLING', createdAt = R } = {}) {
  const p = await prisma.payIn.create({
    data: {
      userId,
      payInType,
      payInState: 'PAID',
      piconeros: 0n,
      createdAt
    }
  })
  created.payIns.push(p.id)
  return p
}

async function sub (userId, {
  name = nextName(),
  status = 'ACTIVE',
  billingStatus = 'PAID',
  billingType = 'MONTHLY',
  billPaidUntil = null,
  billedLastAt = R,
  billingAutoRenew = true,
  billingCost = 1,
  billingPayInId = null
} = {}) {
  const row = await prisma.sub.create({
    data: {
      name,
      userId,
      status,
      billingStatus,
      billingType,
      billPaidUntil,
      billedLastAt,
      billingAutoRenew,
      billingCost,
      billingPayInId,
      rankingType: 'WOT'
    }
  })
  created.subs.push(row)
  return row
}

async function seedJob (name, startafter, keepuntil = new Date(Math.max(startafter.getTime(), Date.now()) + 14 * DAY)) {
  const [job] = await prisma.$queryRaw`
    INSERT INTO pgboss.job (id, name, data, startafter, keepuntil, priority, retrylimit, retrydelay, retrybackoff)
    VALUES (gen_random_uuid(), 'territoryBilling', jsonb_build_object('subName', ${name}),
      ${startafter}::timestamptz, ${keepuntil}::timestamptz, 1000, 3, 30, true)
    RETURNING id::text AS id, startafter, keepuntil`
  return job
}

async function runWorker (row, { now, id = '00000000-0000-0000-0000-000000000000' } = {}) {
  await territoryBilling({
    id,
    data: { subName: row.name },
    boss: {},
    models: prisma,
    now
  })
}

test('an existing turf invoice replaces an old waiting check', async () => {
  const u = await user()
  for (const [billingType, billPaidUntil] of [
    ['YEARLY', new Date('2027-11-24T12:00:00.000Z')],
    ['ONCE', null]
  ]) {
    const p = await payIn(u.id, { payInType: 'TERRITORY_UPDATE', createdAt: R })
    const row = await sub(u.id, {
      billingType,
      billingStatus: 'PENDING_FEE',
      billPaidUntil,
      billedLastAt: D,
      billingPayInId: p.id
    })
    await seedJob(row.name, new Date('2027-06-01T12:00:00.000Z'))
    const startedAt = new Date()
    await scheduleTerritoryBilling(prisma, row)
    const jobs = await waiting(row.name)
    expect(jobs).toHaveLength(1)
    expect(jobs[0].startafter).toEqual(E)
    expect(jobs[0].keepuntil.getTime() - Math.max(E.getTime(), startedAt.getTime())).toBeGreaterThanOrEqual(14 * DAY - 1000)
  }

  for (const payInType of ['TERRITORY_CREATE', 'TERRITORY_UNARCHIVE']) {
    const p = await payIn(u.id, { payInType, createdAt: R })
    const billPaidUntil = new Date('2026-12-14T12:00:00.000Z')
    const row = await sub(u.id, {
      billingStatus: 'PENDING_FEE',
      billPaidUntil,
      billingPayInId: p.id
    })
    await scheduleTerritoryBilling(prisma, row)
    const jobs = await waiting(row.name)
    expect(jobs).toHaveLength(1)
    expect(jobs[0].startafter).toEqual(billPaidUntil)
  }

  for (const payInType of ['TERRITORY_CREATE', 'TERRITORY_UNARCHIVE']) {
    const p = await payIn(u.id, { payInType, createdAt: R })
    const row = await sub(u.id, {
      billingStatus: 'PENDING_FEE',
      billPaidUntil: null,
      billingPayInId: p.id
    })
    await scheduleTerritoryBilling(prisma, row)
    const jobs = await waiting(row.name)
    expect(jobs).toHaveLength(1)
    expect(jobs[0].startafter).toEqual(new Date(E.getTime() + 5 * 60 * 1000))
  }
})

test('a legacy pending invoice with no resolvable payIn has a safe fallback', async () => {
  const u = await user()
  const dated = await sub(u.id, {
    billingStatus: 'PENDING_FEE',
    billPaidUntil: E,
    billedLastAt: D,
    billingPayInId: null
  })
  await seedJob(dated.name, new Date('2027-01-01T12:00:00.000Z'))
  await scheduleTerritoryBilling(prisma, dated)
  let jobs = await waiting(dated.name)
  expect(jobs).toHaveLength(1)
  expect(jobs[0].startafter).toEqual(E)
  await runWorker(dated, { now: E })
  const after = await prisma.sub.findUnique({ where: { name: dated.name } })
  expect(after).toMatchObject({ status: 'STOPPED', billingStatus: 'LAPSED' })
  expect(await waiting(dated.name)).toHaveLength(0)

  const undatedNow = new Date('2026-12-17T12:00:00.000Z')
  const undated = await sub(u.id, {
    billingStatus: 'PENDING_FEE',
    billPaidUntil: null,
    billedLastAt: D,
    billingPayInId: null
  })
  await runWorker(undated, { now: undatedNow })
  jobs = await waiting(undated.name)
  expect(jobs).toHaveLength(1)
  expect(jobs[0].startafter).toEqual(new Date(undatedNow.getTime() + DAY))
  const unchanged = await prisma.sub.findUnique({ where: { name: undated.name } })
  expect(unchanged).toMatchObject({ status: 'ACTIVE', billingStatus: 'PENDING_FEE' })
  expect(alert).toHaveBeenCalledTimes(1)
  expect(alert.mock.calls[0][3]?.dedupeKey).toContain(undated.name)
})

test('pending renewal stops at its billing deadline', async () => {
  const u = await user()
  const p = await payIn(u.id, { payInType: 'TERRITORY_BILLING', createdAt: R })
  const row = await sub(u.id, {
    status: 'ACTIVE',
    billingStatus: 'PENDING_FEE',
    billingType: 'MONTHLY',
    billPaidUntil: new Date('2026-12-14T12:00:00.000Z'),
    billedLastAt: D,
    billingPayInId: p.id
  })
  await scheduleTerritoryBilling(prisma, row)
  let jobs = await waiting(row.name)
  await prisma.$executeRaw`UPDATE pgboss.job SET state = 'active' WHERE id = ${jobs[0].id}::uuid`
  await runWorker(row, { now: new Date(RG.getTime() - 1), id: jobs[0].id })
  jobs = await waiting(row.name)
  expect(jobs).toHaveLength(1)
  expect(jobs[0].startafter).toEqual(RG)
  const stillPending = await prisma.sub.findUnique({ where: { name: row.name } })
  expect(stillPending).toMatchObject({ status: 'ACTIVE', billingStatus: 'PENDING_FEE' })

  const earlyJobId = jobs[0].id
  await runWorker(row, { now: new Date(RG.getTime() - 1) })
  jobs = await waiting(row.name)
  expect(jobs).toHaveLength(1)
  expect(jobs[0].id).toBe(earlyJobId)
  expect(jobs[0].startafter).toEqual(RG)

  await prisma.$executeRaw`UPDATE pgboss.job SET state = 'active' WHERE id = ${jobs[0].id}::uuid`
  await runWorker(row, { now: RG, id: jobs[0].id })
  const lapsed = await prisma.sub.findUnique({ where: { name: row.name } })
  expect(lapsed).toMatchObject({ status: 'STOPPED', billingStatus: 'LAPSED' })
  expect(notifyTerritoryStatusChange).toHaveBeenCalledTimes(1)
  expect(await waiting(row.name)).toHaveLength(0)

  await runWorker(row, { now: new Date(RG.getTime() + DAY), id: jobs[0].id })
  const again = await prisma.sub.findUnique({ where: { name: row.name } })
  expect(again).toEqual(lapsed)
  expect(notifyTerritoryStatusChange).toHaveBeenCalledTimes(1)
  expect(await waiting(row.name)).toHaveLength(0)
})

test('a paid run preserves an earlier viable check and replaces an invalid one', async () => {
  const u = await user()
  const now = new Date('2026-12-17T12:00:00.000Z')
  const billPaidUntil = new Date('2026-12-27T12:00:00.000Z')
  const row = await sub(u.id, {
    billPaidUntil,
    billingStatus: 'PAID'
  })
  const earlier = await seedJob(row.name, new Date('2026-12-20T12:00:00.000Z'))
  await runWorker(row, { now })
  let jobs = await waiting(row.name)
  expect(jobs).toHaveLength(1)
  expect(jobs[0].id).toBe(earlier.id)
  expect(jobs[0].startafter).toEqual(new Date('2026-12-20T12:00:00.000Z'))

  await prisma.$executeRaw`UPDATE pgboss.job SET keepuntil = startafter - interval '1 day' WHERE id = ${earlier.id}::uuid`
  await runWorker(row, { now })
  jobs = await waiting(row.name)
  expect(jobs).toHaveLength(1)
  expect(jobs[0].id).not.toBe(earlier.id)
  expect(jobs[0].startafter).toEqual(billPaidUntil)
})

test('a paid worker check races a legacy pending update without duplicating work', async () => {
  const u = await user()
  const now = new Date(RG.getTime() - 1)
  const billPaidUntil = new Date('2026-12-27T12:00:00.000Z')
  const row = await sub(u.id, {
    billPaidUntil,
    billingStatus: 'PAID'
  })
  const p = await payIn(u.id, { payInType: 'TERRITORY_BILLING', createdAt: R })
  let started
  const release = new Promise(resolve => { started = resolve })
  let proceed
  const gate = new Promise(resolve => { proceed = resolve })
  const updating = prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT name FROM "Sub" WHERE name = ${row.name} FOR UPDATE`
    const updated = await tx.sub.update({
      where: { name: row.name },
      data: {
        status: 'ACTIVE',
        billingStatus: 'PENDING_FEE',
        billingPayInId: p.id,
        billPaidUntil: new Date('2026-12-14T12:00:00.000Z'),
        billedLastAt: D
      }
    })
    await scheduleTerritoryBilling(tx, updated)
    started()
    await gate
  })
  await release
  const running = runWorker(row, { now })
  proceed()
  await Promise.all([updating, running])
  const jobs = await waiting(row.name)
  expect(jobs).toHaveLength(1)
  expect(jobs[0].startafter).toEqual(RG)
})

test('terminal stopped and restored grace rows schedule no successor', async () => {
  const u = await user()
  const now = new Date('2026-12-17T12:00:00.000Z')
  const stopped = await sub(u.id, {
    status: 'STOPPED',
    billingStatus: 'PAID',
    billPaidUntil: new Date('2026-12-27T12:00:00.000Z')
  })
  await seedJob(stopped.name, new Date('2026-12-27T12:00:00.000Z'))
  await runWorker(stopped, { now })
  expect(await waiting(stopped.name)).toHaveLength(0)
  expect(await prisma.sub.findUnique({ where: { name: stopped.name } })).toMatchObject({ status: 'STOPPED', billingStatus: 'PAID' })

  const oldUntil = new Date('2026-11-17T12:00:00.000Z')
  const grace = await sub(u.id, {
    status: 'GRACE',
    billingStatus: 'PAID',
    billPaidUntil: oldUntil,
    billingAutoRenew: true
  })
  await seedJob(grace.name, new Date('2026-11-22T12:00:00.000Z'))
  await runWorker(grace, { now: new Date(oldUntil.getTime() + 5 * DAY + 1) })
  const archived = await prisma.sub.findUnique({ where: { name: grace.name } })
  expect(archived).toMatchObject({ status: 'STOPPED', billingStatus: 'PAID' })
  expect(await waiting(grace.name)).toHaveLength(0)
})

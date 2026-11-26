/* eslint-env jest */
import prisma from '@/api/models'
import { scheduleTerritoryBilling } from '@/api/payIn/lib/scheduleTerritoryBilling'
import { territoryBilling } from '@/worker/territory'

const DAY = 24 * 60 * 60 * 1000
const name = `tbs${Math.random().toString(36).slice(2, 8)}`

const waiting = () => prisma.$queryRaw`
  SELECT id::text, startafter, keepuntil FROM pgboss.job
  WHERE name = 'territoryBilling' AND state = 'created' AND data->>'subName' = ${name}`

afterAll(async () => {
  await prisma.$executeRaw`DELETE FROM pgboss.job WHERE name = 'territoryBilling' AND data->>'subName' = ${name}`
  await prisma.$disconnect()
})

test('a sub keeps one waiting billing job, kept past its start', async () => {
  await scheduleTerritoryBilling(prisma, { name, billPaidUntil: new Date(Date.now() + 2 * DAY) })
  const billPaidUntil = new Date(Date.now() + 365 * DAY)
  await scheduleTerritoryBilling(prisma, { name, billPaidUntil })
  const jobs = await waiting()
  expect(jobs).toHaveLength(1)
  expect(jobs[0].startafter).toEqual(billPaidUntil)
  expect(jobs[0].keepuntil > jobs[0].startafter).toBe(true)
})

test('an unpaid fee with no paid-until date is checked after its request\'s grace window', async () => {
  const createdAt = new Date(Date.now() - 2 * DAY)
  // the payIn lookup is stubbed; job writes go to the real queue
  const tx = { payIn: { findUnique: async () => ({ createdAt }) }, $executeRaw: prisma.$executeRaw.bind(prisma) }
  const sub = { name, billPaidUntil: null, billingStatus: 'PENDING_FEE', billingPayInId: 1 }
  await scheduleTerritoryBilling(tx, sub)
  const [first] = await waiting()
  await scheduleTerritoryBilling(tx, sub)
  const [again] = await waiting()
  expect(again.startafter).toEqual(first.startafter)
  expect(first.startafter > new Date(createdAt.getTime() + 5 * DAY)).toBe(true)
  expect(first.startafter < new Date(createdAt.getTime() + 6 * DAY)).toBe(true)
})

test('a run requeues unless another live billing job is waiting for the sub', async () => {
  await scheduleTerritoryBilling(prisma, { name, billPaidUntil: new Date(Date.now() + 3 * DAY) })
  const [{ id }] = await waiting()
  const sends = []
  const boss = { send: async (...args) => sends.push(args) }
  const sub = { name, billingType: 'MONTHLY', billingStatus: 'PAID', billPaidUntil: new Date(Date.now() + 10 * DAY) }
  const models = { sub: { findUnique: async () => sub }, $queryRaw: prisma.$queryRaw.bind(prisma) }
  const otherRun = { id: '00000000-0000-0000-0000-000000000000', data: { subName: name }, boss, models }
  await territoryBilling(otherRun)
  expect(sends).toHaveLength(0)
  // a waiting job pg-boss would drop before its start doesn't count
  await prisma.$executeRaw`UPDATE pgboss.job SET keepuntil = startafter - interval '1 day' WHERE id = ${id}::uuid`
  await territoryBilling(otherRun)
  expect(sends).toHaveLength(1)
})

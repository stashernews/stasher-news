/* eslint-env jest */
import { randomBytes } from 'node:crypto'
import { PrismaClient } from '@prisma/client'
import resolver from '@/api/resolvers/sub'
import { validateSchema, linkSchema } from '@/lib/validate'
import { moneroUriAddress, moneroUriAmountPiconeros } from '@/lib/format'
import { TERRITORY_PERIOD_COST } from '@/lib/constants'
import { datePivot } from '@/lib/time'
import { nextBilling, nextBillingWithGrace, territoryBillingProposalDeadline } from '@/lib/territory'
import { applyObservedTerritoryBilling } from '@/api/payIn/lib/territoryBillingState'
import { getInitial as getUpdateInitial, onBegin as updateOnBegin } from '@/api/payIn/types/territoryUpdate'
import { onBegin as unarchiveOnBegin } from '@/api/payIn/types/territoryUnarchive'

jest.mock('../../lib/lexical/server/html', () => ({
  __esModule: true,
  lexicalHTMLGenerator: () => ({ html: '', text: '' })
}))
jest.mock('../../api/monero/feePool', () => ({
  __esModule: true,
  ...jest.requireActual('../../api/monero/feePool'),
  resolvePlatformFeeRecipient: jest.fn(models => require('../../test/helpers/platformFeeRecipient').testPlatformFeeRecipient(models))
}))
jest.mock('../../api/monero/lwsClient', () => ({
  __esModule: true,
  lwsClient: { addWebhook: jest.fn(async () => ({ event_id: 'test-fee-hook' })) }
}))
jest.mock('../../api/payIn/types', () => {
  const territoryBilling = jest.requireActual('../../api/payIn/types/territoryBilling')
  const territoryUpdate = jest.requireActual('../../api/payIn/types/territoryUpdate')
  return { __esModule: true, default: { TERRITORY_BILLING: territoryBilling, TERRITORY_UPDATE: territoryUpdate } }
})

process.env.MONERO_NETWORK = 'stagenet'

const prisma = new PrismaClient()
const DAY = 24 * 60 * 60 * 1000
const ADDR = '5' + 'F'.repeat(94)
const URI = (xmr = '0.001') => `monero:${ADDR}?tx_amount=${xmr}`
const tag = `tbill${Math.random().toString(36).slice(2, 8)}`
let seq = 0
const created = { users: [], subs: [], accounts: [] }

const nextName = () => `${tag}_${seq++}`
const txHash = () => 'tb' + randomBytes(31).toString('hex')

async function deleteJobs (name) {
  await prisma.$executeRaw`DELETE FROM pgboss.job WHERE name = 'territoryBilling' AND data->>'subName' = ${name}`
}

async function waiting (name) {
  return await prisma.$queryRaw`
    SELECT id::text, startafter, keepuntil FROM pgboss.job
    WHERE name = 'territoryBilling' AND state = 'created' AND data->>'subName' = ${name}
    ORDER BY startafter`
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
      postTypes: ['LINK'],
      desc: 'old description',
      status: 'ACTIVE',
      billingStatus: 'PAID',
      billingType: 'MONTHLY',
      billingCost: 1,
      billingAutoRenew: true,
      billedLastAt: new Date(),
      billPaidUntil: datePivot(new Date(), { days: 10 }),
      ...data
    }
  })
  created.subs.push(row)
  return row
}

async function priorPayIn (userId, name = null) {
  return await prisma.payIn.create({
    data: {
      userId,
      payInType: 'TERRITORY_BILLING',
      payInState: 'PAID',
      piconeros: 0n,
      moneroUri: URI('0.001'),
      moneroSubaddressMajor: 2,
      moneroSubaddressMinor: 800_000 + seq++,
      ...(name && { subPayIn: { create: [{ subName: name }] } })
    }
  })
}

async function verifiedReceipt (invoice, piconeros) {
  return await prisma.feeObservation.create({
    data: {
      txHash: txHash(),
      paymentId: invoice.moneroPaymentId,
      payInId: invoice.id,
      feeType: invoice.payInType,
      recipientMajor: 0,
      recipientMinor: 0,
      piconeros,
      height: 500,
      confirmations: 1,
      state: 'DETECTED',
      walletReceipt: true
    }
  })
}

async function receiptFor (invoice) {
  const quote = moneroUriAmountPiconeros(invoice.moneroUri)
  return await verifiedReceipt(invoice, quote)
}

const updateArgs = (name, billingType, overrides = {}) => ({
  oldName: name,
  name,
  desc: 'new description',
  postTypes: ['LINK'],
  postsPiconerosFilter: 0,
  postPremiumPiconeros: 0,
  commentPremiumPiconeros: 0,
  billingType,
  billingAutoRenew: false,
  nsfw: false,
  ...overrides
})

beforeAll(async () => {
  await prisma.platformFeeConfig.upsert({ where: { id: 1 }, update: {}, create: { id: 1 } })
})

afterAll(async () => {
  for (const row of created.subs) await deleteJobs(row.name)
  const userIds = created.users
  const payIns = await prisma.payIn.findMany({ where: { userId: { in: userIds } }, select: { id: true } })
  const payInIds = payIns.map(p => p.id)
  await prisma.feeObservation.deleteMany({ where: { payInId: { in: payInIds } } })
  await prisma.territoryTransfer.deleteMany({ where: { subName: { in: created.subs.map(s => s.name) } } })
  await prisma.sub.deleteMany({ where: { id: { in: created.subs.map(s => s.id) } } })
  await prisma.subFeePidMap.deleteMany({ where: { subName: { in: created.subs.map(s => s.name) } } })
  await prisma.payIn.deleteMany({ where: { id: { in: payInIds } } })
  await prisma.moneroAccount.deleteMany({ where: { id: { in: created.accounts } } })
  await prisma.user.deleteMany({ where: { id: { in: userIds } } })
  await prisma.$disconnect()
})

describe('renewal preserves the original paid boundary', () => {
  test('paySub records a proposal on GRACE and re-entry reuses the same invoice and quote', async () => {
    const u = await user()
    const [{ now }] = await prisma.$queryRaw`SELECT now() AS now`
    const D = new Date(now.getTime() - DAY)
    const row = await sub(u.id, {
      status: 'GRACE',
      billingStatus: 'PAID',
      billingType: 'MONTHLY',
      billPaidUntil: D,
      billedLastAt: D,
      billingAutoRenew: true,
      billingCost: 1
    })
    const payInCount = await prisma.payIn.count()
    const res = await resolver.Mutation.paySub(null, { name: row.name }, { me: { id: u.id }, models: prisma })
    const invoice = await prisma.payIn.findUnique({ where: { id: res.id } })
    expect(invoice.payInType).toBe('TERRITORY_BILLING')
    expect(moneroUriAddress(invoice.moneroUri)).toBeTruthy()
    expect(moneroUriAmountPiconeros(invoice.moneroUri)).toBeGreaterThan(0n)
    expect(await prisma.payIn.count()).toBe(payInCount + 1)
    const after = await prisma.sub.findUnique({ where: { name: row.name } })
    const deadline = nextBillingWithGrace({ billPaidUntil: D })
    expect(after).toMatchObject({
      status: 'GRACE',
      billingStatus: 'PENDING_FEE',
      billPaidUntil: D,
      billingType: 'MONTHLY',
      billingAutoRenew: true,
      billingCost: 1,
      billingPayInId: invoice.id,
      pendingBillingType: 'MONTHLY',
      pendingBillingAutoRenew: null,
      pendingBillingExpiresAt: deadline
    })
    let jobs = await waiting(row.name)
    expect(jobs).toHaveLength(1)
    expect(jobs[0].startafter).toEqual(deadline)
    const jobId = jobs[0].id

    const second = await resolver.Mutation.paySub(null, { name: row.name }, { me: { id: u.id }, models: prisma })
    expect(second.id).toBe(invoice.id)
    expect(await prisma.payIn.count()).toBe(payInCount + 1)
    jobs = await waiting(row.name)
    expect(jobs).toHaveLength(1)
    expect(jobs[0].id).toBe(jobId)
    expect(moneroUriAddress(second.moneroUri)).toBe(moneroUriAddress(invoice.moneroUri))

    const quote = moneroUriAmountPiconeros(invoice.moneroUri)
    const partial = (quote * 4n) / 10n
    await verifiedReceipt(invoice, partial)
    const topUp = await resolver.Mutation.paySub(null, { name: row.name }, { me: { id: u.id }, models: prisma })
    expect(topUp.id).toBe(invoice.id)
    expect(moneroUriAddress(topUp.moneroUri)).toBe(moneroUriAddress(invoice.moneroUri))
    expect(moneroUriAmountPiconeros(topUp.moneroUri)).toBe(quote - partial)
    expect(topUp.receivedPiconeros).toBe(partial)
    expect(topUp.expectedPiconeros).toBe(quote)
    expect((await prisma.payIn.findUnique({ where: { id: invoice.id } })).moneroUri).toBe(invoice.moneroUri)
    expect((await prisma.sub.findUnique({ where: { name: row.name } })).pendingBillingExpiresAt).toEqual(deadline)
    expect(await prisma.payIn.count()).toBe(payInCount + 1)
    jobs = await waiting(row.name)
    expect(jobs).toHaveLength(1)
    expect(jobs[0].id).toBe(jobId)

    const stranger = await user()
    await expect(resolver.Mutation.paySub(null, { name: row.name }, { me: { id: stranger.id }, models: prisma }))
      .rejects.toThrow('you do not own this sub')
  })
})

describe('restart remains archived until settlement', () => {
  test('STOPPED/LAPSED stays archived and unpostable until the verified fee settles it', async () => {
    const u = await user()
    const oldPaidUntil = datePivot(new Date(), { days: -30 })
    const oldLast = datePivot(new Date(), { days: -40 })
    const row = await sub(u.id, {
      status: 'STOPPED',
      billingStatus: 'LAPSED',
      billingType: 'MONTHLY',
      billPaidUntil: oldPaidUntil,
      billedLastAt: oldLast,
      billingAutoRenew: false,
      billingCost: 1
    })
    const res = await resolver.Mutation.paySub(null, { name: row.name }, { me: { id: u.id }, models: prisma })
    const invoice = await prisma.payIn.findUnique({ where: { id: res.id } })
    const deadline = new Date(invoice.createdAt.getTime() + 5 * DAY)
    const after = await prisma.sub.findUnique({ where: { name: row.name } })
    expect(after).toMatchObject({
      status: 'STOPPED',
      billingStatus: 'PENDING_FEE',
      billPaidUntil: oldPaidUntil,
      billedLastAt: oldLast,
      billingType: 'MONTHLY',
      billingAutoRenew: false,
      billingCost: 1,
      billingPayInId: invoice.id,
      pendingBillingType: 'MONTHLY',
      pendingBillingAutoRenew: null,
      pendingBillingExpiresAt: deadline,
      pendingBillingPreviousPayInId: null
    })
    const jobs = await waiting(row.name)
    expect(jobs).toHaveLength(1)
    expect(jobs[0].startafter).toEqual(deadline)

    await expect(resolver.Mutation.unarchiveTerritory(null, {
      name: row.name,
      desc: 'old description',
      postTypes: ['LINK'],
      billingType: 'MONTHLY',
      billingAutoRenew: false,
      nsfw: false
    }, { me: { id: u.id }, models: prisma })).rejects.toThrow('finish the pending turf payment first')
    expect((await prisma.sub.findUnique({ where: { name: row.name } })).userId).toBe(u.id)

    const secondUser = await user()
    const foreignPayIn = await prisma.payIn.create({
      data: { userId: secondUser.id, payInType: 'TERRITORY_UNARCHIVE', payInState: 'PAID', piconeros: 0n, moneroUri: URI('0.02') }
    })
    await expect(unarchiveOnBegin(prisma, foreignPayIn.id, {
      name: row.name,
      billingType: 'MONTHLY',
      uploadIds: [],
      desc: 'old description',
      postTypes: ['LINK']
    })).rejects.toThrow('finish the pending turf payment first')
    const unchanged = await prisma.sub.findUnique({ where: { name: row.name } })
    expect(unchanged.userId).toBe(u.id)
    expect(await prisma.territoryTransfer.count({ where: { subName: row.name } })).toBe(0)

    const anon = await resolver.Query.activeSubs(null, {}, { models: prisma, me: null })
    const ownerList = await resolver.Query.activeSubs(null, {}, { models: prisma, me: { id: u.id }, userLoader: { load: async () => ({ nsfwMode: false }) } })
    expect(anon.map(s => s.name)).not.toContain(row.name)
    expect(ownerList.map(s => s.name)).not.toContain(row.name)
    const byName = await resolver.Query.sub(null, { name: row.name }, { models: prisma, me: { id: u.id } })
    expect(byName.name).toBe(row.name)
    await expect(validateSchema(linkSchema, { title: 'My test post', url: 'https://example.com', subNames: [row.name] }, { models: prisma, me: { id: u.id } }))
      .rejects.toThrow(`territory ${row.name} is not active`)

    await receiptFor(invoice)
    expect(await applyObservedTerritoryBilling(prisma, invoice)).toBe(true)
    const settled = await prisma.sub.findUnique({ where: { name: row.name } })
    expect(settled).toMatchObject({
      status: 'ACTIVE',
      billingStatus: 'PAID',
      billingType: 'MONTHLY',
      billedLastAt: invoice.createdAt,
      billPaidUntil: nextBilling(invoice.createdAt, 'MONTHLY'),
      billingCost: TERRITORY_PERIOD_COST('MONTHLY'),
      pendingBillingExpiresAt: null
    })
    const listed = await resolver.Query.activeSubs(null, {}, { models: prisma, me: null })
    expect(listed.map(s => s.name)).toContain(row.name)
    await expect(validateSchema(linkSchema, { title: 'My test post', url: 'https://example.com', subNames: [row.name] }, { models: prisma, me: { id: u.id } }))
      .resolves.toBeTruthy()
  })

  test('a recurring PENDING_FEE row with no billingPayInId normalizes to STOPPED restart on paySub', async () => {
    const u = await user()
    const oldUntil = datePivot(new Date(), { days: -10 })
    const row = await sub(u.id, {
      status: 'ACTIVE',
      billingStatus: 'PENDING_FEE',
      billingType: 'MONTHLY',
      billPaidUntil: oldUntil,
      billedLastAt: oldUntil,
      billingAutoRenew: true,
      billingCost: 1
    })
    const res = await resolver.Mutation.paySub(null, { name: row.name }, { me: { id: u.id }, models: prisma })
    const invoice = await prisma.payIn.findUnique({ where: { id: res.id } })
    const deadline = new Date(invoice.createdAt.getTime() + 5 * DAY)
    const normalized = await prisma.sub.findUnique({ where: { name: row.name } })
    expect(normalized).toMatchObject({
      status: 'STOPPED',
      billingStatus: 'PENDING_FEE',
      billingType: 'MONTHLY',
      billPaidUntil: oldUntil,
      billingAutoRenew: true,
      billingPayInId: invoice.id,
      pendingBillingExpiresAt: deadline,
      pendingBillingPreviousPayInId: null
    })
    expect(normalized.statusUpdatedAt).not.toBeNull()
    await receiptFor(invoice)
    expect(await applyObservedTerritoryBilling(prisma, invoice)).toBe(true)
    const settled = await prisma.sub.findUnique({ where: { name: row.name } })
    expect(settled).toMatchObject({
      status: 'ACTIVE',
      billingStatus: 'PAID',
      billedLastAt: invoice.createdAt,
      billPaidUntil: nextBilling(invoice.createdAt, 'MONTHLY'),
      pendingBillingExpiresAt: null
    })
  })
})

describe('upgrading prepares a proposal without changing the current plan', () => {
  test.each([
    ['YEARLY', false],
    ['ONCE', true]
  ])('upsertSub to %s keeps the old plan fields and blocks overlapping edits and transfers', async (targetType, targetAuto) => {
    const u = await user()
    const oldUntil = datePivot(new Date(), { days: 9 })
    const prior = await priorPayIn(u.id)
    const row = await sub(u.id, {
      billingType: 'MONTHLY',
      billingStatus: 'PAID',
      status: 'ACTIVE',
      billPaidUntil: oldUntil,
      billedLastAt: oldUntil,
      billingAutoRenew: true,
      billingCost: 1,
      billingPayInId: prior.id
    })
    const result = await resolver.Mutation.upsertSub(null, updateArgs(row.name, targetType, {
      billingAutoRenew: targetAuto,
      desc: `upgrade-${targetType}`
    }), { me: { id: u.id }, models: prisma })
    const invoice = await prisma.payIn.findUnique({ where: { id: result.id } })
    const after = await prisma.sub.findUnique({ where: { name: row.name } })
    const deadline = territoryBillingProposalDeadline({ status: 'ACTIVE', billPaidUntil: oldUntil }, invoice.createdAt)
    expect(after).toMatchObject({
      status: 'ACTIVE',
      billingStatus: 'PENDING_FEE',
      billingType: 'MONTHLY',
      billPaidUntil: oldUntil,
      billedLastAt: oldUntil,
      billingAutoRenew: true,
      billingCost: 1,
      billingPayInId: invoice.id,
      desc: `upgrade-${targetType}`,
      pendingBillingType: targetType,
      pendingBillingAutoRenew: targetType === 'ONCE' ? false : targetAuto,
      pendingBillingExpiresAt: deadline,
      pendingBillingPreviousPayInId: prior.id
    })
    const jobs = await waiting(row.name)
    expect(jobs).toHaveLength(1)
    expect(jobs[0].startafter).toEqual(deadline)

    const reentry = await resolver.Mutation.paySub(null, { name: row.name }, { me: { id: u.id }, models: prisma })
    expect(reentry.id).toBe(invoice.id)
    expect(moneroUriAddress(reentry.moneroUri)).toBe(moneroUriAddress(invoice.moneroUri))
    expect(moneroUriAmountPiconeros(reentry.moneroUri)).toBe(moneroUriAmountPiconeros(invoice.moneroUri))
    expect(await waiting(row.name)).toHaveLength(1)

    await expect(resolver.Mutation.upsertSub(null, updateArgs(row.name, 'MONTHLY', { desc: 'overlap edit' }), { me: { id: u.id }, models: prisma }))
      .rejects.toThrow('finish the pending turf payment first')
    const other = await user()
    await expect(resolver.Mutation.transferTerritory(null, { subName: row.name, userName: other.name }, { me: { id: u.id }, models: prisma }))
      .rejects.toThrow('finish the pending turf payment first')
    const unchanged = await prisma.sub.findUnique({ where: { name: row.name } })
    expect(unchanged).toMatchObject({
      userId: u.id,
      billingPayInId: invoice.id,
      billPaidUntil: oldUntil,
      desc: `upgrade-${targetType}`,
      billingStatus: 'PENDING_FEE'
    })
    expect(unchanged.pendingBillingExpiresAt).toEqual(deadline)
    expect(await waiting(row.name)).toHaveLength(1)
  })

  test('two captured old writes leave one current invoice link and one created check', async () => {
    const u = await user()
    const row = await sub(u.id, {
      billingType: 'MONTHLY',
      billingStatus: 'PAID',
      billPaidUntil: datePivot(new Date(), { days: 9 }),
      billingAutoRenew: true
    })
    const results = await Promise.allSettled([
      resolver.Mutation.upsertSub(null, updateArgs(row.name, 'YEARLY', { desc: 'race one' }), { me: { id: u.id }, models: prisma }),
      resolver.Mutation.upsertSub(null, updateArgs(row.name, 'YEARLY', { desc: 'race two' }), { me: { id: u.id }, models: prisma })
    ])
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1)
    expect(results.filter(r => r.status === 'rejected')).toHaveLength(1)
    const winner = results.find(r => r.status === 'fulfilled').value
    const after = await prisma.sub.findUnique({ where: { name: row.name } })
    expect(after.billingPayInId).toBe(winner.id)
    expect(await prisma.subPayIn.count({ where: { subName: row.name } })).toBe(1)
    expect(await waiting(row.name)).toHaveLength(1)
  })

  test('a quote inconsistent with the now-current plan cannot change the row', async () => {
    const u = await user()
    const oldUntil = datePivot(new Date(), { days: 9 })
    const prior = await priorPayIn(u.id)
    const row = await sub(u.id, {
      billingType: 'MONTHLY',
      billingStatus: 'PAID',
      billPaidUntil: oldUntil,
      billedLastAt: oldUntil,
      billingPayInId: prior.id
    })
    const prospect = await getUpdateInitial(prisma, { oldName: row.name, billingType: 'YEARLY', uploadIds: [] }, { me: { id: u.id } })
    await prisma.sub.update({ where: { name: row.name }, data: { billingType: 'YEARLY' } })
    const payIn = await prisma.payIn.create({
      data: {
        userId: u.id,
        payInType: 'TERRITORY_UPDATE',
        payInState: 'PAID',
        piconeros: 0n,
        moneroUri: prospect.moneroUri,
        moneroPaymentId: prospect.moneroPaymentId
      }
    })
    await expect(updateOnBegin(prisma, payIn.id, {
      oldName: row.name,
      name: row.name,
      billingType: 'YEARLY',
      uploadIds: [],
      desc: 'must not save',
      postTypes: ['LINK'],
      postsPiconerosFilter: 0n,
      postPremiumPiconeros: 0n,
      commentPremiumPiconeros: 0n,
      billingAutoRenew: true,
      nsfw: false
    })).rejects.toThrow()
    const unchanged = await prisma.sub.findUnique({ where: { name: row.name } })
    expect(unchanged).toMatchObject({
      billingType: 'YEARLY',
      billingStatus: 'PAID',
      billPaidUntil: oldUntil,
      billingPayInId: prior.id,
      desc: 'old description',
      pendingBillingExpiresAt: null
    })
  })

  test('a billed switch at or beyond the original grace boundary is rejected', async () => {
    const u = await user()
    const expired = await sub(u.id, {
      status: 'GRACE',
      billingStatus: 'PAID',
      billingType: 'MONTHLY',
      billPaidUntil: datePivot(new Date(), { days: -6 }),
      billedLastAt: datePivot(new Date(), { days: -36 }),
      billingAutoRenew: true
    })
    const payInCount = await prisma.payIn.count()
    await expect(resolver.Mutation.upsertSub(null, updateArgs(expired.name, 'YEARLY'), { me: { id: u.id }, models: prisma }))
      .rejects.toThrow('turf coverage has expired')
    expect(await prisma.payIn.count()).toBe(payInCount)
    expect(await prisma.sub.findUnique({ where: { name: expired.name } })).toMatchObject({
      status: 'GRACE',
      billingStatus: 'PAID',
      billingType: 'MONTHLY',
      billingPayInId: null,
      desc: 'old description',
      pendingBillingExpiresAt: null
    })

    const stale = await sub(u.id, {
      status: 'ACTIVE',
      billingStatus: 'PAID',
      billingType: 'MONTHLY',
      billPaidUntil: datePivot(new Date(), { days: 9 }),
      billedLastAt: datePivot(new Date(), { days: -21 })
    })
    const prospect = await getUpdateInitial(prisma, { oldName: stale.name, billingType: 'YEARLY', uploadIds: [] }, { me: { id: u.id } })
    const expiredAt = datePivot(new Date(), { days: -6 })
    await prisma.sub.update({ where: { name: stale.name }, data: { status: 'GRACE', billPaidUntil: expiredAt } })
    const payIn = await prisma.payIn.create({
      data: {
        userId: u.id,
        payInType: 'TERRITORY_UPDATE',
        payInState: 'PAID',
        piconeros: 0n,
        moneroUri: prospect.moneroUri,
        moneroPaymentId: prospect.moneroPaymentId
      }
    })
    await expect(updateOnBegin(prisma, payIn.id, {
      oldName: stale.name,
      name: stale.name,
      billingType: 'YEARLY',
      uploadIds: [],
      desc: 'must not save',
      postTypes: ['LINK'],
      postsPiconerosFilter: 0n,
      postPremiumPiconeros: 0n,
      commentPremiumPiconeros: 0n,
      billingAutoRenew: false,
      nsfw: false
    })).rejects.toThrow('turf coverage has expired')
    expect(await prisma.sub.findUnique({ where: { name: stale.name } })).toMatchObject({
      status: 'GRACE',
      billingStatus: 'PAID',
      billingType: 'MONTHLY',
      billPaidUntil: expiredAt,
      billingPayInId: null,
      desc: 'old description',
      pendingBillingExpiresAt: null
    })
  })

  test('a deferred update proposal refuses an authoritative overlapping onBegin write', async () => {
    const u = await user()
    const oldUntil = datePivot(new Date(), { days: 9 })
    const row = await sub(u.id, {
      billingType: 'MONTHLY',
      billingStatus: 'PAID',
      billPaidUntil: oldUntil,
      billedLastAt: oldUntil
    })
    const prospect = await getUpdateInitial(prisma, { oldName: row.name, billingType: 'YEARLY', uploadIds: [] }, { me: { id: u.id } })
    const first = await resolver.Mutation.upsertSub(null, updateArgs(row.name, 'YEARLY', { desc: 'first proposal' }), { me: { id: u.id }, models: prisma })
    const payIn = await prisma.payIn.create({
      data: {
        userId: u.id,
        payInType: 'TERRITORY_UPDATE',
        payInState: 'PAID',
        piconeros: 0n,
        moneroUri: prospect.moneroUri,
        moneroPaymentId: prospect.moneroPaymentId
      }
    })
    await expect(updateOnBegin(prisma, payIn.id, {
      oldName: row.name,
      name: row.name,
      billingType: 'YEARLY',
      uploadIds: [],
      desc: 'overlap proposal',
      postTypes: ['LINK'],
      postsPiconerosFilter: 0n,
      postPremiumPiconeros: 0n,
      commentPremiumPiconeros: 0n,
      billingAutoRenew: false,
      nsfw: false
    })).rejects.toThrow('finish the pending turf payment first')
    const after = await prisma.sub.findUnique({ where: { name: row.name } })
    expect(after.billingPayInId).toBe(first.id)
    expect(after.desc).toBe('first proposal')
    expect(after.pendingBillingExpiresAt).not.toBeNull()
    expect(await prisma.subPayIn.count({ where: { subName: row.name } })).toBe(1)
    expect(await waiting(row.name)).toHaveLength(1)
  })
})

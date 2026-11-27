/* eslint-env jest */
import prisma from '@/api/models'
import { RULES } from '@/lib/turfGift/rules'
import {
  addRecipients, cancelCampaign, closeCampaign, deleteCampaign, issueCampaign, saveCampaign
} from '@/lib/turfGift/campaigns'
import { claimGift } from '@/lib/turfGift/claim'
import { turfGiftAnnounce } from '@/worker/turfGift'
import { notifyTurfGift } from '../../lib/webPush'

jest.mock('../../lib/webPush', () => ({ notifyTurfGift: jest.fn() }))

const DAY = 24 * 60 * 60 * 1000
const tag = Math.random().toString(36).slice(2, 8)
const created = { users: [], subs: [], campaigns: [] }
const opts = { reason: 'test', actor: 'test' }
const create = { ...opts, create: true }
let seq = 0

afterAll(async () => {
  // queue jobs are not removed with the rows they reference
  for (const id of created.campaigns) {
    await prisma.$executeRaw`DELETE FROM pgboss.job WHERE name IN ('turfGiftAnnounce', 'turfGiftRemind') AND data->>'campaignId' = ${String(id)}`
  }
  for (const name of created.subs) {
    await prisma.$executeRaw`DELETE FROM pgboss.job WHERE name = 'territoryBilling' AND data->>'subName' = ${name}`
  }
  await prisma.turfGiftCampaign.deleteMany({ where: { id: { in: created.campaigns } } })
  await prisma.userSubTrust.deleteMany({ where: { subName: { in: created.subs } } })
  await prisma.subSubscription.deleteMany({ where: { subName: { in: created.subs } } })
  await prisma.sub.deleteMany({ where: { name: { in: created.subs } } })
  await prisma.user.deleteMany({ where: { id: { in: created.users } } })
  await prisma.$disconnect()
})

async function user () {
  const u = await prisma.user.create({ data: { name: `tg${tag}${seq++}` } })
  created.users.push(u.id)
  return u
}

async function turf (userId, { billingType = 'MONTHLY', billingStatus = 'PAID', status = 'ACTIVE', paidUntil = new Date(Date.now() + 10 * DAY), createdAt } = {}) {
  const name = `tg${tag}t${seq++}`
  await prisma.sub.create({
    data: {
      name,
      userId,
      billingType,
      billingStatus,
      status,
      billingCost: 1,
      rankingType: 'WOT',
      postTypes: ['LINK'],
      billPaidUntil: billingType === 'ONCE' ? null : paidUntil,
      ...(createdAt && { createdAt })
    }
  })
  created.subs.push(name)
  return name
}

async function campaign ({ claimableAt = new Date(Date.now() - DAY), expiresAt = new Date(Date.now() + 30 * DAY), status = 'ISSUED', rule = 'selected-users', ruleParams = { recipients: 'x month' }, choices = ['EXTEND', 'NEW_TURF'] } = {}) {
  const c = await prisma.turfGiftCampaign.create({
    data: { slug: `tg-${tag}-${seq++}`, name: 'Test gift', message: 'Thanks.', status, claimableAt, expiresAt, rule, ruleParams, maxPeriod: 'YEARLY', choices }
  })
  created.campaigns.push(c.id)
  return c
}

const gift = (campaignId, userId, billingType = 'MONTHLY') =>
  prisma.turfGift.create({ data: { campaignId, userId, billingType } })

describe('rules', () => {
  test('highest-tier takes each owner\'s highest paid tier, capped, from turfs created before the snapshot', async () => {
    const snapshot = new Date(Date.now() - DAY)
    const old = new Date(Date.now() - 2 * DAY)
    const [monthly, mixed, lifetime, unpaid, late] = await Promise.all([user(), user(), user(), user(), user()])
    await turf(monthly.id, { createdAt: old })
    await turf(mixed.id, { createdAt: old })
    await turf(mixed.id, { billingType: 'YEARLY', createdAt: old })
    await turf(lifetime.id, { billingType: 'ONCE', createdAt: old })
    await turf(unpaid.id, { billingType: 'YEARLY', billingStatus: 'PENDING_FEE', createdAt: old })
    await turf(unpaid.id, { billingType: 'YEARLY', status: 'STOPPED', billingStatus: 'LAPSED', createdAt: old })
    await turf(late.id, { billingType: 'YEARLY' })

    const { recipients } = await RULES['highest-tier'].resolve(prisma, { snapshot: snapshot.toISOString() }, { maxPeriod: 'YEARLY' })
    const byUser = new Map(recipients.map(r => [r.userId, r]))
    expect(byUser.get(monthly.id)).toMatchObject({ billingType: 'MONTHLY', ownerTier: 'MONTHLY' })
    expect(byUser.get(mixed.id)).toMatchObject({ billingType: 'YEARLY', ownerTier: 'YEARLY' })
    expect(byUser.get(lifetime.id)).toMatchObject({ billingType: 'YEARLY', ownerTier: 'ONCE' })
    expect(byUser.has(unpaid.id)).toBe(false)
    expect(byUser.has(late.id)).toBe(false)
  })

  test('selected-users skips unknown names, repeats and periods over the cap', async () => {
    const a = await user()
    const { recipients, warnings } = await RULES['selected-users'].resolve(prisma, {
      recipients: `${a.name} year\nnobody${tag} month\n${a.name} month\n${a.name} lifetime`
    }, { maxPeriod: 'YEARLY' })
    expect(recipients).toEqual([expect.objectContaining({ userId: a.id, billingType: 'YEARLY' })])
    expect(warnings).toHaveLength(3)
  })
})

describe('campaign lifecycle', () => {
  const input = (slug, recipients, start = Date.now() + 5 * DAY) => ({
    slug,
    name: 'Test gift',
    message: 'Thanks.',
    claimableAt: new Date(start).toISOString(),
    expiresAt: new Date(start + 20 * DAY).toISOString(),
    maxPeriod: 'YEARLY',
    choices: ['EXTEND', 'NEW_TURF'],
    rule: 'selected-users',
    ruleParams: { recipients }
  })

  test('terms lock at issue; adding recipients never duplicates or changes a voucher', async () => {
    const a = await user()
    const b = await user()
    const slug = `tg-${tag}-life`
    const { campaign } = await saveCampaign(prisma, input(slug, `${a.name} month`), create)
    created.campaigns.push(campaign.id)
    await issueCampaign(prisma, slug, opts)
    await expect(saveCampaign(prisma, input(slug, `${b.name} year`), create)).rejects.toThrow('already exists')
    await expect(saveCampaign(prisma, input(`tg-${tag}-none`, `${a.name} month`), opts)).rejects.toThrow('no campaign')
    // scheduled jobs outlive their run time, so pg-boss maintenance can't drop them first
    const jobs = await prisma.$queryRaw`
      SELECT startafter, keepuntil FROM pgboss.job
      WHERE name = 'turfGiftAnnounce' AND (data->>'campaignId')::int = ${campaign.id}`
    expect(jobs).toHaveLength(1)
    expect(jobs[0].keepuntil > jobs[0].startafter).toBe(true)

    const { refused } = await saveCampaign(prisma, { ...input(slug, `${a.name} month`), maxPeriod: 'ONCE', name: 'Renamed' }, opts)
    expect(refused).toEqual(['maxPeriod: locked once vouchers are issued'])
    expect((await prisma.turfGiftCampaign.findUnique({ where: { id: campaign.id } })).name).toBe('Renamed')

    const { added } = await addRecipients(prisma, slug, { recipients: `${a.name} year\n${b.name} year` }, opts)
    expect(added.map(r => r.userId)).toEqual([b.id])
    const gifts = await prisma.turfGift.findMany({ where: { campaignId: campaign.id }, orderBy: { userId: 'asc' } })
    expect(gifts.map(g => [g.userId, g.billingType])).toEqual([[a.id, 'MONTHLY'], [b.id, 'YEARLY']])
  })

  test('announcement and reminder jobs are kept for two weeks after their run time', async () => {
    const a = await user()
    const slug = `tg-${tag}-keep`
    const start = Date.now() + 5 * DAY
    const { campaign } = await saveCampaign(prisma, {
      ...input(slug, `${a.name} month`, start),
      remindAt: new Date(start + 3 * DAY).toISOString()
    }, create)
    created.campaigns.push(campaign.id)
    await issueCampaign(prisma, slug, opts)

    // the queue drops a waiting job once keepuntil passes, and nothing puts a
    // gift job back: a worker that is down, or not yet on this code, when the
    // job is due must still find it
    const jobs = await prisma.$queryRaw`
      SELECT name, startafter, keepuntil FROM pgboss.job
      WHERE name IN ('turfGiftAnnounce', 'turfGiftRemind') AND (data->>'campaignId')::int = ${campaign.id}`
    const daysKept = Object.fromEntries(jobs.map(({ name, startafter, keepuntil }) => [name, (keepuntil - startafter) / DAY]))
    expect(daysKept.turfGiftAnnounce).toBeGreaterThanOrEqual(13)
    expect(daysKept.turfGiftRemind).toBeGreaterThanOrEqual(13)
  })

  test('cancel only before the start, close only while open, delete only drafts and cancelled', async () => {
    const a = await user()
    const scheduled = `tg-${tag}-sched`
    const { campaign: draft } = await saveCampaign(prisma, input(scheduled, `${a.name} month`), create)
    created.campaigns.push(draft.id)
    await expect(deleteCampaign(prisma, scheduled, opts)).resolves.toBeTruthy()

    const { campaign: again } = await saveCampaign(prisma, input(scheduled, `${a.name} month`), create)
    created.campaigns.push(again.id)
    await issueCampaign(prisma, scheduled, opts)
    await expect(closeCampaign(prisma, scheduled, opts)).rejects.toThrow('only an open campaign')
    await expect(deleteCampaign(prisma, scheduled, opts)).rejects.toThrow('only a draft or cancelled')
    expect((await cancelCampaign(prisma, scheduled, opts)).removed).toBe(1)
    await expect(deleteCampaign(prisma, scheduled, opts)).resolves.toBeTruthy()

    const open = await campaign()
    await gift(open.id, a.id)
    await expect(cancelCampaign(prisma, open.slug, opts)).rejects.toThrow('only a scheduled campaign')
    await closeCampaign(prisma, open.slug, opts)
    await expect(deleteCampaign(prisma, open.slug, opts)).rejects.toThrow('only a draft or cancelled')
  })

  test('announce jobs send nothing when the date has changed, and announce only once', async () => {
    const a = await user()
    const c = await campaign()
    await gift(c.id, a.id)
    notifyTurfGift.mockClear()
    await turfGiftAnnounce({ data: { campaignId: c.id, at: new Date(c.claimableAt.getTime() - DAY).toISOString() }, models: prisma })
    expect(notifyTurfGift).not.toHaveBeenCalled()
    await turfGiftAnnounce({ data: { campaignId: c.id, at: c.claimableAt.toISOString() }, models: prisma })
    await turfGiftAnnounce({ data: { campaignId: c.id, at: c.claimableAt.toISOString() }, models: prisma })
    expect(notifyTurfGift).toHaveBeenCalledTimes(1)
  })
})

describe('claiming', () => {
  test('extend adds the period after time already paid for, and lifts grace from now', async () => {
    const a = await user()
    const paidUntil = new Date(Date.now() + 10 * DAY)
    const active = await turf(a.id, { paidUntil })
    const grace = await turf(a.id, { status: 'GRACE', paidUntil: new Date(Date.now() - 2 * DAY) })
    const c = await campaign()
    const g1 = await gift(c.id, a.id, 'YEARLY')
    const before = Date.now()
    await claimGift(prisma, { giftId: g1.id, userId: a.id, choice: 'EXTEND', subName: active })
    const extended = await prisma.sub.findUnique({ where: { name: active } })
    expect(extended.billPaidUntil.getFullYear()).toBe(paidUntil.getFullYear() + 1)
    expect(extended.billPaidUntil.getMonth()).toBe(paidUntil.getMonth())

    const c2 = await campaign()
    const g2 = await gift(c2.id, a.id, 'MONTHLY')
    await claimGift(prisma, { giftId: g2.id, userId: a.id, choice: 'EXTEND', subName: grace })
    const lifted = await prisma.sub.findUnique({ where: { name: grace } })
    expect(lifted.status).toBe('ACTIVE')
    expect(lifted.billPaidUntil.getTime()).toBeGreaterThan(before + 27 * DAY)
  })

  test('extend refuses a turf with a payment in progress or a lifetime turf', async () => {
    const a = await user()
    const pending = await turf(a.id, { billingStatus: 'PENDING_FEE' })
    const lifetime = await turf(a.id, { billingType: 'ONCE' })
    const c = await campaign()
    const g = await gift(c.id, a.id)
    await expect(claimGift(prisma, { giftId: g.id, userId: a.id, choice: 'EXTEND', subName: pending })).rejects.toThrow('payment in progress')
    await expect(claimGift(prisma, { giftId: g.id, userId: a.id, choice: 'EXTEND', subName: lifetime })).rejects.toThrow('never renew')
  })

  test('a gift is claimed once, and only while open and not revoked', async () => {
    const a = await user()
    const [t1, t2] = [await turf(a.id), await turf(a.id)]
    const c = await campaign()
    const g = await gift(c.id, a.id)
    const results = await Promise.allSettled([
      claimGift(prisma, { giftId: g.id, userId: a.id, choice: 'EXTEND', subName: t1 }),
      claimGift(prisma, { giftId: g.id, userId: a.id, choice: 'EXTEND', subName: t2 })
    ])
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1)

    const later = await campaign({ claimableAt: new Date(Date.now() + DAY) })
    const early = await gift(later.id, a.id)
    await expect(claimGift(prisma, { giftId: early.id, userId: a.id, choice: 'EXTEND', subName: t1 })).rejects.toThrow('can\'t be claimed yet')

    const past = await campaign({ claimableAt: new Date(Date.now() - 3 * DAY), expiresAt: new Date(Date.now() - DAY) })
    const expired = await gift(past.id, a.id)
    await expect(claimGift(prisma, { giftId: expired.id, userId: a.id, choice: 'EXTEND', subName: t1 })).rejects.toThrow('expired')

    const c2 = await campaign()
    const revoked = await prisma.turfGift.create({ data: { campaignId: c2.id, userId: a.id, billingType: 'MONTHLY', revokedAt: new Date() } })
    await expect(claimGift(prisma, { giftId: revoked.id, userId: a.id, choice: 'EXTEND', subName: t1 })).rejects.toThrow('no longer available')
  })

  test('a new gift turf is created paid, with no payment record', async () => {
    const a = await user()
    const c = await campaign()
    const g = await gift(c.id, a.id, 'YEARLY')
    const name = `tg${tag}new`
    created.subs.push(name)
    const sub = await claimGift(prisma, {
      giftId: g.id,
      userId: a.id,
      choice: 'NEW_TURF',
      turf: { name, desc: 'gift turf', postTypes: ['LINK', 'DISCUSSION'] }
    })
    expect(sub).toMatchObject({ billingStatus: 'PAID', billingType: 'YEARLY', billingPayInId: null, userId: a.id })
    expect(await prisma.subPayIn.count({ where: { subName: name } })).toBe(0)
    expect(await prisma.turfGift.findUnique({ where: { id: g.id } })).toMatchObject({ choice: 'NEW_TURF', subName: name, waivedPiconeros: 200000000000n })
  })
})

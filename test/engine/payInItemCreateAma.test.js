/* eslint-env jest */

// Official AMA hosts post their thread and reply in it free, without using
// quota, until the AMA's free-until time. Real-DB test of the ITEM_CREATE
// pay-in, with the same module stubs as payInItemCreate.test.js.

import { Prisma, PrismaClient } from '@prisma/client'
import pay, { onBegin, onPaid } from '@/api/payIn/index'
import { payInCreate } from '@/api/payIn/lib/payInCreate'
import { getInitial } from '@/api/payIn/types/itemCreate'
import { AMA_TURF } from '@/lib/constants'
import { deleteItemByAuthor } from '@/lib/item'
import { cancelAma } from '@/lib/ama/manage'

jest.mock('../../api/monero/lwsClient', () => ({
  __esModule: true, lwsClient: { addWebhook: jest.fn(async () => ({ event_id: 'test-fee-hook' })) }
}))
jest.mock('../../lib/lexical/server/mentions', () => ({
  __esModule: true,
  extractMentions: () => ({ userNames: [], itemIds: [] })
}))
jest.mock('../../api/resolvers/item', () => ({
  __esModule: true,
  getItem: jest.fn()
}))
jest.mock('../../api/monero/feePool', () => ({
  __esModule: true,
  throttleFeeIssuance: jest.fn(),
  resolvePlatformFeeRecipient: jest.fn(models => require('../../test/helpers/platformFeeRecipient').testPlatformFeeRecipient(models)),
  reserveFeeSubaddress: jest.fn(async () => ({
    id: 1,
    major: 1,
    minor: 1,
    address: '5AWPhvfMuvWeePRNT192gwa9m63XHdzBmMxfizUhBJedJSqA1Y1BViTETV6uxyCS8Zf8Tz2KKEhHC8FjSRvuDgsd2JuAX6J'
  }))
}))
jest.mock('../../api/payIn/types', () => {
  const itemCreate = jest.requireActual('../../api/payIn/types/itemCreate')
  const mediaUpload = jest.requireActual('../../api/payIn/types/mediaUpload')
  return { __esModule: true, default: { ITEM_CREATE: itemCreate, MEDIA_UPLOAD: mediaUpload } }
})

const prisma = new PrismaClient()
const MIN = 60 * 1000
const created = { users: [], items: [], payIns: [], amas: [] }
let turfCreated = false
let feeConfigCreated = false

async function createUser () {
  const [{ id }] = await prisma.$queryRaw`INSERT INTO users DEFAULT VALUES RETURNING id::int AS id`
  created.users.push(id)
  return id
}

// a user whose free replies are used up for the current window
async function createUserWithoutFreeReplies () {
  const id = await createUser()
  await prisma.$executeRaw`UPDATE users SET "freeCommentCount" = 15, "freeCommentResetAt" = now() + interval '1 day' WHERE id = ${id}::int`
  return id
}

// starts in 10 minutes, so its thread can be posted now
async function createAma ({ hosts, startsAt = new Date(Date.now() + 10 * MIN), endsAt = new Date(Date.now() + 70 * MIN), freeUntil, status = 'ISSUED', itemId = null }) {
  const ama = await prisma.ama.create({
    data: {
      title: 'test AMA',
      status,
      startsAt,
      endsAt,
      freeUntil: freeUntil ?? new Date(endsAt.getTime() + 30 * MIN),
      issuedAt: status === 'ISSUED' ? new Date() : null,
      itemId,
      hosts: { create: hosts.map(userId => ({ userId })) }
    }
  })
  created.amas.push(ama.id)
  return ama
}

async function createViaPay (userId, args) {
  const result = await pay('ITEM_CREATE', { userId, text: 'text', ...args }, { me: { id: userId } })
  created.payIns.push(result.id)
  const { itemId } = await prisma.itemPayIn.findFirst({ where: { payInId: result.id } })
  created.items.push(itemId)
  return { result, item: await prisma.item.findUnique({ where: { id: itemId } }) }
}

const postThread = (userId, amaId, extra = {}) => createViaPay(userId, { title: 'Ask me anything', subNames: [AMA_TURF], amaId, ...extra })

// an AMA whose thread is posted, with one question in it
async function liveAma ({ freeUntil } = {}) {
  const host = await createUserWithoutFreeReplies()
  const asker = await createUser()
  const ama = await createAma({ hosts: [host], startsAt: new Date(Date.now() - 10 * MIN), freeUntil })
  const { item: thread } = await postThread(host, ama.id)
  const { item: question } = await createViaPay(asker, { parentId: String(thread.id), text: 'a question' })
  return { host, asker, ama, thread, question }
}

beforeAll(async () => {
  if (!await prisma.platformFeeConfig.findUnique({ where: { id: 1 } })) {
    await prisma.platformFeeConfig.create({ data: { id: 1 } })
    feeConfigCreated = true
  }
  if (!await prisma.sub.findUnique({ where: { name: AMA_TURF } })) {
    const owner = await createUser()
    await prisma.sub.create({ data: { name: AMA_TURF, userId: owner, rankingType: 'WOT', billingType: 'ONCE', billingCost: 0, postTypes: ['DISCUSSION'] } })
    turfCreated = true
  }
})

afterAll(async () => {
  await prisma.$executeRaw`DELETE FROM pgboss.job WHERE name IN ('amaInvite', 'amaStarting', 'amaLive') AND (data->>'amaId')::int = ANY(${created.amas}::int[])`
  for (const id of created.items) {
    await prisma.$executeRaw`DELETE FROM pgboss.job WHERE data->>'id' = ${String(id)} OR data->>'itemId' = ${String(id)}`
  }
  await prisma.ama.deleteMany({ where: { id: { in: created.amas } } })
  for (const id of [...created.items].reverse()) await prisma.item.deleteMany({ where: { id } }).catch(() => {})
  await prisma.payIn.deleteMany({ where: { id: { in: created.payIns } } }).catch(() => {})
  if (turfCreated) {
    await prisma.subSubscription.deleteMany({ where: { subName: AMA_TURF } }).catch(() => {})
    await prisma.sub.deleteMany({ where: { name: AMA_TURF } })
  }
  await prisma.user.deleteMany({ where: { id: { in: created.users } } }).catch(() => {})
  if (feeConfigCreated) await prisma.platformFeeConfig.delete({ where: { id: 1 } }).catch(() => {})
  await prisma.$disconnect()
})

describe('AMA thread', () => {
  test('a host posts it free; it is linked to the AMA and pinned in the AMA turf', async () => {
    const host = await createUser()
    const ama = await createAma({ hosts: [host] })
    const { item } = await postThread(host, ama.id)
    expect(item.feeStatus).toBe('FEE_NOT_REQUIRED')
    expect(item.primarySubName).toBe(AMA_TURF)
    const linked = await prisma.ama.findUnique({ where: { id: ama.id } })
    expect(linked.itemId).toBe(item.id)
    // posted before the start: the scheduled times stay
    expect([linked.startsAt, linked.endsAt, linked.freeUntil]).toEqual([ama.startsAt, ama.endsAt, ama.freeUntil])
    const membership = await prisma.itemSub.findUnique({ where: { itemId_subName: { itemId: item.id, subName: AMA_TURF } } })
    expect(membership.pinPosition).not.toBeNull()
    // a free AMA post uses none of the host's free posts
    expect((await prisma.user.findUnique({ where: { id: host } })).freePostCount ?? 0).toBe(0)
  })

  test('posted after the scheduled start, the AMA starts then and keeps its full length', async () => {
    const host = await createUser()
    const startsAt = new Date(Date.now() - 20 * MIN)
    const ama = await createAma({ hosts: [host], startsAt, endsAt: new Date(startsAt.getTime() + 60 * MIN) })
    const { item } = await postThread(host, ama.id)
    const moved = await prisma.ama.findUnique({ where: { id: ama.id } })
    expect(moved.startsAt).toEqual(item.createdAt)
    expect(moved.endsAt - moved.startsAt).toBe(60 * MIN)
    expect(moved.freeUntil - moved.endsAt).toBe(30 * MIN)
  })

  test('is refused for a non-host, outside the posting window, as a reply, outside the AMA turf and on a cancelled AMA', async () => {
    const host = await createUser()
    const other = await createUser()
    const ama = await createAma({ hosts: [host] })
    await expect(postThread(other, ama.id)).rejects.toThrow('can\'t take a post from you')
    await expect(postThread(host, ama.id, { subNames: ['bitcoin'] })).rejects.toThrow(`goes in ~${AMA_TURF} only`)
    await expect(createViaPay(host, { parentId: '1', amaId: ama.id })).rejects.toThrow('a reply can\'t be an AMA post')
    await expect(postThread(host, ama.id, { moneroWallPricePiconeros: 1000000000n })).rejects.toThrow('Monero wall')

    // the window opens 15 minutes before the start and closes an hour after the end
    const early = await createAma({ hosts: [host], startsAt: new Date(Date.now() + 20 * MIN), endsAt: new Date(Date.now() + 80 * MIN) })
    await expect(postThread(host, early.id)).rejects.toThrow('can\'t take a post from you')
    const ended = await createAma({ hosts: [host], startsAt: new Date(Date.now() - 130 * MIN), endsAt: new Date(Date.now() - 70 * MIN) })
    await expect(postThread(host, ended.id)).rejects.toThrow('can\'t take a post from you')
    const justEnded = await createAma({ hosts: [host], startsAt: new Date(Date.now() - 90 * MIN), endsAt: new Date(Date.now() - 30 * MIN) })
    await expect(postThread(host, justEnded.id)).resolves.toBeTruthy()
    const cancelled = await createAma({ hosts: [host], status: 'CANCELLED' })
    await expect(postThread(host, cancelled.id)).rejects.toThrow('can\'t take a post from you')
  })

  test('its author can\'t delete the thread while the AMA is issued; once cancelled it\'s a normal post', async () => {
    const host = await createUser()
    const ama = await createAma({ hosts: [host] })
    const { item } = await postThread(host, ama.id)
    await expect(deleteItemByAuthor({ models: prisma, id: item.id, dbNull: Prisma.DbNull })).rejects.toThrow('can\'t be deleted')
    expect((await prisma.item.findUnique({ where: { id: item.id } })).deletedAt).toBeNull()
    const { updatedAt } = await prisma.ama.findUnique({ where: { id: ama.id } })
    await cancelAma(prisma, ama.id, { reason: 'test', actor: 'test', expectedVersion: updatedAt.toISOString() })
    await deleteItemByAuthor({ models: prisma, id: item.id, dbNull: Prisma.DbNull })
    expect((await prisma.item.findUnique({ where: { id: item.id } })).deletedAt).not.toBeNull()
  })

  test('two hosts posting at once give the AMA one thread', async () => {
    const [a, b] = [await createUser(), await createUser()]
    const ama = await createAma({ hosts: [a, b] })
    // both are priced free before either is created
    const priced = []
    for (const userId of [a, b]) {
      const args = { userId, text: 'text', title: 'Ask me anything', subNames: [AMA_TURF], amaId: ama.id }
      priced.push({ userId, args, prospect: await getInitial(prisma, args, { me: { id: userId } }) })
    }
    const results = await Promise.allSettled(priced.map(({ userId, args, prospect }) => prisma.$transaction(async tx => {
      const { payIn } = await payInCreate(tx, prospect, args, { me: { id: userId } })
      await onBegin(tx, payIn.id, args)
      await onPaid(tx, payIn.id, args)
      return payIn
    })))
    for (const r of results) {
      if (r.status !== 'fulfilled') continue
      created.payIns.push(r.value.id)
      created.items.push((await prisma.itemPayIn.findFirst({ where: { payInId: r.value.id } })).itemId)
    }
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1)
    expect(results.find(r => r.status === 'rejected').reason.message).toMatch(/can't take a post from you now/)
    const { itemId } = await prisma.ama.findUnique({ where: { id: ama.id } })
    expect(created.items).toContain(itemId)
  })
})

describe('AMA replies', () => {
  test('a host replies free before free-until without using quota; a question pays the normal fee', async () => {
    const { host, thread, question } = await liveAma()
    const { item: answer } = await createViaPay(host, { parentId: String(question.id), text: 'an answer' })
    expect(answer.feeStatus).toBe('FEE_NOT_REQUIRED')
    expect((await prisma.user.findUnique({ where: { id: host } })).freeCommentCount).toBe(15)

    const asker = await createUserWithoutFreeReplies()
    const priced = await getInitial(prisma, { parentId: String(thread.id) }, { me: { id: asker } })
    expect(priced.moneroUri).toBeTruthy()
  })

  test('after free-until a host reply is priced like any reply', async () => {
    const { host, question } = await liveAma({ freeUntil: new Date(Date.now() + 200 * MIN) })
    await prisma.ama.updateMany({ where: { itemId: question.rootId }, data: { freeUntil: new Date(Date.now() - MIN), endsAt: new Date(Date.now() - 2 * MIN) } })
    const priced = await getInitial(prisma, { parentId: String(question.id) }, { me: { id: host } })
    expect(priced.moneroUri).toBeTruthy()
  })

  test('a reply priced free before free-until and paid after it uses no quota', async () => {
    const { host, question } = await liveAma()
    const args = { userId: host, text: 'answer at the boundary', parentId: String(question.id) }
    const prospect = await getInitial(prisma, args, { me: { id: host } })
    expect(prospect.moneroUri).toBeUndefined()
    // the free window closes between pricing and the pay-in
    await prisma.ama.updateMany({ where: { itemId: question.rootId }, data: { freeUntil: new Date(Date.now() - MIN), endsAt: new Date(Date.now() - 2 * MIN) } })
    const payIn = await prisma.$transaction(async tx => {
      const { payIn } = await payInCreate(tx, prospect, args, { me: { id: host } })
      await onBegin(tx, payIn.id, args)
      await onPaid(tx, payIn.id, args)
      return payIn
    })
    created.payIns.push(payIn.id)
    const { itemId } = await prisma.itemPayIn.findFirst({ where: { payInId: payIn.id } })
    created.items.push(itemId)
    expect((await prisma.user.findUnique({ where: { id: host } })).freeCommentCount).toBe(15)
  })
})

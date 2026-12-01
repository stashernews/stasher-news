/* eslint-env jest */
import prisma from '@/api/models'
import { AMA_NOTICES_SQL, isAnsweredQuestion } from '@/lib/ama/read'
import { resolveItemComments } from '@/api/resolvers/comment-tree'
import { amaLive, amaStarting } from '@/worker/ama'
import { issueAma, saveAma } from '@/lib/ama/manage'
import { AMA_TURF } from '@/lib/constants'
import { notifyAma } from '../../lib/webPush'

jest.mock('../../lib/webPush', () => ({ notifyAma: jest.fn() }))

const MIN = 60 * 1000
const created = { users: [], items: [], amas: [] }

afterAll(async () => {
  await prisma.ama.deleteMany({ where: { id: { in: created.amas } } })
  for (const id of [...created.items].reverse()) await prisma.item.deleteMany({ where: { id } })
  await prisma.user.deleteMany({ where: { id: { in: created.users } } })
  await prisma.$disconnect()
})

async function user () {
  const [{ id }] = await prisma.$queryRaw`INSERT INTO users DEFAULT VALUES RETURNING id::int AS id`
  created.users.push(id)
  return id
}

async function item (userId, parent = null) {
  const [{ id }] = await prisma.$queryRaw`
    INSERT INTO "Item" ("userId", "parentId", "rootId", title, text)
    VALUES (${userId}::int, ${parent?.id ?? null}::int, ${parent ? (parent.rootId ?? parent.id) : null}::int,
      ${parent ? null : 'AMA'}, 'text')
    RETURNING id::int AS id`
  const path = parent ? `${parent.path}.${id}` : String(id)
  await prisma.$executeRaw`UPDATE "Item" SET path = ${path}::ltree WHERE id = ${id}::int`
  created.items.push(id)
  return { id, userId, parentId: parent?.id ?? null, rootId: parent ? (parent.rootId ?? parent.id) : null, path }
}

async function ama (data) {
  const row = await prisma.ama.create({
    data: {
      title: 'test AMA',
      status: 'ISSUED',
      startsAt: new Date(Date.now() - 10 * MIN),
      endsAt: new Date(Date.now() + 60 * MIN),
      freeUntil: new Date(Date.now() + 90 * MIN),
      ...data
    }
  })
  created.amas.push(row.id)
  return row
}

function issueModels (turf) {
  const tx = {
    $queryRaw: (...args) => prisma.$queryRaw(...args),
    $executeRaw: (...args) => prisma.$executeRaw(...args),
    sub: { findUnique: async () => turf },
    ama: prisma.ama,
    adminConfigChange: prisma.adminConfigChange
  }
  return { $transaction: operation => operation(tx) }
}

function failingReminders () {
  let fail = true
  const models = {
    ama: prisma.ama,
    amaHost: prisma.amaHost,
    item: prisma.item,
    $queryRaw: (...args) => prisma.$queryRaw(...args),
    amaReminder: {
      findMany: (...args) => fail ? Promise.reject(new Error('transient')) : prisma.amaReminder.findMany(...args)
    }
  }
  return { models, recover: () => { fail = false } }
}

test('a question leaves the unanswered list once a host replies anywhere under it; a host\'s own comment is never a question', async () => {
  const host = await user()
  const asker = await user()
  const thread = await item(host)
  await ama({ itemId: thread.id, hosts: { create: [{ userId: host }] } })
  const answered = await item(asker, thread)
  const followUp = await item(asker, answered)
  await item(host, followUp)
  const open = await item(asker, thread)
  const hostNote = await item(host, thread)

  // the comments resolver's filter, without the feed metadata
  const ctx0 = {
    me: null,
    models: prisma,
    itemQueryWithMeta: ({ query, orderBy }, ...args) => prisma.$queryRawUnsafe(`${query} ${orderBy}`, ...args),
    payInJoinFilter: () => '',
    activeOrMine: () => 'true',
    select: 'SELECT "Item".*',
    unansweredHostIds: [host]
  }
  const unanswered = () => resolveItemComments({ id: thread.id, ncomments: 5, nDirectComments: 3 }, 'new', null, ctx0)
  expect((await unanswered()).comments.map(c => c.id)).toEqual([open.id])

  const ctx = { models: prisma }
  expect(await isAnsweredQuestion(ctx, answered)).toBe(true)
  expect(await isAnsweredQuestion(ctx, open)).toBe(false)
  expect(await isAnsweredQuestion(ctx, hostNote)).toBeNull()
})

test('a live push whose start no longer matches does nothing', async () => {
  const host = await user()
  const reader = await user()
  const thread = await item(host)
  // only the reminder holder: no turf subscribers, whatever the database holds
  const row = await ama({ itemId: thread.id, notifyLive: false, hosts: { create: [{ userId: host }] }, reminders: { create: [{ userId: reader }] } })

  await amaLive({ data: { amaId: row.id, at: new Date(row.startsAt.getTime() - MIN).toISOString() }, models: prisma })
  expect(notifyAma).not.toHaveBeenCalled()
  expect((await prisma.ama.findUnique({ where: { id: row.id } })).livePushedFor).toBeNull()

  await amaLive({ data: { amaId: row.id, at: row.startsAt.toISOString() }, models: prisma })
  expect(notifyAma).toHaveBeenCalledTimes(1)
  expect(notifyAma.mock.calls[0][0]).toBe(reader)
  // a second job for the same start sends nothing more
  await amaLive({ data: { amaId: row.id, at: row.startsAt.toISOString() }, models: prisma })
  expect(notifyAma).toHaveBeenCalledTimes(1)
})

test('a live push that fails before claiming can retry', async () => {
  const host = await user()
  const reader = await user()
  const thread = await item(host)
  const row = await ama({ itemId: thread.id, notifyLive: false, hosts: { create: [{ userId: host }] }, reminders: { create: [{ userId: reader }] } })
  const { models, recover } = failingReminders()
  notifyAma.mockClear()
  await expect(amaLive({ data: { amaId: row.id, at: row.startsAt.toISOString() }, models })).rejects.toThrow('transient')
  expect((await prisma.ama.findUnique({ where: { id: row.id } })).livePushedFor).toBeNull()
  recover()
  await amaLive({ data: { amaId: row.id, at: row.startsAt.toISOString() }, models })
  expect(notifyAma).toHaveBeenCalledTimes(1)
  expect(notifyAma.mock.calls[0][0]).toBe(reader)
})

test('a starting push that fails before claiming can retry and skips hosts', async () => {
  const host = await user()
  const reader = await user()
  const thread = await item(host)
  const startsAt = new Date(Date.now() + 30 * MIN)
  const row = await ama({
    itemId: thread.id,
    startsAt,
    endsAt: new Date(startsAt.getTime() + 60 * MIN),
    freeUntil: new Date(startsAt.getTime() + 90 * MIN),
    hosts: { create: [{ userId: host }] },
    reminders: { create: [{ userId: reader }, { userId: host }] }
  })
  const { models, recover } = failingReminders()
  notifyAma.mockClear()
  await expect(amaStarting({ data: { amaId: row.id, at: startsAt.toISOString() }, models })).rejects.toThrow('transient')
  expect((await prisma.ama.findUnique({ where: { id: row.id } })).startingPushedFor).toBeNull()
  recover()
  await amaStarting({ data: { amaId: row.id, at: startsAt.toISOString() }, models })
  expect(notifyAma).toHaveBeenCalledTimes(1)
  expect(notifyAma.mock.calls[0][0]).toBe(reader)
})

test('live notices and pushes reach reminder holders and turf subscribers who subscribed before it went live and haven\'t muted the host', async () => {
  const host = await user()
  const holder = await user()
  const early = await user()
  const late = await user()
  const muter = await user()
  const thread = await item(host)
  const row = await ama({ itemId: thread.id, hosts: { create: [{ userId: host }] }, reminders: { create: [{ userId: holder }] } })
  const turfCreated = await prisma.$executeRaw`INSERT INTO "Sub" (name, "userId", "rankingType", "billingType", "billingCost", "postTypes")
    VALUES ('ama', ${host}::int, 'WOT', 'ONCE', 0, '{DISCUSSION}') ON CONFLICT DO NOTHING`
  await prisma.subSubscription.create({ data: { userId: early, subName: 'ama', createdAt: new Date(row.startsAt.getTime() - MIN) } })
  await prisma.subSubscription.create({ data: { userId: late, subName: 'ama' } })
  await prisma.subSubscription.create({ data: { userId: muter, subName: 'ama', createdAt: new Date(row.startsAt.getTime() - MIN) } })
  await prisma.mute.create({ data: { muterId: muter, mutedId: host } })
  const notices = async userId => (await prisma.$queryRawUnsafe(
    `SELECT n.id FROM (${AMA_NOTICES_SQL}) n ORDER BY n.id`, userId, new Date(Date.now() + MIN)))
    .map(n => n.id).filter(id => id.endsWith(`-${row.id}`))
  try {
    expect(await notices(holder)).toEqual([`live-${row.id}`])
    expect(await notices(early)).toEqual([`live-${row.id}`])
    expect(await notices(late)).toEqual([])
    expect(await notices(muter)).toEqual([])
    // hosts aren't told their own AMA is live
    expect(await notices(host)).toEqual([])
    // the push goes to the same people
    notifyAma.mockClear()
    await amaLive({ data: { amaId: row.id, at: row.startsAt.toISOString() }, models: prisma })
    expect(notifyAma.mock.calls.map(call => call[0]).sort((a, b) => a - b)).toEqual([holder, early].sort((a, b) => a - b))
  } finally {
    await prisma.mute.deleteMany({ where: { muterId: muter } })
    await prisma.subSubscription.deleteMany({ where: { userId: { in: [early, late, muter] } } })
    if (turfCreated) await prisma.sub.delete({ where: { name: 'ama' } })
  }
})

test('an admin edit made from an older version of the AMA is refused, so it can\'t undo a late post\'s moved times', async () => {
  const host = await user()
  const row = await ama({ status: 'DRAFT', startsAt: new Date(Date.now() + 60 * MIN), endsAt: new Date(Date.now() + 120 * MIN), freeUntil: new Date(Date.now() + 150 * MIN), hosts: { create: [{ userId: host }] } })
  const name = `amatest${host}`
  await prisma.$executeRaw`UPDATE users SET name = ${name} WHERE id = ${host}::int`
  const form = { id: row.id, title: row.title, startsAt: row.startsAt, endsAt: row.endsAt, freeUntil: row.freeUntil, hosts: [name] }
  const opts = { reason: 'test', actor: 'test' }
  const saved = await saveAma(prisma, { ...form, title: 'renamed', expectedVersion: row.updatedAt.toISOString() }, opts)
  expect(saved.changed).toEqual(['title'])
  // the same form saved again carries the version it was opened at
  await expect(saveAma(prisma, { ...form, title: 'again', expectedVersion: row.updatedAt.toISOString() }, opts))
    .rejects.toThrow(/changed since you opened it/)
})

test('issuing refuses when the ~ama turf is missing or unusable', async () => {
  const host = await user()
  const row = await ama({
    status: 'DRAFT',
    startsAt: new Date(Date.now() + 60 * MIN),
    endsAt: new Date(Date.now() + 120 * MIN),
    freeUntil: new Date(Date.now() + 150 * MIN),
    hosts: { create: [{ userId: host }] }
  })
  const opts = { expectedVersion: row.updatedAt.toISOString(), reason: 'test', actor: 'test' }
  const paid = { name: AMA_TURF, status: 'ACTIVE', postTypes: ['DISCUSSION'], billingStatus: 'PAID', billingPayIn: null }
  for (const turf of [
    null,
    { ...paid, status: 'STOPPED' },
    { ...paid, postTypes: ['LINK'] },
    { ...paid, name: AMA_TURF.toUpperCase() },
    { ...paid, billingStatus: 'PENDING_FEE', billingPayIn: { payInType: 'TERRITORY_CREATE' } },
    { ...paid, billingStatus: 'PENDING_FEE', billingPayIn: { payInType: 'TERRITORY_UNARCHIVE' } }
  ]) {
    await expect(issueAma(issueModels(turf), row.id, opts)).rejects.toThrow(`create the ~${AMA_TURF} turf`)
  }
})

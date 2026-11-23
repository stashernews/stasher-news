/* eslint-env jest */
import prisma from '@/api/models'
import { countCreatorRewards, createCreatorRewardLoader, listCreatorRewards } from '@/lib/creatorRewards'

// Only a paid winner's POST Earn from an ACTIVE, non-FAILED run is a creator
// reward. SHADOW runs, FAILED runs and curator tip earns must never badge a post.
// A win is dated by its post's publish week, not the distribution period.
// Dates are in 2001 so leftover rows can never look like a recent run.
const created = { users: [], items: [], distributions: [] }
const items = {}

async function distribution (periodStart, periodEnd, mode, status, window) {
  const d = await prisma.rewardDistribution.create({
    data: {
      periodStart: new Date(periodStart),
      periodEnd: new Date(periodEnd),
      poolPiconeros: 0n,
      contributorPoolMode: mode,
      status,
      contributorParams: window ? { window: window.map(w => new Date(w).toISOString()) } : undefined
    }
  })
  created.distributions.push(d.id)
  return d.id
}

async function post (userId, createdAt) {
  const [{ id }] = await prisma.$queryRaw`
    INSERT INTO "Item" ("userId", title, created_at) VALUES (${userId}, 'creator reward test', ${new Date(createdAt)}) RETURNING id`
  created.items.push(id)
  return id
}

let author
beforeAll(async () => {
  const [{ id }] = await prisma.$queryRaw`INSERT INTO users DEFAULT VALUES RETURNING id::int AS id`
  author = id
  created.users.push(id)
  // Wednesdays; their UTC publish weeks start Mon Jan 1 and Mon Jan 8
  items.won = await post(author, '2001-01-10T12:00:00Z')
  items.older = await post(author, '2001-01-03T12:00:00Z')
  for (const k of ['shadow', 'failed', 'tip']) items[k] = await post(author, '2001-01-10T12:00:00Z')

  const older = await distribution('2001-01-08', '2001-01-15', 'ACTIVE', 'COMPLETE', ['2001-01-01', '2001-01-08'])
  const latest = await distribution('2001-01-15', '2001-01-22', 'ACTIVE', 'SENDING', ['2001-01-08', '2001-01-15'])
  const shadow = await distribution('2001-01-22', '2001-01-29', 'SHADOW', 'COMPLETE', ['2001-01-15', '2001-01-22'])
  const failed = await distribution('2001-01-29', '2001-02-05', 'ACTIVE', 'FAILED', ['2001-01-22', '2001-01-29'])
  const earn = (typeId, distributionId, rank, type = 'POST') =>
    ({ userId: author, piconeros: 1n, type, rank, typeId, distributionId })
  await prisma.earn.createMany({
    data: [
      earn(items.won, latest, 2),
      earn(items.older, older, 1),
      earn(items.shadow, shadow, 1),
      earn(items.failed, failed, 1),
      earn(items.tip, latest, 1, 'TIP_POST')
    ]
  })
})

afterAll(async () => {
  await prisma.earn.deleteMany({ where: { distributionId: { in: created.distributions } } })
  await prisma.rewardDistribution.deleteMany({ where: { id: { in: created.distributions } } })
  await prisma.item.deleteMany({ where: { id: { in: created.items } } })
  await prisma.user.deleteMany({ where: { id: { in: created.users } } })
  await prisma.$disconnect()
})

test('only ACTIVE, non-failed POST earns badge a post, dated by its publish week', async () => {
  const loader = createCreatorRewardLoader(prisma)
  const [won, older, shadow, failed, tip] = await loader.loadMany(
    [items.won, items.older, items.shadow, items.failed, items.tip])
  expect(won).toEqual({ rank: 2, weekStart: new Date('2001-01-08') })
  expect(older).toEqual({ rank: 1, weekStart: new Date('2001-01-01') })
  expect([shadow, failed, tip]).toEqual([null, null, null])
})

test('profile count and archive list use the same rule; runs carry their scoring window', async () => {
  expect(await countCreatorRewards(prisma, author)).toBe(2)
  const wins = await listCreatorRewards(prisma, { userId: author, limit: 10 })
  expect(wins.map(w => [w.itemId, w.rank, w.windowStart.toISOString().slice(0, 10)]))
    .toEqual([[items.won, 2, '2001-01-08'], [items.older, 1, '2001-01-01']])
})

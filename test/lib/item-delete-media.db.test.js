/* eslint-env jest */
// Real-DB regression for the deletion contract. Item.imgproxyUrls and
// Item.xPreview are Json?: a JS null written through Prisma is persisted as
// JSON null, which is still a non-NULL column value, while the backfill
// migration and the edit path write SQL NULL. The deletion must leave SQL NULL
// (read here through raw SQL, which Prisma's own reads cannot tell apart from
// JSON null) and must update the row exactly once: the search-index trigger
// enqueues a job per UPDATE.
import { PrismaClient, Prisma } from '@prisma/client'
import { deleteItemByAuthor } from '@/lib/item'

jest.mock('../../api/turf-pins', () => ({ __esModule: true, clearItemTurfPins: jest.fn() }))

const prisma = new PrismaClient()
const created = { users: [], items: [] }

afterAll(async () => {
  for (const id of created.items) {
    // scoped like indexJobs: another job type may carry the same data.id
    await prisma.$executeRaw`DELETE FROM pgboss.job WHERE name = 'indexItem' AND data->>'id' = ${String(id)}`.catch(() => {})
    await prisma.item.delete({ where: { id } }).catch(() => {})
  }
  for (const id of created.users) await prisma.user.delete({ where: { id } }).catch(() => {})
  await prisma.$disconnect()
})

const mediaIsNull = async (id) => (await prisma.$queryRaw`
  SELECT ("imgproxyUrls" IS NULL) AS "imgNull", ("xPreview" IS NULL) AS "xNull"
  FROM "Item" WHERE id = ${id}`)[0]

// one search-index job per UPDATE of the row (the index_item trigger)
const indexJobs = async (id) => (await prisma.$queryRaw`
  SELECT count(*)::int AS n FROM pgboss.job
  WHERE name = 'indexItem' AND data->>'id' = ${String(id)}`)[0].n

test('an item deleted by its author holds SQL NULL in both media columns, from a single row update', async () => {
  const user = await prisma.user.create({ data: {} })
  created.users.push(user.id)
  const item = await prisma.item.create({
    data: {
      userId: user.id,
      title: 'media fixture',
      text: 'body',
      imgproxyUrls: { 'https://example.com/a.png': { width: 1 } },
      xPreview: { text: 'a tweet' }
    }
  })
  created.items.push(item.id)
  expect(await mediaIsNull(item.id)).toEqual({ imgNull: false, xNull: false })
  const jobsAfterInsert = await indexJobs(item.id)

  await deleteItemByAuthor({ models: prisma, id: item.id, dbNull: Prisma.DbNull })

  const after = await prisma.item.findUnique({ where: { id: item.id } })
  expect(after.deletedAt).not.toBeNull()
  expect(after.text).toBe('*deleted by author*')
  expect(after.title).toBe('deleted by author')
  expect(await mediaIsNull(item.id)).toEqual({ imgNull: true, xNull: true })
  // the row was updated once
  expect(await indexJobs(item.id)).toBe(jobsAfterInsert + 1)
})

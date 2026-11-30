/* eslint-env jest */
import { deleteItemByAuthor } from '@/lib/item'
import { clearItemTurfPins } from '@/api/turf-pins'

jest.mock('../../api/turf-pins', () => ({ __esModule: true, clearItemTurfPins: jest.fn() }))

// lib/item.js is browser-shared, so it cannot import Prisma for DbNull: the
// caller passes the sentinel. The media columns are Json? — a JS null there is
// persisted as JSON null, which is still a non-NULL column value — and the row
// must be updated exactly once: the search-index trigger fires per UPDATE.
const SENTINEL = { prisma__type: 'dbNull' }

const stubTx = () => ({
  $queryRaw: jest.fn(async () => [{ id: 5, userId: 7, text: 'body', title: 'a title', url: 'https://example.com', pollCost: null, bio: false }]),
  $executeRaw: jest.fn(async () => 1),
  item: { update: jest.fn(async (args) => args) },
  reminder: { deleteMany: jest.fn() }
})
const stubModels = tx => ({ $transaction: jest.fn(async fn => fn(tx)), $queryRaw: jest.fn(), reminder: { deleteMany: jest.fn() } })

beforeEach(() => jest.clearAllMocks())

test('deletion clears the media map and the tweet preview to SQL NULL in its single row update', async () => {
  const tx = stubTx()

  await deleteItemByAuthor({ models: stubModels(tx), id: 5, dbNull: SENTINEL })

  expect(tx.item.update).toHaveBeenCalledTimes(1)
  expect(tx.item.update).toHaveBeenCalledWith({
    where: { id: 5 },
    data: {
      deletedAt: expect.any(Date),
      addendumText: null,
      addendumUpdatedAt: null,
      addendumRevision: { increment: 1 },
      text: '*deleted by author*',
      title: 'deleted by author',
      url: null,
      imgproxyUrls: SENTINEL,
      xPreview: SENTINEL
    }
  })
  // no second statement touches the row
  expect(tx.$executeRaw).not.toHaveBeenCalled()
})

test('a missing dbNull is refused with a TypeError before anything runs', async () => {
  for (const dbNull of [undefined, null]) {
    const tx = stubTx()
    const models = stubModels(tx)
    const deletion = deleteItemByAuthor({ models, id: 5, dbNull })

    await expect(deletion).rejects.toThrow(TypeError)
    await expect(deletion).rejects.toThrow(/dbNull/)
    expect(models.$transaction).not.toHaveBeenCalled()
    expect(tx.$queryRaw).not.toHaveBeenCalled()
    expect(tx.$executeRaw).not.toHaveBeenCalled()
    expect(tx.item.update).not.toHaveBeenCalled()
    expect(clearItemTurfPins).not.toHaveBeenCalled()
  }
})

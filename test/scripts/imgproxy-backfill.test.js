/* eslint-env jest */
// The imgproxy backfill is an operator script: it must never rewrite a row that
// was deleted (soft-deleted to its tombstone) — neither one already deleted when
// the page is read nor one deleted while the URL extraction is in flight.
import { backfillImgproxyUrls } from '../../scripts/imgproxy'

// worker/imgproxy pulls the markdown pipeline (ESM-only mdast); the backfill's
// row handling is what this suite pins, so stub the URL builder.
jest.mock('../../worker/imgproxy', () => ({ __esModule: true, createImgproxyUrls: jest.fn(async () => ({})) }))

const page = (rows) => {
  const findMany = jest.fn()
  for (const row of rows) findMany.mockResolvedValueOnce(row)
  return findMany
}

test('the backfill selects only live rows', async () => {
  const models = {
    item: {
      findMany: page([[], []]),
      updateMany: jest.fn(),
      update: jest.fn()
    }
  }
  await backfillImgproxyUrls({ models, createUrls: async () => ({}) })
  const where = models.item.findMany.mock.calls[0][0].where
  expect(where.deletedAt).toBeNull()
  expect(models.item.update).not.toHaveBeenCalled()
  expect(models.item.updateMany).not.toHaveBeenCalled()
})

test('a row deleted while its URLs are being extracted is not updated', async () => {
  const models = {
    item: {
      findMany: page([[{ id: 7, text: 'a [link](https://example.com)' }], []]),
      updateMany: jest.fn(async () => ({ count: 0 })),
      update: jest.fn()
    }
  }
  const createUrls = jest.fn(async () => ({ '/uploads/1': 'signed' }))
  await backfillImgproxyUrls({ models, createUrls })
  expect(createUrls).toHaveBeenCalled()
  // the write is conditional on the row still being live
  expect(models.item.updateMany).toHaveBeenCalledWith({
    where: { id: 7, deletedAt: null },
    data: { imgproxyUrls: { '/uploads/1': 'signed' } }
  })
  expect(models.item.update).not.toHaveBeenCalled()
})

test('a live row is still backfilled', async () => {
  const models = {
    item: {
      findMany: page([[{ id: 8, text: 'a [link](https://example.com)' }], []]),
      updateMany: jest.fn(async () => ({ count: 1 })),
      update: jest.fn()
    }
  }
  await backfillImgproxyUrls({ models, createUrls: async () => ({ '/uploads/2': 'signed' }) })
  expect(models.item.updateMany).toHaveBeenCalledWith({
    where: { id: 8, deletedAt: null },
    data: { imgproxyUrls: { '/uploads/2': 'signed' } }
  })
})

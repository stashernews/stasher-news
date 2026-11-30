/* eslint-env jest */
// detach-unpaid-upload rewrites Item.text/imgproxyUrls to strip one upload.
// Deletion writers blank those columns to a tombstone under the same row; the
// script must refuse to rewrite a deleted row, and it must compute the stripped
// values from the row it locked — a stale pre-transaction read can resurrect
// text the deletion just cleared.
import { detachUnpaidUpload } from '../../scripts/detach-unpaid-upload'

jest.mock('../../api/s3', () => ({ __esModule: true, deleteObjects: jest.fn(async () => {}) }))

const { deleteObjects } = require('../../api/s3')

const ITEM = 42
const UPLOAD = 123

function fixture ({ locked, itemUploadMissing = false, uploadMissing = false } = {}) {
  const tx = {
    $queryRaw: jest.fn(async () => (locked ? [locked] : [])),
    itemUpload: { delete: jest.fn(async () => {}) },
    item: { update: jest.fn(async () => {}) }
  }
  const models = {
    itemUpload: { findUnique: jest.fn(async () => (itemUploadMissing ? null : { itemId: ITEM, uploadId: UPLOAD })) },
    upload: {
      findUnique: jest.fn(async () => (uploadMissing ? null : { id: UPLOAD, paid: false })),
      delete: jest.fn(async () => {})
    },
    item: { findUnique: jest.fn(async () => ({ id: ITEM, text: 'a stale read', imgproxyUrls: {} })) },
    $transaction: jest.fn(async fn => fn(tx))
  }
  return { models, tx }
}

beforeEach(() => jest.clearAllMocks())

test('a deleted item is refused: nothing is written or deleted', async () => {
  const { models, tx } = fixture({
    locked: { id: ITEM, text: '*deleted by author*', imgproxyUrls: null, deletedAt: new Date() }
  })
  await expect(detachUnpaidUpload({ models, itemId: ITEM, uploadId: UPLOAD }))
    .rejects.toThrow(/deleted/)
  expect(tx.$queryRaw).toHaveBeenCalledTimes(1)
  expect(tx.itemUpload.delete).not.toHaveBeenCalled()
  expect(tx.item.update).not.toHaveBeenCalled()
  expect(deleteObjects).not.toHaveBeenCalled()
  expect(models.upload.delete).not.toHaveBeenCalled()
})

test('a live item still detaches, from the row read under the lock', async () => {
  const { models, tx } = fixture({
    locked: {
      id: ITEM,
      text: 'before ![clip](/uploads/123) after',
      imgproxyUrls: { '/uploads/123': 'signed', '/uploads/456': 'other' },
      deletedAt: null
    }
  })
  const out = await detachUnpaidUpload({ models, itemId: ITEM, uploadId: UPLOAD })
  // the row is locked before it is read and before anything is written
  const [sql, ...args] = tx.$queryRaw.mock.calls[0]
  expect(Array.isArray(sql) ? sql.join('') : sql.text).toContain('FOR NO KEY UPDATE')
  expect(args).toContain(ITEM)
  expect(tx.itemUpload.delete).toHaveBeenCalledWith({ where: { itemId_uploadId: { itemId: ITEM, uploadId: UPLOAD } } })
  expect(tx.item.update).toHaveBeenCalledWith({
    where: { id: ITEM },
    data: {
      text: 'before  after',
      imgproxyUrls: { '/uploads/456': 'other' }
    }
  })
  expect(out.text).toBe('before  after')
  expect(deleteObjects).toHaveBeenCalledWith([UPLOAD])
  expect(models.upload.delete).toHaveBeenCalledWith({ where: { id: UPLOAD } })
})

test('an item that vanished is refused', async () => {
  const { models, tx } = fixture({ locked: null })
  await expect(detachUnpaidUpload({ models, itemId: ITEM, uploadId: UPLOAD }))
    .rejects.toThrow(/not found/)
  expect(tx.itemUpload.delete).not.toHaveBeenCalled()
  expect(tx.item.update).not.toHaveBeenCalled()
})

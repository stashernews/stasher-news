/* eslint-env jest */
import { deleteItemByAuthor } from '@/lib/item'

jest.mock('../../api/turf-pins', () => ({
  __esModule: true,
  clearItemTurfPins: jest.fn(async () => {})
}))

const DB_NULL = Symbol('DbNull')

function makeModels (itemRow) {
  let updatedData = null
  const models = {
    getUpdatedData: () => updatedData,
    $transaction: async fn => fn({
      $queryRaw: jest.fn(async (strings) => {
        const sql = strings.join('?')
        if (sql.includes('FROM "Ama"')) return []
        if (sql.includes('FROM "Item"')) return [itemRow]
        if (sql.includes('FROM "ItemSub"')) return []
        return []
      }),
      item: {
        update: jest.fn(async ({ data }) => {
          updatedData = data
          return { id: itemRow.id, ...data }
        })
      },
      reminder: {
        deleteMany: jest.fn(async () => {})
      }
    })
  }
  return models
}

describe('deleteItemByAuthor noteId clearing', () => {
  it('clears noteId when deleting an unpaid PENDING_FEE item', async () => {
    const models = makeModels({
      id: 101,
      userId: 7,
      text: 'body',
      title: 'title',
      url: null,
      pollCost: null,
      bio: false,
      feeStatus: 'PENDING_FEE'
    })
    await deleteItemByAuthor({ models, id: 101, dbNull: DB_NULL })
    expect(models.getUpdatedData()).toHaveProperty('noteId', null)
  })

  it('preserves noteId when deleting a paid item', async () => {
    const models = makeModels({
      id: 102,
      userId: 7,
      text: 'body',
      title: 'title',
      url: null,
      pollCost: null,
      bio: false,
      feeStatus: 'FEE_PAID'
    })
    await deleteItemByAuthor({ models, id: 102, dbNull: DB_NULL })
    expect(models.getUpdatedData()).not.toHaveProperty('noteId')
  })
})

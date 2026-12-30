/* eslint-env jest */
import { runAbandonFeeItemsOnce } from '@/worker/abandonFeeItems'

test('abandonment SQL clears noteId only for freshly abandoned rows', async () => {
  const capturedSql = []
  const models = {
    item: {
      findMany: jest.fn(async () => [{ id: 123, feePayInId: 456, userId: 7 }])
    },
    pendingItemUpdate: {
      findMany: jest.fn(async () => [])
    },
    $transaction: async fn => fn({
      $queryRaw: jest.fn(async (strings) => {
        const sql = strings.join('?')
        capturedSql.push(sql)
        if (sql.includes('UPDATE "Item"')) {
          return [{ id: 123, feePayInId: 456 }]
        }
        return []
      }),
      payIn: { delete: jest.fn(async () => {}) },
      reminder: { deleteMany: jest.fn(async () => {}) }
    })
  }

  const result = await runAbandonFeeItemsOnce({ models })
  expect(result.abandoned).toBe(1)
  const updateSql = capturedSql.find(s => s.includes('UPDATE "Item"'))
  expect(updateSql).toContain('"noteId" = CASE WHEN "deletedAt" IS NULL THEN NULL ELSE "noteId" END')
})

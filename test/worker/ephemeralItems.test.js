/* eslint-env jest */
// The deleteItem pg-boss job is the second caller of deleteItemByAuthor, which
// requires Prisma's DbNull sentinel (the resolver caller is pinned in
// test/api/resolvers/item-delete-item-sentinel.test.js).
import { Prisma } from '@prisma/client'
import { deleteItem } from '@/worker/ephemeralItems'
import { deleteItemByAuthor } from '@/lib/item'

// the deletion itself is covered by test/lib/item-delete-media(.db).test.js
jest.mock('../../lib/item', () => ({
  __esModule: true,
  ...jest.requireActual('../../lib/item'),
  deleteItemByAuthor: jest.fn()
}))

test('the deleteItem job hands the author deletion the SQL NULL sentinel', async () => {
  const models = {}
  await deleteItem({ data: { id: 5 }, models })

  expect(deleteItemByAuthor).toHaveBeenCalledTimes(1)
  const args = deleteItemByAuthor.mock.calls[0][0]
  expect(args).toEqual({ models, id: 5, dbNull: Prisma.DbNull })
  expect(Object.keys(args).sort()).toEqual(['dbNull', 'id', 'models'])
  // by identity, not by shape: Prisma recognises its own sentinel object
  expect(args.dbNull).toBe(Prisma.DbNull)
  expect(args.models).toBe(models)
})

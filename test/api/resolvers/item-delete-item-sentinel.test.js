/* eslint-env jest */
// Both callers of deleteItemByAuthor must supply Prisma's DbNull sentinel: the
// function refuses to run without it (test/lib/item-delete-media.test.js), and
// the sentinel is what clears the media columns to SQL NULL rather than JSON
// null (test/lib/item-delete-media.db.test.js). This pins the resolver caller's
// argument; the worker caller is pinned in test/worker/ephemeralItems.test.js.
import { Prisma } from '@prisma/client'
import resolvers from '@/api/resolvers/item'
import { deleteItemByAuthor } from '@/lib/item'

jest.mock('../../../components/editor', () => ({ __esModule: true, SNEditor: 'textarea' }))
jest.mock('../../../api/payIn', () => ({ __esModule: true, default: {} }))
jest.mock('../../../lib/lexical/server/html', () => ({ __esModule: true, lexicalHTMLGenerator: async () => '' }))
// the deletion itself is covered elsewhere; here only what reaches it matters
jest.mock('../../../lib/item', () => ({
  __esModule: true,
  ...jest.requireActual('../../../lib/item'),
  deleteItemByAuthor: jest.fn()
}))

const ownPost = () => ({ item: { findUnique: async () => ({ id: 5, userId: 7, bio: false }) } })

beforeEach(() => jest.clearAllMocks())

test('deleteItem hands the author deletion the SQL NULL sentinel', async () => {
  const models = ownPost()
  // deleteItem(id: ID): the id arrives as a string and is passed on as given
  await resolvers.Mutation.deleteItem(null, { id: '5' }, { me: { id: 7 }, models })

  expect(deleteItemByAuthor).toHaveBeenCalledTimes(1)
  const args = deleteItemByAuthor.mock.calls[0][0]
  expect(args).toEqual({ models, id: '5', dbNull: Prisma.DbNull })
  expect(Object.keys(args).sort()).toEqual(['dbNull', 'id', 'models'])
  // by identity, not by shape: Prisma recognises its own sentinel object
  expect(args.dbNull).toBe(Prisma.DbNull)
  expect(args.models).toBe(models)
})

test('deleteItem never reaches the deletion for a caller who may not delete', async () => {
  const models = ownPost()
  await expect(resolvers.Mutation.deleteItem(null, { id: '5' }, { me: { id: 8 }, models }))
    .rejects.toThrow('item does not belong to you')
  await expect(resolvers.Mutation.deleteItem(null, { id: '5' }, { me: null, models }))
    .rejects.toThrow('item does not belong to you')
  expect(deleteItemByAuthor).not.toHaveBeenCalled()
})

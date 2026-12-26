/* eslint-env jest */
import resolvers from '@/api/resolvers/item'

jest.mock('../../../components/editor', () => ({ __esModule: true, SNEditor: 'textarea' }))
jest.mock('../../../api/payIn', () => ({ __esModule: true, default: {} }))
jest.mock('../../../lib/lexical/server/html', () => ({ __esModule: true, lexicalHTMLGenerator: async () => '' }))

test('logged-out bookmarks query returns empty list when hideBookmarks is true', async () => {
  const models = {
    user: { findUnique: jest.fn().mockResolvedValue({ id: 9, name: 'alice', hideBookmarks: true }) },
    $queryRawUnsafe: jest.fn().mockResolvedValue([])
  }
  const result = await resolvers.Query.items(
    null,
    { sort: 'user', type: 'bookmarks', name: 'alice' },
    { me: null, models, userLoader: { load: jest.fn() } }
  )
  expect(result).toEqual({ cursor: null, items: [], pins: [] })
  expect(models.$queryRawUnsafe).not.toHaveBeenCalled()
})

test('owner bookmarks query is not blocked when hideBookmarks is true', async () => {
  const models = {
    user: { findUnique: jest.fn().mockResolvedValue({ id: 9, name: 'alice', hideBookmarks: true }) },
    $queryRawUnsafe: jest.fn().mockResolvedValue([])
  }
  await resolvers.Query.items(
    null,
    { sort: 'user', type: 'bookmarks', name: 'alice' },
    { me: { id: 9, name: 'alice-renamed' }, models, userLoader: { load: jest.fn().mockResolvedValue({ nsfwMode: false }) } }
  )
  expect(models.$queryRawUnsafe).toHaveBeenCalled()
})

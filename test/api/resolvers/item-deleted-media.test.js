/* eslint-env jest */
import resolvers from '@/api/resolvers/item'

jest.mock('../../../components/editor', () => ({ __esModule: true, SNEditor: 'textarea' }))
jest.mock('../../../api/payIn', () => ({ __esModule: true, default: {} }))
jest.mock('../../../lib/lexical/server/html', () => ({ __esModule: true, lexicalHTMLGenerator: async () => '' }))

test('a deleted item exposes no media map and no tweet preview, whatever is stored', async () => {
  const item = { id: 5, deletedAt: new Date(), imgproxyUrls: { 'https://example.com/a.png': { width: 1 } }, xPreview: { text: 'a tweet' } }
  await expect(resolvers.Item.imgproxyUrls(item, null, { models: {}, me: null })).resolves.toBeNull()
  await expect(resolvers.Item.xPreview(item, null, { models: {}, me: null })).resolves.toBeNull()
})

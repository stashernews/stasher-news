/* eslint-env jest */
import resolvers, { updateItem } from '@/api/resolvers/item'
import { GqlAuthenticationError } from '@/lib/error'

jest.mock('../../../components/editor', () => ({ __esModule: true, SNEditor: 'textarea' }))
jest.mock('../../../api/payIn', () => ({ __esModule: true, default: {} }))
jest.mock('../../../lib/lexical/server/html', () => ({ __esModule: true, lexicalHTMLGenerator: async () => '' }))

const anonPost = () => ({ item: { findUnique: async () => ({ id: 5, userId: 27, bio: false, itemPayIns: [] }) } })

test('a session naming the placeholder cannot delete an anonymous post', async () => {
  await expect(resolvers.Mutation.deleteItem(null, { id: 5 }, { me: { id: 27 }, models: anonPost() }))
    .rejects.toThrow(GqlAuthenticationError)
})

test('a session naming the placeholder cannot edit an anonymous post', async () => {
  await expect(updateItem(null, { id: 5, text: 'x' }, { me: { id: 27 }, models: anonPost() }))
    .rejects.toThrow(GqlAuthenticationError)
})

test('a signed-out caller still gets the ownership error, not an authentication error', async () => {
  await expect(resolvers.Mutation.deleteItem(null, { id: 5 }, { me: null, models: anonPost() }))
    .rejects.toThrow('item does not belong to you')
})

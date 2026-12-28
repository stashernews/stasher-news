/* eslint-env jest */
import { updateItem } from '@/api/resolvers/item'
import { BIO_UPDATE_LIMIT, ITEM_UPDATE_LIMIT } from '@/api/payIn/itemUpdateAllowance'
import { MAX_BIO_TEXT_LENGTH } from '@/lib/constants'
import { GqlInputError } from '@/lib/error'
import { __resetForTests } from '@/lib/rate-limit'

jest.mock('../../../components/editor', () => ({
  __esModule: true,
  SNEditor: 'textarea'
}))

jest.mock('../../../api/payIn', () => ({
  __esModule: true,
  default: jest.fn(async (_type, item) => item)
}))

jest.mock('../../../lib/lexical/server/html', () => ({
  __esModule: true,
  lexicalHTMLGenerator: async () => ''
}))

const bioRow = {
  id: 5,
  userId: 7,
  bio: true,
  parentId: null,
  subNames: [],
  deletedAt: null,
  itemPayIns: []
}

const models = () => ({
  item: { findUnique: async () => bioRow },
  user: { findUnique: async () => ({ id: 7, name: 'alice', bioId: 5 }) },
  ama: { findFirst: async () => null },
  siteSettings: { findUnique: async () => ({ itemEditSeconds: 600 }) }
})

beforeEach(() => {
  __resetForTests()
})

test('updateItem rejects oversized bio text regardless of caller mutation', async () => {
  await expect(
    updateItem(null, { id: 5, text: 'a'.repeat(MAX_BIO_TEXT_LENGTH + 1) }, { me: { id: 7 }, models: models() })
  ).rejects.toThrow(GqlInputError)
})

test('updateItem trims valid bio text and enforces bioSchema', async () => {
  const exact = 'b'.repeat(MAX_BIO_TEXT_LENGTH)
  const res = await updateItem(null, { id: 5, text: `  ${exact}  ` }, { me: { id: 7 }, models: models() })
  expect(res.text).toBe(exact)
})

test('updateItem rejects empty bio text', async () => {
  await expect(
    updateItem(null, { id: 5, text: '   ' }, { me: { id: 7 }, models: models() })
  ).rejects.toThrow(GqlInputError)
})

test('updateItem enforces bio and regular edit rate limits separately', async () => {
  for (let i = 0; i < BIO_UPDATE_LIMIT; i++) {
    await expect(updateItem(null, { id: 5, text: `bio ${i}` }, { me: { id: 7 }, models: models() })).resolves.toBeTruthy()
  }
  await expect(updateItem(null, { id: 5, text: 'one too many' }, { me: { id: 7 }, models: models() }))
    .rejects.toThrow('too many bio updates')

  const postRow = { ...bioRow, id: 6, bio: false }
  const postModels = {
    item: { findUnique: async () => postRow },
    user: { findUnique: async () => ({ id: 7, name: 'alice', bioId: 5 }) },
    ama: { findFirst: async () => null },
    siteSettings: { findUnique: async () => ({ itemEditSeconds: 600 }) }
  }
  for (let i = 0; i < ITEM_UPDATE_LIMIT; i++) {
    await expect(updateItem(null, { id: 6, text: `edit ${i}` }, { me: { id: 7 }, models: postModels })).resolves.toBeTruthy()
  }
  await expect(updateItem(null, { id: 6, text: 'one too many' }, { me: { id: 7 }, models: postModels }))
    .rejects.toThrow('too many item edits')
})

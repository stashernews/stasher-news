/* eslint-env jest */

// A link post quoting one of our items may only point at an item that exists
// and isn't deleted, except that an edit may keep a quote it already has.
import resolvers from '@/api/resolvers/item'

jest.mock('../../../components/editor', () => ({
  __esModule: true,
  SNEditor: 'textarea'
}))

jest.mock('../../../api/payIn', () => ({
  __esModule: true,
  default: {}
}))

jest.mock('../../../lib/lexical/server/html', () => ({
  __esModule: true,
  lexicalHTMLGenerator: async () => ''
}))

const NOT_QUOTABLE = "that post or comment can't be quoted"

beforeAll(() => { process.env.NEXT_PUBLIC_URL = 'https://stasher.news' })

// quotedRows: what the visible-item lookup returns; storedUrl: the edited post's url
function ctx ({ quotedRows = [], storedUrl = null } = {}) {
  return {
    me: { id: 7 },
    headers: {},
    models: {
      $queryRawUnsafe: jest.fn(async () => quotedRows),
      item: { findUnique: jest.fn(async () => ({ url: storedUrl })) }
    }
  }
}

describe('upsertLink quotes', () => {
  test('rejects a quote of an item the author cannot see', async () => {
    await expect(resolvers.Mutation.upsertLink(null,
      { subNames: ['tech'], title: 't', url: 'https://stasher.news/items/5' }, ctx()))
      .rejects.toThrow(NOT_QUOTABLE)
  })

  test('rejects a new quote of a deleted item, found through a referral comment link', async () => {
    const c = ctx({ quotedRows: [{ id: 6, deletedAt: new Date() }] })
    await expect(resolvers.Mutation.upsertLink(null,
      { subNames: ['tech'], title: 't', url: 'https://stasher.news/items/5/r/sam?commentId=6' }, c))
      .rejects.toThrow(NOT_QUOTABLE)
    // the comment, not its post, is the quoted item
    expect(c.models.$queryRawUnsafe.mock.calls[0][0]).toContain('VALUES (6, 0)')
  })

  test('rejects an edit that switches its quote to a deleted item', async () => {
    const c = ctx({ quotedRows: [{ id: 8, deletedAt: new Date() }], storedUrl: 'https://stasher.news/items/5' })
    await expect(resolvers.Mutation.upsertLink(null,
      { id: '9', subNames: ['tech'], title: 't', url: 'https://stasher.news/items/8' }, c))
      .rejects.toThrow(NOT_QUOTABLE)
  })

  test('rejects a new quote of the viewer’s own unpublished post', async () => {
    const c = ctx({ quotedRows: [{ id: 8, deletedAt: null, feeStatus: 'PENDING_FEE' }] })
    await expect(resolvers.Mutation.upsertLink(null,
      { subNames: ['tech'], title: 't', url: 'https://stasher.news/items/8' }, c))
      .rejects.toThrow(NOT_QUOTABLE)
  })

  test.each([
    { status: 'STOPPED' },
    { bountyPiconeros: 500n, bountyStatus: 'UNFUNDED' }
  ])('rejects a new quote of an owner-only item (%o)', async (state) => {
    const c = ctx({ quotedRows: [{ id: 8, ...state }] })
    await expect(resolvers.Mutation.upsertLink(null,
      { title: 'my quote', url: 'https://stasher.news/items/8' }, c)).rejects.toThrow(NOT_QUOTABLE)
  })

  test('validates a scheme-less configured mirror quote as an item link', async () => {
    const previousHost = process.env.ONION_HOST
    process.env.ONION_HOST = `${'a'.repeat(56)}.onion`
    try {
      const c = ctx({ quotedRows: [{ id: 8, deletedAt: new Date() }] })
      await expect(resolvers.Mutation.upsertLink(null,
        { title: 'my quote', url: `${process.env.ONION_HOST}/items/8` }, c)).rejects.toThrow(NOT_QUOTABLE)
    } finally {
      if (previousHost == null) delete process.env.ONION_HOST
      else process.env.ONION_HOST = previousHost
    }
  })

  test('lets an edit keep its quote of a since-deleted item', async () => {
    const c = ctx({ quotedRows: [{ id: 5, deletedAt: new Date() }], storedUrl: 'https://stasher.news/items/5' })
    // later steps fail on the stub models; only the quote check is under test
    await expect(resolvers.Mutation.upsertLink(null,
      { id: '9', subNames: ['tech'], title: 't', url: 'https://stasher.news/items/5' }, c))
      .rejects.not.toThrow(NOT_QUOTABLE)
  })

  test('validates a change from a legacy link to a quote of the same item', async () => {
    const c = ctx({ quotedRows: [{ id: 5, deletedAt: new Date() }], storedUrl: 'https://stasher.news/items/5/r/sam' })
    await expect(resolvers.Mutation.upsertLink(null,
      { id: '9', subNames: ['tech'], title: 't', url: 'https://stasher.news/items/5' }, c))
      .rejects.toThrow(NOT_QUOTABLE)
  })

  test('validates single- and double-wrapped imgproxy quote urls against quote rules', async () => {
    const previousImgproxy = process.env.NEXT_PUBLIC_IMGPROXY_URL
    process.env.NEXT_PUBLIC_IMGPROXY_URL = 'https://imgproxy.example'
    const wrap = (src) => `https://imgproxy.example/sig/plain/${Buffer.from(src, 'utf8').toString('base64url')}`
    try {
      const target = 'https://stasher.news/items/8'
      for (const url of [wrap(target), wrap(wrap(target))]) {
        const c = ctx({ quotedRows: [{ id: 8, deletedAt: new Date() }] })
        await expect(resolvers.Mutation.upsertLink(null,
          { subNames: ['tech'], title: 't', url }, c))
          .rejects.toThrow(NOT_QUOTABLE)
      }
    } finally {
      if (previousImgproxy == null) delete process.env.NEXT_PUBLIC_IMGPROXY_URL
      else process.env.NEXT_PUBLIC_IMGPROXY_URL = previousImgproxy
    }
  })
})

test('a noncanonical legacy link does not render a quote card', async () => {
  const load = jest.fn(async () => ({ id: 8 }))
  const item = { url: 'https://stasher.news/items/8/r/sam', subNames: ['tech'], parentId: null }
  await expect(resolvers.Item.quotedItem(item, {}, { quotedItemLoader: { load } })).resolves.toBeNull()
})

test('a job application link does not render a quote card', async () => {
  const load = jest.fn(async () => ({ id: 8 }))
  const item = { url: 'https://stasher.news/items/8', subNames: ['jobs'], parentId: null }
  await expect(resolvers.Item.quotedItem(item, {}, { quotedItemLoader: { load } })).resolves.toBeNull()
})

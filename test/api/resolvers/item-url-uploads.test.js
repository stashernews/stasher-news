/* eslint-env jest */
const MEDIA_BASE = 'https://media.example/uploads'
const IMGPROXY_BASE = 'https://imgproxy.example'
process.env.NEXT_PUBLIC_MEDIA_URL = MEDIA_BASE
process.env.NEXT_PUBLIC_IMGPROXY_URL = IMGPROXY_BASE

jest.mock('../../../components/editor', () => ({ __esModule: true, SNEditor: 'textarea' }))
jest.mock('../../../api/payIn', () => ({ __esModule: true, default: jest.fn(async (_type, item) => item) }))
jest.mock('../../../api/payIn/itemCreateAllowance', () => ({ __esModule: true, assertItemCreateAllowance: async () => {} }))
jest.mock('../../../lib/lexical/server/mentions', () => ({ __esModule: true, extractMentions: () => ({ userNames: [], itemIds: [] }) }))
jest.mock('../../../lib/lexical/server/html', () => ({ __esModule: true, lexicalHTMLGenerator: async () => '' }))

const pay = require('../../../api/payIn').default
const { createItem, updateItem } = require('../../../api/resolvers/item')
const { applyItemUpdate } = require('../../../api/payIn/types/itemUpdate')

function signedProxyUrl (source) {
  const b64 = Buffer.from(source, 'utf8').toString('base64url')
  return `${IMGPROXY_BASE}/sig/plain/${b64}`
}

beforeEach(() => {
  pay.mockClear()
})

test('createItem and updateItem canonicalize imgproxy urls and extract uploadIds from both text and url', async () => {
  const textUpload = `${MEDIA_BASE}/11`
  const urlUpload = `${MEDIA_BASE}/22`
  const sharedUpload = `${MEDIA_BASE}/33`
  const me = { id: 7 }
  const models = {
    item: {
      findUnique: async () => ({
        id: 50,
        userId: 7,
        bio: false,
        parentId: null,
        deletedAt: null,
        bountyStatus: 'UNFUNDED',
        bountyPiconeros: 0n,
        createdAt: new Date(),
        subNames: [],
        itemPayIns: [{ payIn: { payInState: 'PAID', createdAt: new Date() } }]
      })
    },
    itemPayIn: {
      findFirst: async () => ({ payIn: { payInState: 'PAID', createdAt: new Date() } })
    },
    user: { findUnique: async () => ({ id: 7, name: 'alice', bioId: null }) },
    siteSettings: { findUnique: async () => ({ itemEditSeconds: 600 }) },
    ama: { findFirst: async () => null }
  }

  const created = await createItem(null, {
    title: 'video link',
    text: `see ![](${signedProxyUrl(textUpload)}) and ![](${sharedUpload})`,
    url: signedProxyUrl(urlUpload)
  }, { me, models, headers: {} })
  expect(created.text).toBe(`see ![](${textUpload}) and ![](${sharedUpload})`)
  expect(created.url).toBe(urlUpload)
  expect(created.uploadIds).toEqual([11, 33, 22])

  const updated = await updateItem(null, {
    id: 50,
    text: `see ![](${signedProxyUrl(textUpload)})`,
    url: signedProxyUrl(urlUpload)
  }, { me, models })
  expect(updated.text).toBe(`see ![](${textUpload})`)
  expect(updated.url).toBe(urlUpload)
  expect(updated.uploadIds).toEqual([11, 22])
})

test('applyItemUpdate preserves existing url uploads on text-only edits and reconciles url-only edits', async () => {
  const txBase = (old) => {
    const update = jest.fn(async ({ data }) => ({ id: old.id, ...old, ...data, updatedAt: new Date() }))
    return {
      update,
      tx: {
        item: { findUnique: async () => old, update },
        itemMention: { updateMany: async () => ({}) },
        upload: { findMany: async () => [] },
        $executeRaw: jest.fn().mockResolvedValue(1),
        $queryRaw: jest.fn().mockResolvedValue([]),
        $queryRawUnsafe: jest.fn().mockResolvedValue([]),
        reminder: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) }
      }
    }
  }

  // Text-only edit on a link post keeps the upload referenced by old.url.
  const textOnly = txBase({
    id: 1,
    userId: 7,
    text: `old ![](${MEDIA_BASE}/10)`,
    url: `${MEDIA_BASE}/20`,
    subNames: [],
    deletedAt: null,
    itemUploads: [{ uploadId: 10 }, { uploadId: 20 }],
    mentions: [],
    itemReferrers: [],
    threadSubscriptions: []
  })
  await applyItemUpdate(textOnly.tx, { piconeros: 0n }, { id: 1, userId: 7, text: `new ![](${MEDIA_BASE}/11)`, uploadIds: [11] })
  expect(textOnly.update.mock.calls[0][0].data.itemUploads).toEqual({
    create: [{ uploadId: 11 }],
    deleteMany: { uploadId: { in: [10] } }
  })

  // URL-only edit adds the new url upload while keeping old.text's upload.
  const urlOnly = txBase({
    id: 2,
    userId: 7,
    text: `keep ![](${MEDIA_BASE}/10)`,
    url: `${MEDIA_BASE}/20`,
    subNames: [],
    deletedAt: null,
    itemUploads: [{ uploadId: 10 }, { uploadId: 20 }],
    mentions: [],
    itemReferrers: [],
    threadSubscriptions: []
  })
  await applyItemUpdate(urlOnly.tx, { piconeros: 0n }, { id: 2, userId: 7, url: `${MEDIA_BASE}/30`, uploadIds: [30] })
  expect(urlOnly.update.mock.calls[0][0].data.itemUploads).toEqual({
    create: [{ uploadId: 30 }],
    deleteMany: { uploadId: { in: [20] } }
  })
})

/* eslint-env jest */
import { applyPendingItemUpdate } from '@/api/payIn/types/itemUpdate'
import { serializePayInArgs } from '@/api/payIn/lib/payInArgs'
import { alert } from '@/lib/alert'
import { UPLOAD_SIZE_MAX_AVATAR } from '@/lib/constants'

// A fee-bearing job edit is stored and applied when its fee is observed. The
// logo binding upsertJob checks at submission must hold again at that point,
// because the stored arguments are applied long after the check ran.

// Same import seams as itemUpdate.bountyAmount.test.js next to this file.
jest.mock('../../../../components/editor', () => ({
  __esModule: true,
  SNEditor: 'textarea'
}))

jest.mock('../../../../api/payIn', () => ({
  __esModule: true,
  default: {}
}))

jest.mock('../../../../lib/lexical/server/html', () => ({
  __esModule: true,
  lexicalHTMLGenerator: async () => ''
}))

jest.mock('../../../../lib/lexical/server/mentions', () => ({
  __esModule: true,
  extractMentions: () => ({ userNames: [], itemIds: [] })
}))

jest.mock('../../../../api/payIn/lib/item', () => ({
  __esModule: true,
  getMentions: async () => [],
  getItemMentions: async () => [],
  withQuotedItemId: itemIds => itemIds,
  getSubs: async () => [],
  performBotBehavior: async () => {}
}))

jest.mock('../../../../api/payIn/lib/upload', () => ({
  __esModule: true,
  getTempImgproxyUrls: async () => ({})
}))

jest.mock('../../../../api/resolvers/item', () => {
  const actual = jest.requireActual('../../../../api/resolvers/item')
  return { ...actual, __esModule: true, getItem: jest.fn(async () => ({})) }
})

jest.mock('../../../../lib/logger', () => ({
  __esModule: true,
  logInfo: jest.fn(),
  logWarn: jest.fn(),
  logError: jest.fn(),
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() }
}))

jest.mock('../../../../lib/alert', () => ({ __esModule: true, alert: jest.fn() }))

const AUTHOR = 7
const job = () => ({
  id: 1,
  userId: AUTHOR,
  text: 'job body',
  subNames: [],
  imgproxyUrls: null,
  mentions: [],
  itemUploads: [],
  itemReferrers: [],
  threadSubscriptions: []
})

// One row per way an upload can fail the binding. VIDEO passes every other
// key, so it isolates the image-only rule.
const OWN = { id: 556, userId: AUTHOR, paid: true, type: 'image/png', size: 1024 }
const FOREIGN = { id: 557, userId: 8, paid: true, type: 'image/png', size: 1024 }
const UNPAID = { id: 558, userId: AUTHOR, paid: false, type: 'image/png', size: 1024 }
const VIDEO = { id: 559, userId: AUTHOR, paid: true, type: 'video/mp4', size: 1024 }
const OVER_CAP = { id: 560, userId: AUTHOR, paid: true, type: 'image/png', size: UPLOAD_SIZE_MAX_AVATAR + 1 }
const UPLOADS = [OWN, FOREIGN, UNPAID, VIDEO, OVER_CAP]

// Answers the captured where the way Prisma would: every key must match.
const satisfies = (where, upload) =>
  where.id === upload.id &&
  where.userId === upload.userId &&
  where.paid === upload.paid &&
  where.type.in.includes(upload.type) &&
  upload.size <= where.size.lte

// The edit carries a text change besides the logo, so a dropped logo must
// leave the text part of the paid edit intact.
const pendingModels = (logo, uploads = UPLOADS) => {
  const row = job()
  const args = { id: row.id, userId: AUTHOR, text: 'edited job', uploadIds: [] }
  if (logo !== undefined) args.uploadId = logo
  const tx = {
    pendingItemUpdate: { deleteMany: jest.fn(async () => ({ count: 1 })) },
    // a dropped edit deletes its fee payIn; an applied one never does
    payIn: { deleteMany: jest.fn(async () => ({ count: 1 })) },
    item: {
      // the lifecycle read selects four columns; applyItemUpdate reads the row
      findUnique: jest.fn(async q => (q.select ? { deletedAt: null, text: row.text, subNames: [], userId: row.userId } : row)),
      update: jest.fn(async () => row)
    },
    upload: { findFirst: jest.fn(async ({ where }) => uploads.find(upload => satisfies(where, upload)) ?? null) },
    $executeRaw: jest.fn(async () => 1)
  }
  const models = {
    pendingItemUpdate: {
      findUnique: async () => ({ id: 5, payInId: 1, itemId: row.id, oldText: row.text, args: serializePayInArgs(args) })
    },
    itemPayIn: { findUnique: async () => ({ item: { mentions: [], itemReferrers: [] } }) },
    tx: null
  }
  models.$transaction = async fn => {
    models.tx = tx
    return fn(tx)
  }
  return models
}

// The payer is not who the logo is checked against: the item's author is.
const payIn = { id: 1, userId: 99, piconeros: 0n }
const writtenData = models => models.tx.item.update.mock.calls[0][0].data

beforeEach(() => jest.clearAllMocks())

describe('applyPendingItemUpdate: the job logo', () => {
  test('keeps a logo that is the author’s own paid image upload within the avatar cap', async () => {
    const models = pendingModels(OWN.id)
    await expect(applyPendingItemUpdate(models, payIn)).resolves.toBe(true)
    expect(writtenData(models).uploadId).toBe(OWN.id)
    expect(writtenData(models).text).toBe('edited job')
    // the binding is checked against the item's author, not the payer
    expect(models.tx.upload.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ id: OWN.id, userId: AUTHOR })
    }))
    expect(alert).not.toHaveBeenCalled()
  })

  test('writes the number it validated when the stored logo id is a numeric string', async () => {
    // Stored arguments are JSON: an id can come back as '556'. The lookup is
    // keyed on the parsed number; the write must carry that same number,
    // never the string that was only validated by coercion.
    const models = pendingModels(String(OWN.id))
    await expect(applyPendingItemUpdate(models, payIn)).resolves.toBe(true)
    expect(models.tx.upload.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ id: OWN.id, userId: AUTHOR })
    }))
    expect(writtenData(models).uploadId).toBe(OWN.id)
    expect(alert).not.toHaveBeenCalled()
  })

  test.each([
    ['another user’s upload', FOREIGN.id],
    ['a missing upload', 999],
    ['an unpaid upload', UNPAID.id],
    ['a video upload', VIDEO.id],
    ['an upload over the avatar cap', OVER_CAP.id],
    ['an id that cannot name an upload', 'abc']
  ])('drops only the logo for %s: the edit applies, nothing is thrown, one alert', async (_, logo) => {
    const models = pendingModels(logo)
    await expect(applyPendingItemUpdate(models, payIn)).resolves.toBe(true)
    const data = writtenData(models)
    expect('uploadId' in data).toBe(false)
    expect(data.text).toBe('edited job')
    // the paid edit is not dropped
    expect(models.tx.payIn.deleteMany).not.toHaveBeenCalled()
    expect(alert).toHaveBeenCalledTimes(1)
    expect(alert).toHaveBeenCalledWith(
      'warn',
      expect.stringContaining('logo'),
      expect.stringContaining(`item ${job().id}`),
      { dedupeKey: 'applyPendingItemUpdate-logo-1' }
    )
  })

  test('an id beyond the 32-bit upload range fails the binding without a lookup', async () => {
    const models = pendingModels(2 ** 31)
    await expect(applyPendingItemUpdate(models, payIn)).resolves.toBe(true)
    expect(models.tx.upload.findFirst).not.toHaveBeenCalled()
    expect('uploadId' in writtenData(models)).toBe(false)
    expect(writtenData(models).text).toBe('edited job')
    expect(models.tx.payIn.deleteMany).not.toHaveBeenCalled()
    expect(alert).toHaveBeenCalledTimes(1)
  })

  test('an edit with no logo does not look one up', async () => {
    const models = pendingModels(undefined)
    await expect(applyPendingItemUpdate(models, payIn)).resolves.toBe(true)
    expect(models.tx.upload.findFirst).not.toHaveBeenCalled()
    expect('uploadId' in writtenData(models)).toBe(false)
    expect(alert).not.toHaveBeenCalled()
  })

  test('a null logo clears it without a lookup', async () => {
    const models = pendingModels(null)
    await expect(applyPendingItemUpdate(models, payIn)).resolves.toBe(true)
    expect(models.tx.upload.findFirst).not.toHaveBeenCalled()
    expect(writtenData(models).uploadId).toBeNull()
    expect(alert).not.toHaveBeenCalled()
  })
})

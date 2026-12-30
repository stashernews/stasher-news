/* eslint-env jest */
import { onBegin, applyItemUpdate } from '@/api/payIn/types/itemUpdate'
import { serializePayInArgs } from '@/api/payIn/lib/payInArgs'

jest.mock('../../lib/lexical/server/mentions', () => ({
  __esModule: true,
  extractMentions: () => ({ userNames: [], itemIds: [] })
}))
jest.mock('../../api/resolvers/item', () => ({
  __esModule: true,
  getItem: jest.fn(async (_p, { id }) => ({ id }))
}))
jest.mock('../../api/monero/feePool', () => ({
  __esModule: true,
  throttleFeeIssuance: jest.fn(),
  resolvePlatformFeeRecipient: jest.fn(),
  reserveFeeSubaddress: jest.fn()
}))
jest.mock('../../lib/webPush', () => ({
  __esModule: true,
  notifyItemMentions: jest.fn(),
  notifyMentions: jest.fn()
}))

const BASE_ITEM = {
  id: 55,
  userId: 7,
  text: 'original text',
  url: 'https://example.com/a',
  title: 'Original',
  status: 'ACTIVE',
  bountyPiconeros: 1_000_000_000n,
  uploadId: 10,
  moneroWallPricePiconeros: 500_000_000n,
  moneroWallThresholdPiconeros: 2_000_000_000n,
  pollExpiresAt: new Date('2027-01-15T12:00:00.000Z'),
  randPollOptions: false,
  company: 'Acme',
  location: 'Remoteville',
  remote: true,
  deletedAt: null,
  subNames: ['monero'],
  threadSubscriptions: [],
  mentions: [],
  itemReferrers: [],
  itemUploads: [],
  bio: false,
  imgproxyUrls: null,
  bountyStatus: 'UNFUNDED',
  moneroWallEnabledAt: new Date('2026-12-01T00:00:00.000Z'),
  parentId: null,
  updatedAt: new Date('2026-12-20T00:00:00.000Z')
}

describe('itemUpdate deferred edit snapshots', () => {
  test('onBegin snapshots non-text item fields including BigInts and dates', async () => {
    let createdPending = null
    const tx = {
      payIn: { findUnique: jest.fn(async () => ({ id: 9, moneroSubaddressMajor: 1, moneroPaymentId: null })) },
      item: { findUnique: jest.fn(async () => ({ ...BASE_ITEM })) },
      pendingItemUpdate: {
        create: jest.fn(async ({ data }) => {
          createdPending = data
          return data
        })
      }
    }

    await onBegin(tx, 9, { id: '55', userId: 7, status: 'STOPPED', bountyPiconeros: 2_000_000_000n })
    expect(createdPending).not.toBeNull()
    expect(createdPending.args.previousContent).toEqual({
      url: 'https://example.com/a',
      title: 'Original',
      status: 'ACTIVE',
      bountyPiconeros: { $bigint: '1000000000' },
      uploadId: 10,
      moneroWallPricePiconeros: { $bigint: '500000000' },
      moneroWallThresholdPiconeros: { $bigint: '2000000000' },
      pollExpiresAt: '2027-01-15T12:00:00.000Z',
      randPollOptions: false,
      company: 'Acme',
      location: 'Remoteville',
      remote: true
    })
  })

  test.each([
    ['status', { status: 'STOPPED' }, { status: 'STOPPED' }],
    ['bountyPiconeros', { bountyPiconeros: 3_000_000_000n }, { bountyPiconeros: 2_000_000_000n }],
    ['uploadId', { uploadId: 99 }, { uploadId: 11 }],
    ['moneroWallPricePiconeros', { moneroWallPricePiconeros: 900_000_000n }, { moneroWallPricePiconeros: 600_000_000n }],
    ['moneroWallThresholdPiconeros', { moneroWallThresholdPiconeros: 3_000_000_000n }, { moneroWallThresholdPiconeros: 2_500_000_000n }],
    ['pollExpiresAt', { pollExpiresAt: new Date('2027-02-01T00:00:00.000Z') }, { pollExpiresAt: new Date('2027-01-20T00:00:00.000Z') }],
    ['randPollOptions', { randPollOptions: true }, { randPollOptions: true }],
    ['company', { company: 'NewCo' }, { company: 'OtherCo' }],
    ['location', { location: 'Berlin' }, { location: 'Zurich' }],
    ['remote', { remote: false }, { remote: false }]
  ])('applyItemUpdate rejects stale deferred edit when %s changed concurrently', async (field, editPatch, concurrentPatch) => {
    const previousContent = {
      url: BASE_ITEM.url,
      title: BASE_ITEM.title,
      status: BASE_ITEM.status,
      bountyPiconeros: BASE_ITEM.bountyPiconeros,
      uploadId: BASE_ITEM.uploadId,
      moneroWallPricePiconeros: BASE_ITEM.moneroWallPricePiconeros,
      moneroWallThresholdPiconeros: BASE_ITEM.moneroWallThresholdPiconeros,
      pollExpiresAt: BASE_ITEM.pollExpiresAt.toISOString(),
      randPollOptions: BASE_ITEM.randPollOptions,
      company: BASE_ITEM.company,
      location: BASE_ITEM.location,
      remote: BASE_ITEM.remote
    }
    const pending = {
      oldText: BASE_ITEM.text,
      createdAt: new Date('2026-12-20T00:00:00.000Z'),
      args: serializePayInArgs({ id: '55', userId: 7, ...editPatch, previousContent })
    }
    const tx = {
      item: { findUnique: jest.fn(async () => ({ ...BASE_ITEM, ...concurrentPatch })) }
    }

    await expect(
      applyItemUpdate(tx, { piconeros: 0n }, { id: '55', userId: 7, ...editPatch }, pending)
    ).rejects.toThrow('item changed while edit was pending')
  })

  test('applyItemUpdate permits matching BigInt and Date snapshot values', async () => {
    const previousContent = {
      url: BASE_ITEM.url,
      title: BASE_ITEM.title,
      status: BASE_ITEM.status,
      bountyPiconeros: BASE_ITEM.bountyPiconeros,
      uploadId: BASE_ITEM.uploadId,
      moneroWallPricePiconeros: BASE_ITEM.moneroWallPricePiconeros,
      moneroWallThresholdPiconeros: BASE_ITEM.moneroWallThresholdPiconeros,
      pollExpiresAt: BASE_ITEM.pollExpiresAt.toISOString(),
      randPollOptions: BASE_ITEM.randPollOptions
    }
    const editArgs = { id: '55', userId: 7, bountyPiconeros: 2_000_000_000n, pollExpiresAt: new Date('2027-02-01T00:00:00.000Z') }
    const pending = {
      oldText: BASE_ITEM.text,
      createdAt: new Date('2026-12-20T00:00:00.000Z'),
      args: serializePayInArgs({ ...editArgs, previousContent })
    }
    const tx = {
      item: {
        findUnique: jest.fn(async () => ({ ...BASE_ITEM })),
        update: jest.fn(async ({ data }) => ({ ...BASE_ITEM, ...data, id: 55 }))
      },
      observedTip: { findFirst: jest.fn(async () => null) },
      $executeRaw: jest.fn(async () => 1)
    }

    const result = await applyItemUpdate(tx, { piconeros: 0n }, editArgs, pending)
    expect(result).toEqual({ id: '55' })
    expect(tx.item.update).toHaveBeenCalledTimes(1)
  })

  test('applyItemUpdate rejects pre-deploy pending rows missing newly snapshotted keys when item updated', async () => {
    const pending = {
      oldText: BASE_ITEM.text,
      createdAt: new Date('2026-12-20T00:00:00.000Z'),
      args: serializePayInArgs({
        id: '55',
        userId: 7,
        status: 'STOPPED',
        previousContent: { url: BASE_ITEM.url, title: BASE_ITEM.title }
      })
    }
    const tx = {
      item: {
        findUnique: jest.fn(async () => ({
          ...BASE_ITEM,
          updatedAt: new Date('2026-12-21T00:00:00.000Z')
        }))
      }
    }

    await expect(
      applyItemUpdate(tx, { piconeros: 0n }, { id: '55', userId: 7, status: 'STOPPED' }, pending)
    ).rejects.toThrow('item changed while edit was pending')
  })
})

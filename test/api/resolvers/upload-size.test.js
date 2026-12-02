/* eslint-env jest */
import resolvers from '@/api/resolvers/upload'
import { outstandingUploadBytes } from '@/lib/upload-quota'
import { assertDraftCaps } from '@/lib/drafts'
import { DRAFT_MEDIA_CAP_BYTES, PUBLIC_MEDIA_URL } from '@/lib/constants'

const models = { $queryRaw: async () => [{ bytes: 0n }], upload: { create: jest.fn(async ({ data }) => ({ id: 1, ...data })) } }
const presign = (overrides) => resolvers.Mutation.getSignedPOST(
  null, { type: 'image/png', size: 1024, width: 1, height: 1, ...overrides }, { models, me: { id: 7 }, headers: {} })

beforeEach(() => jest.clearAllMocks())

test.each([-2147483648, -1, 0])('rejects size %i before any row is written', async (size) => {
  await expect(presign({ size })).rejects.toThrow('upload size must be a positive integer')
  expect(models.upload.create).not.toHaveBeenCalled()
})

test.each([{ width: -1 }, { height: -1 }])('rejects negative dimensions %j', async (bad) => {
  await expect(presign(bad)).rejects.toThrow('image dimensions must not be negative')
  expect(models.upload.create).not.toHaveBeenCalled()
})

test('a one-byte upload is still accepted', async () => {
  await expect(presign({ size: 1 })).resolves.toHaveProperty('url')
  expect(models.upload.create).toHaveBeenCalledTimes(1)
})

test('the outstanding-upload sum cannot go down on a negative stored size', async () => {
  const capture = { $queryRaw: jest.fn().mockResolvedValue([{ bytes: 0n }]) }
  await outstandingUploadBytes(capture, { userId: 7, windowMs: 1000 })
  expect(capture.$queryRaw.mock.calls[0][0].join('')).toContain('SUM(GREATEST(size, 0))')
})

test('a negative stored size cannot buy draft capacity', async () => {
  // Match the regex built from the same module-level URL even when CI has no
  // public media env.
  const media = PUBLIC_MEDIA_URL
  const caps = {
    draft: { count: async () => 0, findMany: async () => [] },
    upload: { findMany: async () => [{ id: 9, size: -2147483648 }, { id: 10, size: DRAFT_MEDIA_CAP_BYTES + 1 }] }
  }
  await expect(assertDraftCaps({ models: caps, meId: 7, text: `${media}/9 ${media}/10` }))
    .rejects.toThrow('drafts are limited')
})

/* eslint-env jest */
import itemResolvers from '@/api/resolvers/item'
import userResolvers from '@/api/resolvers/user'
import { assertOwnedAvatarUpload, parseUploadId } from '@/api/resolvers/upload'
import { AVATAR_TYPES_ALLOW, UPLOAD_SIZE_MAX_AVATAR } from '@/lib/constants'
import { GqlInputError } from '@/lib/error'

jest.mock('../../../components/editor', () => ({ __esModule: true, SNEditor: 'textarea' }))
jest.mock('../../../api/payIn', () => ({ __esModule: true, default: {} }))
jest.mock('../../../api/payIn/itemCreateAllowance', () => ({ __esModule: true, assertItemCreateAllowance: async () => {} }))
jest.mock('../../../lib/lexical/server/html', () => ({ __esModule: true, lexicalHTMLGenerator: async () => '' }))

test('the helper accepts only the caller’s own paid image within the avatar cap', async () => {
  let captured
  const found = { upload: { findFirst: async (args) => { captured = args; return { id: 556 } } } }
  await expect(assertOwnedAvatarUpload(556, { models: found, me: { id: 7 } })).resolves.toBeUndefined()
  expect(captured.where).toEqual({
    id: 556, userId: 7, paid: true, size: { lte: UPLOAD_SIZE_MAX_AVATAR }, type: { in: AVATAR_TYPES_ALLOW }
  })
  const missing = { upload: { findFirst: async () => null } }
  await expect(assertOwnedAvatarUpload(556, { models: missing, me: { id: 7 } })).rejects.toThrow(GqlInputError)
})

test('setPhoto refuses an upload that is not the caller’s avatar upload and writes nothing', async () => {
  const models = { upload: { findFirst: async () => null }, user: { update: jest.fn() } }
  await expect(userResolvers.Mutation.setPhoto(null, { photoId: 9 }, { me: { id: 7 }, models })).rejects.toThrow(GqlInputError)
  expect(models.user.update).not.toHaveBeenCalled()
  models.upload.findFirst = async () => ({ id: 9 })
  await expect(userResolvers.Mutation.setPhoto(null, { photoId: 9 }, { me: { id: 7 }, models })).resolves.toBe(9)
})

test('a job logo must pass the same check before anything is created', async () => {
  const models = { upload: { findFirst: jest.fn(async () => null) } }
  const job = { subNames: ['jobs'], title: 'Systems engineer', company: 'Acme', text: 'We hire.', url: 'https://acme.example/jobs/1', location: 'berlin', logo: 556 }
  await expect(itemResolvers.Mutation.upsertJob(null, job, { me: { id: 7 }, models })).rejects.toThrow(GqlInputError)
  expect(models.upload.findFirst).toHaveBeenCalledWith(expect.objectContaining({
    where: expect.objectContaining({ id: 556, userId: 7, paid: true })
  }))
})

test('a null logo clears the logo without a validation lookup', async () => {
  const models = { upload: { findFirst: jest.fn(async () => null) } }
  const job = { subNames: ['jobs'], title: 'Systems engineer', company: 'Acme', text: 'We hire.', url: 'https://acme.example/jobs/1', location: 'berlin', logo: null }
  // createItem's pay() is mocked to {}, so it throws past the logo handling;
  // the point of this test is that no avatar-upload lookup happens for a null.
  await expect(itemResolvers.Mutation.upsertJob(null, job, { me: { id: 7 }, models })).rejects.toThrow()
  expect(models.upload.findFirst).not.toHaveBeenCalled()
})

// An id that cannot name an upload must be refused as an input error before
// any lookup: handed to Prisma, a NaN id is a client validation error (an
// internal error for the caller), and a non-positive one is a wasted lookup.
// Upload.id is a 32-bit integer column, so an id beyond that range is the
// same class of mistake (it arrives as a string through setPhoto's ID
// argument and as a number through a job's Int logo).
const NOT_AN_UPLOAD_ID = ['abc', '', 0, -1, 1.5, 2 ** 31, '2147483648']
const MESSAGE = `must be one of your image uploads of at most ${UPLOAD_SIZE_MAX_AVATAR / (1024 ** 2)} megabytes`
const JOB = { subNames: ['jobs'], title: 'Systems engineer', company: 'Acme', text: 'We hire.', url: 'https://acme.example/jobs/1', location: 'berlin' }

// database-shaped: Prisma refuses a NaN id with a validation error and finds
// whatever integer id it is asked for
const prismaLike = () => ({
  upload: {
    findFirst: jest.fn(async ({ where }) => {
      if (Number.isNaN(where.id)) throw new Error('Argument id: Invalid value provided. Expected Int, provided NaN.')
      return { id: where.id }
    })
  }
})

describe('an avatar id that cannot name an upload', () => {
  test.each(NOT_AN_UPLOAD_ID)('the helper refuses %j with the input error and no lookup', async (bad) => {
    const models = prismaLike()
    const call = assertOwnedAvatarUpload(bad, { models, me: { id: 7 } })
    await expect(call).rejects.toThrow(GqlInputError)
    await expect(call).rejects.toThrow(MESSAGE)
    expect(models.upload.findFirst).not.toHaveBeenCalled()
  })

  test.each(NOT_AN_UPLOAD_ID)('setPhoto refuses %j and writes nothing', async (bad) => {
    const models = { ...prismaLike(), user: { update: jest.fn() } }
    await expect(userResolvers.Mutation.setPhoto(null, { photoId: bad }, { me: { id: 7 }, models })).rejects.toThrow(MESSAGE)
    expect(models.upload.findFirst).not.toHaveBeenCalled()
    expect(models.user.update).not.toHaveBeenCalled()
  })

  test.each(NOT_AN_UPLOAD_ID)('a job logo of %j is refused before anything is created', async (bad) => {
    const models = prismaLike()
    await expect(itemResolvers.Mutation.upsertJob(null, { ...JOB, logo: bad }, { me: { id: 7 }, models })).rejects.toThrow(MESSAGE)
    expect(models.upload.findFirst).not.toHaveBeenCalled()
  })

  test('the numeric forms of a real id still reach the lookup', async () => {
    const models = { ...prismaLike(), user: { update: jest.fn() } }
    await expect(assertOwnedAvatarUpload(556, { models, me: { id: 7 } })).resolves.toBeUndefined()
    // setPhoto's argument is a GraphQL ID, so it arrives as a string
    await expect(assertOwnedAvatarUpload('556', { models, me: { id: 7 } })).resolves.toBeUndefined()
    await expect(userResolvers.Mutation.setPhoto(null, { photoId: '556' }, { me: { id: 7 }, models })).resolves.toBe(556)
    expect(models.user.update).toHaveBeenCalledWith({ where: { id: 7 }, data: { photoId: 556 } })
    expect(models.upload.findFirst.mock.calls.map(([args]) => args.where.id)).toEqual([556, 556, 556])
  })

  test('the parser accepts exactly the positive 32-bit integers', () => {
    expect(parseUploadId(556)).toBe(556)
    expect(parseUploadId('556')).toBe(556)
    // the inclusive bound of the column
    expect(parseUploadId(0x7fffffff)).toBe(0x7fffffff)
    expect(parseUploadId('2147483647')).toBe(0x7fffffff)
    for (const bad of [2 ** 31, '2147483648', 1.5, 0, -1, 'abc', '', null, undefined]) {
      expect(parseUploadId(bad)).toBeNull()
    }
  })

  test('the largest 32-bit id still reaches the lookup', async () => {
    const models = prismaLike()
    await expect(assertOwnedAvatarUpload(0x7fffffff, { models, me: { id: 7 } })).resolves.toBeUndefined()
    expect(models.upload.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ id: 0x7fffffff }) }))
  })
})

describe('cropPhoto ownership and cropData validation', () => {
  const validCrop = { x: 0.1, y: 0.1, width: 0.5, height: 0.5, originalWidth: 400, originalHeight: 400, scale: 1 }

  test('refuses unauthenticated callers', async () => {
    const models = prismaLike()
    await expect(userResolvers.Mutation.cropPhoto(null, { photoId: 556, cropData: validCrop }, { me: null, models }))
      .rejects.toThrow(/must be logged in/i)
  })

  test('refuses an upload that is not owned by the caller', async () => {
    const models = { upload: { findFirst: jest.fn(async () => null) } }
    await expect(userResolvers.Mutation.cropPhoto(null, { photoId: 556, cropData: validCrop }, { me: { id: 7 }, models }))
      .rejects.toThrow(GqlInputError)
    expect(models.upload.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ id: 556, userId: 7, paid: true })
    }))
  })

  test.each([
    null,
    undefined,
    { ...validCrop, x: -0.01 },
    { ...validCrop, y: 1.01 },
    { ...validCrop, width: 0 },
    { ...validCrop, height: 1.1 },
    { ...validCrop, x: Number.NaN },
    { ...validCrop, originalWidth: 0 },
    { ...validCrop, originalHeight: 100.5 },
    { ...validCrop, originalWidth: 40000 },
    { ...validCrop, width: 0.001, originalWidth: 100 }
  ])('refuses invalid cropData %j', async (cropData) => {
    const models = prismaLike()
    await expect(userResolvers.Mutation.cropPhoto(null, { photoId: 556, cropData }, { me: { id: 7 }, models }))
      .rejects.toThrow(GqlInputError)
  })

  test('accepts an owned avatar upload with valid cropData', async () => {
    const prevUrl = process.env.NEXT_PUBLIC_IMGPROXY_URL
    const prevKey = process.env.IMGPROXY_KEY
    const prevSalt = process.env.IMGPROXY_SALT
    process.env.NEXT_PUBLIC_IMGPROXY_URL = 'https://imgproxy.example'
    process.env.IMGPROXY_KEY = '00'.repeat(32)
    process.env.IMGPROXY_SALT = '11'.repeat(32)
    try {
      let isolatedCrop
      jest.isolateModules(() => {
        isolatedCrop = require('../../../api/resolvers/user').default.Mutation.cropPhoto
      })
      const models = prismaLike()
      const url = await isolatedCrop(null, { photoId: 556, cropData: validCrop }, { me: { id: 7 }, models })
      expect(url).toContain('https://imgproxy.example/')
    } finally {
      if (prevUrl === undefined) delete process.env.NEXT_PUBLIC_IMGPROXY_URL
      else process.env.NEXT_PUBLIC_IMGPROXY_URL = prevUrl
      if (prevKey === undefined) delete process.env.IMGPROXY_KEY
      else process.env.IMGPROXY_KEY = prevKey
      if (prevSalt === undefined) delete process.env.IMGPROXY_SALT
      else process.env.IMGPROXY_SALT = prevSalt
    }
  })
})

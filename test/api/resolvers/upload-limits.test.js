/* eslint-env jest */
import resolvers from '@/api/resolvers/upload'
import { __resetForTests } from '@/lib/rate-limit'

jest.mock('../../../lib/logger', () => ({ __esModule: true, logWarn: jest.fn() }))

const ONION = 'stasherabcdefghijklmnopqrstuvwxyz234567abcdefghijklmnopq.onion'
const models = { $queryRaw: async () => [{ bytes: 0n }], upload: { create: async ({ data }) => ({ id: 1, ...data }) } }
const presign = (headers) => resolvers.Mutation.getSignedPOST(
  null, { type: 'image/png', size: 1024, width: 1, height: 1 }, { models, me: null, headers })

beforeEach(() => __resetForTests())
afterEach(() => { delete process.env.ONION_HOST; delete process.env.UPLOAD_RATE_LIMIT_ONION })

test('anonymous presigns on the mirror share one budget of UPLOAD_RATE_LIMIT_ONION', async () => {
  process.env.ONION_HOST = ONION
  process.env.UPLOAD_RATE_LIMIT_ONION = '25'
  const headers = { host: ONION, 'x-forwarded-for': '127.0.0.1' }
  for (let i = 0; i < 25; i++) await expect(presign(headers)).resolves.toHaveProperty('url')
  await expect(presign(headers)).rejects.toThrow('upload rate limit exceeded')
})

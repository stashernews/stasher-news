/* eslint-env jest */
import handler from '@/pages/api/media-check'
import { __resetForTests } from '@/lib/rate-limit'

jest.mock('../../lib/logger', () => ({ __esModule: true, logWarn: jest.fn() }))

const ONION = 'stasherabcdefghijklmnopqrstuvwxyz234567abcdefghijklmnopq.onion'
const req = (headers) => ({ method: 'GET', query: { url: 'https://example.com/a.png' }, headers })
const res = () => ({ status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() })

beforeEach(() => {
  __resetForTests()
  // Freeze the clock: the bucket refills continuously, so a slow CI loop can
  // earn back a token and make the boundary assertion flaky.
  jest.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000)
  jest.spyOn(global, 'fetch').mockResolvedValue({ ok: true, json: async () => ({ mime: 'image/png' }) })
})
afterEach(() => { delete process.env.ONION_HOST; jest.restoreAllMocks() })

test('clearnet keeps 60 checks a minute per address', async () => {
  const headers = { host: 'stasher.news', 'x-forwarded-for': '203.0.113.9' }
  for (let i = 0; i < 60; i++) await handler(req(headers), res())
  expect((await handler(req(headers), res())).status).toHaveBeenLastCalledWith(429)
})

test('the mirror shares 600 checks a minute', async () => {
  process.env.ONION_HOST = ONION
  const headers = { host: ONION, 'x-forwarded-for': '127.0.0.1' }
  for (let i = 0; i < 600; i++) {
    const r = res()
    await handler(req(headers), r)
    expect(r.status).toHaveBeenCalledWith(200)
  }
  const refused = res()
  await handler(req(headers), refused)
  expect(refused.status).toHaveBeenCalledWith(429)
})

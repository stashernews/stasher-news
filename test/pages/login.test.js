/* eslint-env jest */
import { getServerSideProps } from '@/pages/login'
import { getServerSession } from 'next-auth/next'
import { isSafeRedirectPath } from '@/lib/safe-url'

jest.mock('next-auth/react', () => ({ getProviders: async () => ({}) }))
jest.mock('next-auth/next', () => ({ getServerSession: jest.fn() }))
jest.mock('../../pages/api/auth/[...nextauth]', () => ({ getAuthOptions: () => ({}) }))
jest.mock('../../lib/auth', () => ({
  multiAuthMiddleware: async req => req,
  MULTI_AUTH_ANON: 'anon',
  MULTI_AUTH_LIST: '__Secure-multi_auth',
  MULTI_AUTH_POINTER: '__Secure-multi_auth.user-id'
}))
jest.mock('../../lib/domains', () => ({ getDomainBranding: async () => null }))
jest.mock('../../components/layout', () => ({ StaticLayout: () => null }))
jest.mock('../../components/login', () => ({ __esModule: true, default: () => null }))
jest.mock('../../lib/rebrand-copy', () => ({ COPY: {} }))

const run = (query, req = {}) => getServerSideProps({ req: { cookies: {}, headers: {}, ...req }, res: {}, query })

beforeEach(() => {
  process.env.NEXT_PUBLIC_URL = 'https://stasher.news'
  getServerSession.mockResolvedValue({ user: { id: 1 } })
})
afterAll(() => { delete process.env.NEXT_PUBLIC_URL })

test.each(['/\t/evil.example', '/\n/evil.example'])('a signed-in visitor is not sent off-site for %j', async (callbackUrl) => {
  expect(await run({ callbackUrl })).toEqual({ redirect: { destination: '/', permanent: false } })
})

test('a double-encoded target is caught too', async () => {
  expect(await run({ callbackUrl: '/%2F%09%2Fevil.example' })).toEqual({ redirect: { destination: '/', permanent: false } })
})

test('an ordinary return target is kept', async () => {
  expect(await run({ callbackUrl: '/settings' })).toEqual({ redirect: { destination: '/settings', permanent: false } })
})

test('a signed-out visitor is not redirected', async () => {
  getServerSession.mockResolvedValue(null)
  expect((await run({ callbackUrl: '/settings' })).props.callbackUrl).toBe('/settings')
})

test('an absolute same-origin callback is normalized to a local path', async () => {
  expect(await run({ callbackUrl: 'https://stasher.news/items/3' })).toEqual({ redirect: { destination: '/items/3', permanent: false } })
})

test('an absolute off-site callback is sent home', async () => {
  expect(await run({ callbackUrl: 'https://evil.example/items/3' })).toEqual({ redirect: { destination: '/', permanent: false } })
})

test('a protocol-relative callback is sent home', async () => {
  expect(await run({ callbackUrl: '//evil.example' })).toEqual({ redirect: { destination: '/', permanent: false } })
})

test('a signed-out visitor with an absolute same-origin callback keeps the local path', async () => {
  getServerSession.mockResolvedValue(null)
  expect((await run({ callbackUrl: 'https://stasher.news/items/3' })).props.callbackUrl).toBe('/items/3')
})

test('an encoded query in an absolute same-origin callback survives', async () => {
  expect(await run({ callbackUrl: 'https://stasher.news/search?q=a%26b' }))
    .toEqual({ redirect: { destination: '/search?q=a%26b', permanent: false } })
})

test('an absolute onion-mirror callback is normalized to a local path', async () => {
  const ONION = 'stasherabcdefghijklmnopqrstuvwxyz234567abcdefghijklmnopq.onion'
  expect(await run({ callbackUrl: `http://${ONION}/items/3` }, { headers: { host: ONION, 'x-forwarded-proto': 'http' } }))
    .toEqual({ redirect: { destination: '/items/3', permanent: false } })
})

test('a fully encoded callback target reaches its destination', async () => {
  expect(await run({ callbackUrl: '%2Fsearch%3Fq%3Da%26sort%3Drecent%23results' }))
    .toEqual({ redirect: { destination: '/search?q=a&sort=recent#results', permanent: false } })
})

test('an allowed absolute callback with a query after the host preserves encoding', async () => {
  expect(await run({ callbackUrl: 'https://stasher.news?q=a%26b' }))
    .toEqual({ redirect: { destination: '/?q=a%26b', permanent: false } })
})

test('an allowed absolute callback with an encoded & in the pathname is preserved', async () => {
  expect(await run({ callbackUrl: 'https://stasher.news/a%26b' }))
    .toEqual({ redirect: { destination: '/a%26b', permanent: false } })
})

test('a fully encoded onion-mirror callback is normalized to a local path', async () => {
  const ONION = 'stasherabcdefghijklmnopqrstuvwxyz234567abcdefghijklmnopq.onion'
  expect(await run({ callbackUrl: encodeURIComponent(`http://${ONION}/items/3`) }, { headers: { host: ONION, 'x-forwarded-proto': 'http' } }))
    .toEqual({ redirect: { destination: '/items/3', permanent: false } })
})

// A forged Host makes the visitor's "request origin" whatever the caller
// names, so an absolute callback on that host passes the same-origin check.
// It is still emitted as a root-relative path, which the browser resolves
// against the origin it really asked for: a forged Host cannot turn into an
// open redirect.
describe('a request whose host is neither the configured origin nor the onion mirror', () => {
  const FORGED = ['evil.example', 'evil.example:8443', 'localhost:3000']
  const forged = host => ({ headers: { host, 'x-forwarded-proto': 'https' } })

  test.each(FORGED)('an absolute callback on the forged host %s becomes a local path only', async (host) => {
    const { redirect: { destination } } = await run({ callbackUrl: `https://${host}/items/3` }, forged(host))
    expect(destination).toBe('/items/3')
    expect(destination.startsWith('/')).toBe(true)
    expect(isSafeRedirectPath(destination)).toBe(true)
    expect(destination).not.toMatch(/^[a-z][a-z0-9+.-]*:\/\//i)
  })

  test.each(FORGED)('an absolute callback to another off-site origin is sent home (%s)', async (host) => {
    expect(await run({ callbackUrl: 'https://other.example/items/3' }, forged(host)))
      .toEqual({ redirect: { destination: '/', permanent: false } })
  })

  test('the local path a forged host produces is the same for a signed-out visitor', async () => {
    getServerSession.mockResolvedValue(null)
    expect((await run({ callbackUrl: 'https://evil.example/items/3' }, forged('evil.example'))).props.callbackUrl).toBe('/items/3')
  })
})

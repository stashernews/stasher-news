/* eslint-env jest */
import handler, { resolveGraphqlBursts } from '@/pages/api/graphql'
import { getServerSession } from 'next-auth/next'
import { __resetForTests } from '@/lib/rate-limit'

jest.mock('next-auth/next', () => ({ getServerSession: jest.fn(async () => null) }))
jest.mock('../../lib/logger', () => ({ __esModule: true, logWarn: jest.fn() }))

let mockApolloHandler

// Apollo's handler is replaced by a spy, so the test can tell whether a
// request reached it; the resolvers are empty and the remaining stubs keep
// the database and ESM-only modules out of the import graph.
jest.mock('@as-integrations/next', () => ({
  startServerAndCreateNextHandler: (_, { context }) => (req, res) => mockApolloHandler(req, res, context)
}))

jest.mock(`${process.cwd()}/api/resolvers`, () => ({ __esModule: true, default: [] }))
jest.mock(`${process.cwd()}/api/models`, () => ({ __esModule: true, default: {} }))
jest.mock(`${process.cwd()}/pages/api/auth/[...nextauth]`, () => ({ getAuthOptions: () => ({}) }))
jest.mock(`${process.cwd()}/api/search`, () => ({ __esModule: true, default: {} }))
jest.mock(`${process.cwd()}/lib/auth`, () => ({
  multiAuthMiddleware: async (req, res) => {
    if (!req.session) return req
    res.appendHeader('Set-Cookie', 'parked=refreshed')
    return { ...req, session: req.activeSession }
  }
}))
jest.mock(`${process.cwd()}/lib/lexical/server/loader`, () => ({ lexicalStateLoader: () => ({}) }))
jest.mock(`${process.cwd()}/lib/monero-wall/loader`, () => ({ createMoneroWallLoader: () => ({}), createRootItemLoader: () => ({}) }))
jest.mock(`${process.cwd()}/lib/monero-wall/rating-loader`, () => ({ createMoneroWallRatingLoader: () => ({}) }))
jest.mock(`${process.cwd()}/api/loaders`, () => ({ createUserLoader: () => ({}), createSubLoader: () => ({}), createQuotedItemLoader: () => ({}) }))
jest.mock(`${process.cwd()}/lib/creatorRewards`, () => ({ createCreatorRewardLoader: () => ({}) }))
jest.mock(`${process.cwd()}/api/monero/lwsClient`, () => ({ lwsClient: {} }))

// one response name repeated `n` times in one collection
const wide = n => `query { ${Array.from({ length: n }, () => 'a: me { id }').join(' ')} }`
const post = (query, ip) => ({ method: 'POST', headers: { 'x-forwarded-for': ip }, body: { query } })
const get = (query, ip) => ({ method: 'GET', headers: { 'x-forwarded-for': ip }, rawHeaders: [], query: { query } })

const ONION = 'stasherabcdefghijklmnopqrstuvwxyz234567abcdefghijklmnopq.onion'
const mirrorPost = (query) => ({ method: 'POST', headers: { host: ONION, 'x-forwarded-for': '127.0.0.1' }, body: { query } })

function response () {
  return {
    status: jest.fn().mockReturnThis(),
    json: jest.fn().mockReturnThis(),
    setHeader: jest.fn().mockReturnThis(),
    getHeader: jest.fn(),
    appendHeader: jest.fn()
  }
}

beforeEach(() => {
  mockApolloHandler = jest.fn(async (req, res) => res.status(200).json({ reachedApollo: true }))
})

test('refuses a document that selects one response name too often before it reaches Apollo', async () => {
  const res = response()
  await handler(post(wide(41), '10.0.0.1'), res)
  expect(res.status).toHaveBeenCalledWith(400)
  expect(res.json).toHaveBeenCalledWith({
    errors: [{ message: "'a' is selected more than 40 times in one field collection", extensions: { code: 'E_BAD_INPUT' } }]
  })
  expect(mockApolloHandler).not.toHaveBeenCalled()
})

test('refuses an over-budget document sent as a GET request', async () => {
  const res = response()
  await handler(get(wide(41), '10.0.0.2'), res)
  expect(res.status).toHaveBeenCalledWith(400)
  expect(mockApolloHandler).not.toHaveBeenCalled()
})

test('passes an ordinary document to Apollo', async () => {
  const res = response()
  await handler(post('{ me { id name } }', '10.0.0.3'), res)
  expect(mockApolloHandler).toHaveBeenCalledTimes(1)
  expect(res.status).toHaveBeenCalledWith(200)
})

test('leaves a document at the limit to Apollo', async () => {
  const res = response()
  await handler(post(wide(40), '10.0.0.4'), res)
  expect(mockApolloHandler).toHaveBeenCalledTimes(1)
})

test('leaves syntax errors and a missing query to Apollo', async () => {
  await handler(post('query {', '10.0.0.5'), response())
  await handler(post(undefined, '10.0.0.6'), response())
  expect(mockApolloHandler).toHaveBeenCalledTimes(2)
})

describe('onion mirror burst limit', () => {
  const hadLimit = process.env.GRAPHQL_RATE_LIMIT
  beforeEach(() => {
    __resetForTests()
    process.env.ONION_HOST = ONION
    process.env.GRAPHQL_RATE_LIMIT = '3'
    getServerSession.mockClear()
    getServerSession.mockResolvedValue(null)
  })
  afterEach(() => {
    delete process.env.ONION_HOST
    delete process.env.GRAPHQL_RATE_LIMIT_ONION
    if (hadLimit === undefined) delete process.env.GRAPHQL_RATE_LIMIT
    else process.env.GRAPHQL_RATE_LIMIT = hadLimit
  })

  test('anonymous mirror requests share one budget of GRAPHQL_RATE_LIMIT_ONION', async () => {
    process.env.GRAPHQL_RATE_LIMIT_ONION = '6'
    for (let i = 0; i < 6; i++) await handler(mirrorPost('{ me { id } }'), response())
    const res = response()
    await handler(mirrorPost('{ me { id } }'), res)
    expect(res.status).toHaveBeenCalledWith(429)
    expect(mockApolloHandler).toHaveBeenCalledTimes(6)
  })

  // GRAPHQL_RATE_LIMIT is 3 in this block: without an onion override the
  // mirror budget must follow it (10x), not stay at the stock 3000.
  test('without GRAPHQL_RATE_LIMIT_ONION the onion budget is 10x the configured burst', async () => {
    for (let i = 0; i < 30; i++) await handler(mirrorPost('{ me { id } }'), response())
    const res = response()
    await handler(mirrorPost('{ me { id } }'), res)
    expect(res.status).toHaveBeenCalledWith(429)
    expect(mockApolloHandler).toHaveBeenCalledTimes(30)
  })

  test('an explicit GRAPHQL_RATE_LIMIT_ONION still wins', async () => {
    process.env.GRAPHQL_RATE_LIMIT_ONION = '5'
    for (let i = 0; i < 5; i++) await handler(mirrorPost('{ me { id } }'), response())
    const res = response()
    await handler(mirrorPost('{ me { id } }'), res)
    expect(res.status).toHaveBeenCalledWith(429)
    expect(mockApolloHandler).toHaveBeenCalledTimes(5)
  })

  test('the mirror ingress ceiling limits session work before authentication', async () => {
    process.env.GRAPHQL_RATE_LIMIT_ONION = '5'
    for (let i = 0; i < 10; i++) await handler(mirrorPost('{ me { id } }'), response())
    getServerSession.mockClear()
    const refused = response()
    await handler(mirrorPost('{ me { id } }'), refused)
    expect(refused.status).toHaveBeenCalledWith(429)
    expect(getServerSession).not.toHaveBeenCalled()
  })

  test('a signed-in mirror request is counted per account', async () => {
    getServerSession.mockResolvedValue({ user: { id: 42 } })
    for (let i = 0; i < 3; i++) await handler(mirrorPost('{ me { id } }'), response())
    const refused = response()
    await handler(mirrorPost('{ me { id } }'), refused)
    expect(refused.status).toHaveBeenCalledWith(429)
    getServerSession.mockResolvedValue({ user: { id: 43 } })
    const other = response()
    await handler(mirrorPost('{ me { id } }'), other)
    expect(other.status).toHaveBeenCalledWith(200)
  })

  test.each([43, null])('charges active identity %s and only refreshes cookies on admission', async id => {
    const activeSession = id && { user: { id } }
    const request = () => ({ ...mirrorPost('{ me { id } }'), session: { user: { id: 42 } }, activeSession })
    getServerSession.mockImplementation(async (req, res) => {
      res.setHeader('Set-Cookie', [...(res.getHeader('Set-Cookie') ?? []), 'session=refreshed'])
      return req.session
    })
    mockApolloHandler.mockImplementation(async (req, res, context) => {
      const { me } = await context(req, res)
      return res.status(200).json({ me })
    })
    const accepted = response()
    await handler(request(), accepted)
    expect(accepted.json).toHaveBeenCalledWith({ me: activeSession?.user ?? null })
    expect(accepted.setHeader).toHaveBeenCalledWith('Set-Cookie', ['parked=refreshed', 'session=refreshed'])
    expect(getServerSession).toHaveBeenCalledTimes(1)

    const bad = response()
    await handler({ ...request(), body: { query: wide(41) } }, bad)
    expect(bad.status).toHaveBeenCalledWith(400)
    expect(bad.setHeader).not.toHaveBeenCalledWith('Set-Cookie', expect.anything())

    const limit = id ? 3 : 30
    for (let i = 1; i < limit; i++) await handler(request(), response())
    const refused = response()
    await handler(request(), refused)
    expect(refused.status).toHaveBeenCalledWith(429)
    expect(refused.setHeader).not.toHaveBeenCalledWith('Set-Cookie', expect.anything())
    const parked = response()
    await handler({ ...request(), activeSession: { user: { id: 42 } } }, parked)
    expect(parked.status).toHaveBeenCalledWith(200)
  })

  test('a clearnet request keeps its own address limit and resolves no session', async () => {
    for (let i = 0; i < 3; i++) await handler(post('{ me { id } }', '10.0.0.9'), response())
    const res = response()
    await handler(post('{ me { id } }', '10.0.0.9'), res)
    expect(res.status).toHaveBeenCalledWith(429)
    expect(getServerSession).not.toHaveBeenCalled()
  })

  test('a non-numeric GRAPHQL_RATE_LIMIT does not refuse every anonymous mirror request', async () => {
    process.env.GRAPHQL_RATE_LIMIT = 'abc'
    const res = response()
    await handler(mirrorPost('{ me { id } }'), res)
    expect(res.status).toHaveBeenCalledWith(200)
    expect(mockApolloHandler).toHaveBeenCalledTimes(1)
  })
})

// The onion default is derived from the burst (10x), but it must never be
// worse than the literal it replaced: a non-numeric or non-positive burst
// setting makes `burst` NaN or unusable — its own pre-existing behaviour —
// and must not drag the mirror budget down with it.
describe('resolveGraphqlBursts', () => {
  test.each(['abc', '0', '-5', 'Infinity', 'NaN'])('a burst of %j leaves the onion default at 3000', (burst) => {
    const { burst: parsed, burstOnion } = resolveGraphqlBursts({ GRAPHQL_RATE_LIMIT: burst })
    expect(parsed).toBe(Number(burst))
    expect(burstOnion).toBe(3000)
  })

  test('a finite positive burst is multiplied by ten for the onion default', () => {
    expect(resolveGraphqlBursts({ GRAPHQL_RATE_LIMIT: '3' })).toEqual({ burst: 3, burstOnion: 30 })
    expect(resolveGraphqlBursts({ GRAPHQL_RATE_LIMIT: '300' })).toEqual({ burst: 300, burstOnion: 3000 })
    expect(resolveGraphqlBursts({})).toEqual({ burst: 300, burstOnion: 3000 })
  })

  test('an explicit GRAPHQL_RATE_LIMIT_ONION always wins', () => {
    expect(resolveGraphqlBursts({ GRAPHQL_RATE_LIMIT: '3', GRAPHQL_RATE_LIMIT_ONION: '7' })).toEqual({ burst: 3, burstOnion: 7 })
    expect(resolveGraphqlBursts({ GRAPHQL_RATE_LIMIT: 'abc', GRAPHQL_RATE_LIMIT_ONION: '7' })).toEqual({ burst: NaN, burstOnion: 7 })
    // a non-numeric onion setting falls back to the same default rule
    expect(resolveGraphqlBursts({ GRAPHQL_RATE_LIMIT: 'abc', GRAPHQL_RATE_LIMIT_ONION: 'xyz' })).toEqual({ burst: NaN, burstOnion: 3000 })
    expect(resolveGraphqlBursts({ GRAPHQL_RATE_LIMIT: '3', GRAPHQL_RATE_LIMIT_ONION: 'xyz' })).toEqual({ burst: 3, burstOnion: 30 })
  })
})

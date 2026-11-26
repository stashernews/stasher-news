/* eslint-env jest */
import handler from '@/pages/api/graphql'

let mockApolloHandler

// Apollo's handler is replaced by a spy, so the test can tell whether a
// request reached it; the resolvers are empty and the remaining stubs keep
// the database and ESM-only modules out of the import graph.
jest.mock('@as-integrations/next', () => ({
  startServerAndCreateNextHandler: () => (req, res) => mockApolloHandler(req, res)
}))

jest.mock(`${process.cwd()}/api/resolvers`, () => ({ __esModule: true, default: [] }))
jest.mock(`${process.cwd()}/api/models`, () => ({ __esModule: true, default: {} }))
jest.mock(`${process.cwd()}/pages/api/auth/[...nextauth]`, () => ({ getAuthOptions: () => ({}) }))
jest.mock(`${process.cwd()}/api/search`, () => ({ __esModule: true, default: {} }))
jest.mock(`${process.cwd()}/lib/auth`, () => ({ multiAuthMiddleware: async req => req }))
jest.mock(`${process.cwd()}/lib/lexical/server/loader`, () => ({ lexicalStateLoader: () => ({}) }))
jest.mock(`${process.cwd()}/lib/monero-wall/loader`, () => ({ createMoneroWallLoader: () => ({}), createRootItemLoader: () => ({}) }))
jest.mock(`${process.cwd()}/lib/monero-wall/rating-loader`, () => ({ createMoneroWallRatingLoader: () => ({}) }))
jest.mock(`${process.cwd()}/api/loaders`, () => ({ createUserLoader: () => ({}), createSubLoader: () => ({}) }))
jest.mock(`${process.cwd()}/lib/creatorRewards`, () => ({ createCreatorRewardLoader: () => ({}) }))
jest.mock(`${process.cwd()}/api/monero/lwsClient`, () => ({ lwsClient: {} }))

// one response name repeated `n` times in one collection
const wide = n => `query { ${Array.from({ length: n }, () => 'a: me { id }').join(' ')} }`
const post = (query, ip) => ({ method: 'POST', headers: { 'x-forwarded-for': ip }, body: { query } })
const get = (query, ip) => ({ method: 'GET', headers: { 'x-forwarded-for': ip }, rawHeaders: [], query: { query } })

function response () {
  return {
    status: jest.fn().mockReturnThis(),
    json: jest.fn().mockReturnThis(),
    setHeader: jest.fn().mockReturnThis()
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

/* eslint-env jest */
// A session token without an account id is the anonymous state: the session
// callback reports no session.
import { getServerSession } from 'next-auth/next'
import { encode } from 'next-auth/jwt'
import { getAuthOptions } from '@/pages/api/auth/[...nextauth]'
import { USER_ID } from '@/lib/constants'

// Same jest.mock seam set as test/lib/onion-auth-redirect.test.js: build
// NextAuth options without touching Prisma (or needing DATABASE_URL at import
// time). The session callback never touches models; the mocks are import
// seams only.
jest.mock(`${process.cwd()}/api/models`, () => ({ __esModule: true, default: {} }))

// @auth/prisma-adapter conditionally omits model-backed methods when the
// client lacks models, so the {} mock above would trip next-auth's
// email-provider adapter assertion (createVerificationToken). Supply the one
// asserted method that getAuthOptions does not already override.
jest.mock('@auth/prisma-adapter', () => ({
  __esModule: true,
  PrismaAdapter: () => ({ createVerificationToken: async () => null })
}))

// Domain lookups are DB-backed; the session callback never looks one up, so
// a null fetcher is enough. Mock for determinism.
jest.mock(`${process.cwd()}/lib/domains`, () => ({
  __esModule: true,
  getDomainMapping: async () => null,
  getDomainBranding: async () => null
}))

// mdast's toolchain is ESM-only and cannot load in jest's CJS sandbox; the
// user-resolver suites mock the first-party lexical seam for the same reason
// (see test/api/resolvers/user-auth-methods.test.js). The session callback
// never parses markdown, so a stub is safe.
jest.mock(`${process.cwd()}/lib/lexical/server/mentions`, () => ({
  __esModule: true,
  extractMentions: () => ({ userNames: [], itemIds: [] })
}))

// The payIn barrel instantiates its Prisma client at module load (and drags
// the item-type graph with it); the user-resolver suites mock it wholesale
// for the same reason (see test/api/monero/topSubsRevenue.test.js).
jest.mock(`${process.cwd()}/api/payIn`, () => ({
  __esModule: true,
  default: {}
}))

// components/editor (via the item resolvers) pulls Lexical and its
// ESM-only deps (github-slugger et al.); same wholesale mock as
// test/api/monero/topSubsRevenue.test.js.
jest.mock(`${process.cwd()}/components/editor`, () => ({
  __esModule: true,
  SNEditor: 'textarea'
}))

// lib/lexical/server/html builds Lexical nodes (whose graph needs ESM-only
// deps like github-slugger); same mock as test/api/monero/topSubsRevenue.test.js.
jest.mock(`${process.cwd()}/lib/lexical/server/html`, () => ({
  __esModule: true,
  lexicalHTMLGenerator: async () => ''
}))

describe('auth session callback', () => {
  // the callback as next-auth hands it the session to fill in and the token
  const report = token => getAuthOptions({}, {}).callbacks.session({ session: { user: {}, expires: '' }, token })

  test('reports the account of a token that has an id', async () => {
    const result = await report({ id: 7, name: 'seven' })
    expect(result.user.id).toBe(7)
  })

  test('reports no session for a token naming the anonymous placeholder', async () => {
    const result = await report({ id: USER_ID.anon, name: 'anon' })
    expect(Object.keys(result)).toEqual([])
  })

  test('reports no session for a token without an account id', async () => {
    const result = await report({ anon: true, iat: 1700000000, exp: 1700300000 })
    expect(Object.keys(result)).toEqual([])
  })
})

describe('auth jwt callback refuses the anonymous placeholder', () => {
  test('does not mint either identity claim for the placeholder account', async () => {
    const token = await getAuthOptions({ cookies: {} }, { appendHeader: () => {} })
      .callbacks.jwt({ token: { id: USER_ID.anon, sub: String(USER_ID.anon) }, user: { id: USER_ID.anon }, account: {} })
    expect(token.id).toBeUndefined()
    expect(token.sub).toBeUndefined()
  })
})

describe('a session token through the real session read', () => {
  // Pages read the session with next-auth's getServerSession. These cases
  // run the real thing: the real auth options, tokens minted by next-auth's
  // own encoder, and plain request and response objects for it to wrap.
  const SECRET = 'x'.repeat(32)
  const SESSION_COOKIE = 'next-auth.session-token'
  const previous = {}

  beforeAll(() => {
    // next-auth takes the secret and the site URL from the environment
    // when a session is read
    for (const key of ['NEXTAUTH_SECRET', 'NEXTAUTH_URL']) previous[key] = process.env[key]
    process.env.NEXTAUTH_SECRET = SECRET
    process.env.NEXTAUTH_URL = 'http://localhost:3000'
  })

  afterAll(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })

  // the response methods next-auth's session read calls: it hands the
  // cookies it issues back through them
  const makeRes = () => {
    const headers = new Map()
    return {
      getHeader: name => headers.get(String(name).toLowerCase()),
      setHeader (name, value) { headers.set(String(name).toLowerCase(), value); return this }
    }
  }

  // mint a token, send it as the session cookie and read it back
  const read = async token => {
    const req = { headers: {}, cookies: {} }
    const res = makeRes()
    // next-auth reads the session cookie under the name its options give it;
    // left to itself it derives the name from the site URL (with a __Secure-
    // prefix over https). Naming it here and sending the token under that
    // same name keeps the request and the read in step.
    const options = { ...getAuthOptions(req, res), cookies: { sessionToken: { name: SESSION_COOKIE } } }
    req.cookies[options.cookies.sessionToken.name] = await encode({ token, secret: SECRET })
    return getServerSession(req, res, options)
  }

  test('a session token without an account id gives no session', async () => {
    await expect(read({ anon: true })).resolves.toBeNull()
  })

  // the control for the case above: the same request, carrying a token
  // that names an account, is found and resolved
  test('a session token with an account id still gives a session', async () => {
    const session = await read({ id: 7, name: 'seven' })
    expect(session.user.id).toBe(7)
  })
})

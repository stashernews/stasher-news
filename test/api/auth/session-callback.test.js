/* eslint-env jest */
// A session token without an account id is the anonymous state: the session
// callback reports no session.
import { getAuthOptions } from '@/pages/api/auth/[...nextauth]'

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

  test('reports no session for a token without an account id', async () => {
    const result = await report({ anon: true, iat: 1700000000, exp: 1700300000 })
    expect(Object.keys(result)).toEqual([])
  })
})

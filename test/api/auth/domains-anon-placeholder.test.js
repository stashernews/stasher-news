/* eslint-env jest */
// The custom-domain hand-off reads the session with next-auth's getToken(),
// which only decrypts the JWE and never runs the app's jwt callback. A token
// minted before the placeholder was refused at issuance still names
// USER_ID.anon (27): it must be treated as no session here, and no session may
// be minted for 27. Handler doubles as in test/lib/onion-auth-redirect.test.js.
import models from '../../../api/models'
import code from '@/pages/api/auth/domains/code'
import token from '@/pages/api/auth/domains/token'
import { encode, decode } from 'next-auth/jwt'
import { SESSION_COOKIE } from '@/lib/auth'
import { deriveChallenge } from '@/lib/domains/auth'
import { getDomainMapping } from '@/lib/domains'
import { USER_ID } from '@/lib/constants'

// The suite mints real JWEs; CI has no ambient secret.
process.env.NEXTAUTH_SECRET = process.env.NEXTAUTH_SECRET || 'domains-anon-placeholder-test-secret'

jest.mock(`${process.cwd()}/api/models`, () => ({
  __esModule: true,
  default: {
    domain: { findUnique: jest.fn(async () => ({ id: 2 })) },
    domainAuthRequest: { create: jest.fn(async ({ data }) => ({ id: 10, ...data })) },
    $transaction: jest.fn()
  }
}))

// lib/domains parses NEXT_PUBLIC_URL at module scope; the handlers need only
// the main origin.
jest.mock(`${process.cwd()}/lib/domains`, () => ({
  __esModule: true,
  SN_MAIN_DOMAIN: new URL('https://stasher.news'),
  getDomainMapping: jest.fn(async () => null)
}))

// the middleware only selects which stored JWT is the session; the tests place
// the token themselves
jest.mock(`${process.cwd()}/lib/auth`, () => ({
  __esModule: true,
  ...jest.requireActual(`${process.cwd()}/lib/auth`),
  multiAuthMiddleware: jest.fn(async req => req)
}))

const DOMAIN = 'alpha.example'
const ANON = USER_ID.anon
const ACCOUNT = 42
const HEX = c => c.repeat(64)
const CHALLENGE = HEX('a')

const previous = { NEXT_PUBLIC_URL: process.env.NEXT_PUBLIC_URL }
beforeAll(() => {
  // safeRedirectPath resolves relative targets against the main origin. The
  // session cookie name is fixed when lib/auth loads, so NEXTAUTH_URL, which
  // next-auth reads for it, is left untouched.
  process.env.NEXT_PUBLIC_URL = 'https://stasher.news'
})
afterAll(() => {
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

// A real session token for `id`, in the two places next-auth's getToken reads.
const tokenFor = id => encode({ token: { id }, secret: process.env.NEXTAUTH_SECRET })
const withToken = async (req, id, carrier) => {
  if (carrier === 'Authorization: Bearer') req.headers.authorization = `Bearer ${await tokenFor(id)}`
  else req.cookies[SESSION_COOKIE] = await tokenFor(id)
  return req
}
const CARRIERS = ['a session cookie', 'Authorization: Bearer']

const makeRes = () => {
  const res = {
    statusCode: 200,
    body: undefined,
    location: undefined,
    status (code) { res.statusCode = code; return res },
    json (body) { res.body = body; return res },
    redirect (status, location) { res.statusCode = status; res.location = location; return res }
  }
  return res
}

const codeReq = () => ({
  method: 'GET',
  query: { domain: DOMAIN, redirectUri: '/items/3', challenge: CHALLENGE },
  cookies: {},
  headers: {}
})

// The exchange's transaction: an ACTIVE domain and one unconsumed code that
// was issued for `userId`.
const storedCodeFor = userId => ({
  $queryRaw: async () => [{ id: 2, tokenVersion: 3 }],
  domainAuthRequest: {
    findUnique: async () => ({ id: 10, userId, domainId: 2, challenge: deriveChallenge(HEX('c')) }),
    delete: jest.fn()
  },
  user: { findUnique: async () => ({ id: userId, name: 'who', photoId: null }) }
})
const tokenReq = () => ({
  method: 'POST',
  body: { code: HEX('b'), domainName: DOMAIN, verifier: HEX('c') },
  cookies: {},
  headers: {}
})

const LOGIN = 'https://alpha.example/login?callbackUrl=%2Fitems%2F3'

beforeEach(() => {
  jest.clearAllMocks()
  getDomainMapping.mockResolvedValue(null)
  // the handlers log the refusal; keep the output readable
  jest.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => jest.restoreAllMocks())

describe('domains/code', () => {
  test.each(CARRIERS)('a 27 token as %s issues no DomainAuthRequest and takes the no-session path', async carrier => {
    const res = makeRes()
    await code(await withToken(codeReq(), ANON, carrier), res)

    expect(models.domainAuthRequest.create).not.toHaveBeenCalled()
    expect(res.statusCode).toBe(302)
    expect(res.location).toBe(LOGIN)
  })

  test('without a token the visitor is sent to the custom-domain login', async () => {
    const res = makeRes()
    await code(codeReq(), res)

    expect(models.domainAuthRequest.create).not.toHaveBeenCalled()
    expect(res.location).toBe(LOGIN)
  })

  test('a token for an ordinary account issues the code for that account, as before', async () => {
    const res = makeRes()
    await code(await withToken(codeReq(), ACCOUNT, 'a session cookie'), res)

    expect(models.domainAuthRequest.create).toHaveBeenCalledTimes(1)
    const { data } = models.domainAuthRequest.create.mock.calls[0][0]
    expect(data).toMatchObject({ userId: ACCOUNT, domainId: 2, challenge: CHALLENGE, code: expect.any(String) })
    expect(res.statusCode).toBe(302)
    expect(res.location).toBe(`https://${DOMAIN}/api/auth/domains/verify?code=${data.code}&redirectUri=%2Fitems%2F3`)
  })

  test('a domain-bound token is never a session on the main-origin hand-off, even on its own host', async () => {
    getDomainMapping.mockResolvedValue({ id: 2, tokenVersion: 3 })
    const req = codeReq()
    req.headers.host = DOMAIN
    req.cookies[SESSION_COOKIE] = await encode({
      token: { id: ACCOUNT, domainName: DOMAIN, domainId: 2, tokenVersion: 3 },
      secret: process.env.NEXTAUTH_SECRET
    })
    const res = makeRes()
    await code(req, res)

    expect(models.domainAuthRequest.create).not.toHaveBeenCalled()
    expect(res.statusCode).toBe(302)
    expect(res.location).toBe(LOGIN)
  })
})

describe('domains/token', () => {
  test('no session is minted for a code that names the placeholder account', async () => {
    models.$transaction.mockImplementation(async fn => fn(storedCodeFor(ANON)))
    const mint = jest.spyOn(require('next-auth/jwt'), 'encode')
    const res = makeRes()
    await token(tokenReq(), res)

    expect(mint).not.toHaveBeenCalled()
    expect(res.statusCode).toBe(500)
    expect(res.body).toEqual({ status: 'ERROR', reason: 'cannot create session token' })
  })

  test('a code for an ordinary account still mints its domain-bound session', async () => {
    models.$transaction.mockImplementation(async fn => fn(storedCodeFor(ACCOUNT)))
    const res = makeRes()
    await token(tokenReq(), res)

    expect(res.statusCode).toBe(200)
    expect(res.body.status).toBe('OK')
    expect(res.body.user).toEqual({ id: ACCOUNT, name: 'who', photoId: null })
    expect(await decode({ token: res.body.sessionToken, secret: process.env.NEXTAUTH_SECRET }))
      .toMatchObject({ id: ACCOUNT, sub: ACCOUNT, domainName: DOMAIN, domainId: 2, tokenVersion: 3 })
  })
})

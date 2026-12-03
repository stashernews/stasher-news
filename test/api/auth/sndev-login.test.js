/* eslint-env jest */
import * as cookie from 'cookie'
import prisma from '../../../api/models'
import handler from '../../../pages/api/auth/sndev-login'
import { EMAIL_BIND_COOKIE, emailBindHash, emailBindValue } from '../../../lib/email-bind'

jest.mock('../../../api/models', () => ({
  __esModule: true,
  default: {
    verificationToken: { findFirst: jest.fn() }
  }
}))

const magicToken = 'fe'.repeat(32)
const tokenHash = () => emailBindHash(magicToken, process.env.NEXTAUTH_SECRET)
const previousSecret = process.env.NEXTAUTH_SECRET
const previousNodeEnv = process.env.NODE_ENV

beforeAll(() => {
  process.env.NEXTAUTH_SECRET = 'sndev-login-test-secret'
  prisma.verificationToken.findFirst.mockImplementation(async ({ where }) =>
    where.identifier === 'bob@sndev.team' &&
    where.token === emailBindHash(magicToken, process.env.NEXTAUTH_SECRET)
      ? { id: 1 }
      : null)
})

afterAll(() => {
  if (previousSecret === undefined) delete process.env.NEXTAUTH_SECRET
  else process.env.NEXTAUTH_SECRET = previousSecret
})

afterEach(() => {
  if (previousNodeEnv === undefined) delete process.env.NODE_ENV
  else process.env.NODE_ENV = previousNodeEnv
})

const makeRes = () => {
  const res = {
    statusCode: 200,
    body: undefined,
    headers: {},
    location: undefined,
    status (code) { res.statusCode = code; return res },
    json (body) { res.body = body; return res },
    end () { return res },
    redirect (code, location) { res.statusCode = code; res.location = location; return res },
    setHeader (name, value) { res.headers[name.toLowerCase()] = value },
    appendHeader (name, value) { res.headers[name.toLowerCase()] = value }
  }
  return res
}

const makeReq = (overrides = {}) => ({
  query: { nym: 'bob', token: magicToken },
  headers: { host: 'localhost:3000' },
  ...overrides
})

test('binds the issued dev token to the browser and redirects to the email callback', async () => {
  const res = makeRes()
  await handler(makeReq(), res)

  expect(res.statusCode).toBe(302)
  expect(res.location).toBe(`/api/auth/callback/email?token=${magicToken}&email=bob%40sndev.team`)
  const parsed = cookie.parse(res.headers['set-cookie'])
  expect(parsed[EMAIL_BIND_COOKIE]).toBe(
    emailBindValue('bob@sndev.team', tokenHash(), process.env.NEXTAUTH_SECRET)
  )
})

test('accepts 127.0.0.1 as a loopback host', async () => {
  const res = makeRes()
  await handler(makeReq({ headers: { host: '127.0.0.1:3000' } }), res)
  expect(res.statusCode).toBe(302)
})

test('is unavailable in production', () => {
  process.env.NODE_ENV = 'production'
  const res = makeRes()
  handler(makeReq(), res)
  expect(res.statusCode).toBe(404)
  expect(res.headers['set-cookie']).toBeUndefined()
})

test('rejects non-loopback hosts', () => {
  const res = makeRes()
  handler(makeReq({ headers: { host: 'example.com' } }), res)
  expect(res.statusCode).toBe(404)
  expect(res.headers['set-cookie']).toBeUndefined()
})

test('rejects an invalid nym', () => {
  const res = makeRes()
  handler(makeReq({ query: { nym: '../bob' } }), res)
  expect(res.statusCode).toBe(400)
  expect(res.headers['set-cookie']).toBeUndefined()
})

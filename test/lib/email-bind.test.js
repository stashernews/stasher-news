/* eslint-env jest */
import * as cookie from 'cookie'
import {
  EMAIL_BIND_COOKIE,
  emailBindHash,
  emailBindValue,
  emailBindMatches,
  setEmailBindCookie
} from '../../lib/email-bind'

const IDENTIFIER = 'user@example.com'
const TOKEN = 'a1b2c3'

beforeAll(() => {
  process.env.NEXTAUTH_SECRET = 'email-bind-test-secret'
})

test('the bind value matches only the same identifier and code hash', () => {
  const hash = emailBindHash(TOKEN)
  const value = emailBindValue(IDENTIFIER, hash)
  expect(emailBindMatches(value, IDENTIFIER, hash)).toBe(true)
  expect(emailBindMatches(value, 'other@example.com', hash)).toBe(false)
  expect(emailBindMatches(value, IDENTIFIER, emailBindHash('other-token'))).toBe(false)
})

test('a missing, empty, or malformed bind value never matches', () => {
  const hash = emailBindHash(TOKEN)
  expect(emailBindMatches(undefined, IDENTIFIER, hash)).toBe(false)
  expect(emailBindMatches('', IDENTIFIER, hash)).toBe(false)
  expect(emailBindMatches('short', IDENTIFIER, hash)).toBe(false)
})

test('the bind cookie is httpOnly, SameSite=Lax, and carries the same value', () => {
  const hash = emailBindHash(TOKEN)
  const headers = []
  const res = { appendHeader: (name, value) => headers.push([name, value]) }
  setEmailBindCookie(res, { headers: {} }, IDENTIFIER, hash, 300)
  const parsed = cookie.parse(headers[0][1])
  expect(parsed[EMAIL_BIND_COOKIE]).toBe(emailBindValue(IDENTIFIER, hash))
  expect(headers[0][1]).toContain('HttpOnly')
  expect(headers[0][1]).toContain('SameSite=Lax')
  expect(headers[0][1]).toContain('Max-Age=300')
})

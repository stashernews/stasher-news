/* eslint-env jest */
import { getValidatedSessionToken } from '../../lib/validated-session'
import { domainBoundSession } from '../../lib/domain-session'
import { getToken } from 'next-auth/jwt'

jest.mock('next-auth/jwt', () => ({ getToken: jest.fn() }))
jest.mock('../../lib/domain-session', () => ({ domainBoundSession: jest.fn() }))

const req = {
  cookies: { 'next-auth.session-token': 'jwe' },
  headers: {
    cookie: 'next-auth.session-token=jwe',
    authorization: 'Bearer attacker-supplied'
  }
}

beforeEach(() => {
  getToken.mockReset()
  domainBoundSession.mockReset()
})

test('no decrypted token is no session', async () => {
  getToken.mockResolvedValue(null)
  await expect(getValidatedSessionToken(req)).resolves.toBeNull()
})

test('the anonymous placeholder is never a session', async () => {
  getToken.mockResolvedValue({ id: 27 })
  await expect(getValidatedSessionToken(req)).resolves.toBeNull()
  expect(domainBoundSession).not.toHaveBeenCalled()
})

test('a domain-bound token is checked by the shared validator', async () => {
  const token = { id: 42, domainName: 'alpha.example' }
  getToken.mockResolvedValue(token)
  domainBoundSession.mockResolvedValue(token)
  await expect(getValidatedSessionToken(req)).resolves.toBe(token)
  expect(domainBoundSession).toHaveBeenCalledWith(token, req)
})

test('a refused domain token is no session', async () => {
  getToken.mockResolvedValue({ id: 42, domainName: 'alpha.example' })
  domainBoundSession.mockResolvedValue(null)
  await expect(getValidatedSessionToken(req)).resolves.toBeNull()
})

test('a validator failure is no session, never an unhandled error', async () => {
  getToken.mockResolvedValue({ id: 42, domainName: 'alpha.example' })
  domainBoundSession.mockRejectedValue(new Error('domain lookup failed'))
  await expect(getValidatedSessionToken(req)).resolves.toBeNull()
})

test('cookieOnly never hands Authorization: Bearer to getToken', async () => {
  getToken.mockResolvedValue(null)
  await getValidatedSessionToken(req, { cookieOnly: true })
  expect(getToken).toHaveBeenCalledWith({
    req: {
      cookies: req.cookies,
      headers: { cookie: req.headers.cookie }
    }
  })
})

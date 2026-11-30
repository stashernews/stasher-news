/* eslint-env jest */
import * as cookie from 'cookie'
import { getAuthOptions } from '../../../pages/api/auth/[...nextauth]'
import { EMAIL_BIND_COOKIE, emailBindHash, emailBindValue } from '../../../lib/email-bind'

process.env.LOGIN_EMAIL_SERVER = 'smtp://127.0.0.1:1'
process.env.LOGIN_EMAIL_FROM = 'noreply@example.test'
process.env.NEXTAUTH_SECRET = process.env.NEXTAUTH_SECRET || 'email-bind-send-test'
process.env.NEXTAUTH_URL = process.env.NEXTAUTH_URL || 'https://stasher.news'
process.env.NEXT_PUBLIC_URL = process.env.NEXT_PUBLIC_URL || 'https://stasher.news'

jest.mock('../../../api/models', () => ({
  __esModule: true,
  default: { user: { findUnique: jest.fn(async () => null) } }
}))

jest.mock('../../../lib/auth-send-limiter', () => ({
  __esModule: true,
  checkEmailSendAllowance: jest.fn(() => true),
  checkPubkeySignupAllowance: jest.fn(() => true)
}))

jest.mock('nodemailer', () => ({
  __esModule: true,
  default: { createTransport: jest.fn(() => ({ sendMail: jest.fn((mail, cb) => cb(null)) })) }
}))

jest.mock('../../../lib/domains', () => ({
  __esModule: true,
  getDomainMapping: async () => null,
  getDomainBranding: async () => null
}))

jest.mock('../../../lib/lexical/server/mentions', () => ({
  __esModule: true,
  extractMentions: () => ({ userNames: [], itemIds: [] })
}))

jest.mock('../../../api/payIn', () => ({ __esModule: true, default: {} }))
jest.mock('../../../components/editor', () => ({ __esModule: true, SNEditor: 'textarea' }))
jest.mock('../../../lib/lexical/server/html', () => ({
  __esModule: true,
  lexicalHTMLGenerator: async () => ''
}))
jest.mock('@auth/prisma-adapter', () => ({
  __esModule: true,
  PrismaAdapter: jest.fn(() => ({}))
}))

test('the send path binds the code to the requesting browser', async () => {
  const headers = []
  const res = { appendHeader: (name, value) => headers.push([name, value]) }
  const req = { cookies: {}, headers: {} }
  const raw = getAuthOptions(req, res).providers.find(p => p.id === 'email')
  const provider = { ...raw, ...raw.options }
  const token = 'raw-token'

  await provider.sendVerificationRequest({
    identifier: 'user@example.com',
    token,
    provider,
    url: 'https://stasher.news/api/auth/callback/email?token=raw-token'
  })

  const setCookie = headers.find(([name]) => name === 'Set-Cookie')[1]
  const parsed = cookie.parse(setCookie)
  expect(parsed[EMAIL_BIND_COOKIE]).toBe(
    emailBindValue('user@example.com', emailBindHash(token, process.env.NEXTAUTH_SECRET))
  )
  expect(setCookie).toContain('HttpOnly')
  expect(setCookie).toContain('SameSite=Lax')
  expect(setCookie).toContain('Max-Age=300')
})

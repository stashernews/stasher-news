/* eslint-env jest */
import { checkEmailSendAllowance, checkPubkeySignupAllowance, AUTH_EMAIL_IP_LIMIT, AUTH_EMAIL_IP_LIMIT_ONION, AUTH_EMAIL_IDENTIFIER_LIMIT, AUTH_PUBKEY_SIGNUP_LIMIT_ONION } from '@/lib/auth-send-limiter'
import { __resetForTests } from '@/lib/rate-limit'

jest.mock('../../lib/logger', () => ({ __esModule: true, logWarn: jest.fn() }))

const hdr = (ip) => ({ 'x-forwarded-for': `spoof.example, ${ip}` })

beforeEach(() => __resetForTests())

test('allows the first send', () => {
  expect(checkEmailSendAllowance({ identifier: 'a@example.com', headers: hdr('10.0.0.1') })).toBeNull()
})

test('blocks the identifier cooldown silently after N sends to one address', () => {
  for (let i = 0; i < AUTH_EMAIL_IDENTIFIER_LIMIT; i++) {
    expect(checkEmailSendAllowance({ identifier: 'victim@example.com', headers: hdr(`10.2.0.${i}`) })).toBeNull()
  }
  expect(checkEmailSendAllowance({ identifier: 'victim@example.com', headers: hdr('10.2.9.9') })).toBe('identifier')
})

test('identifier matching is case/whitespace insensitive (plus-addressing still distinct)', () => {
  for (let i = 0; i < AUTH_EMAIL_IDENTIFIER_LIMIT; i++) {
    checkEmailSendAllowance({ identifier: 'victim@example.com', headers: hdr(`10.3.0.${i}`) })
  }
  expect(checkEmailSendAllowance({ identifier: '  VICTIM@example.com ', headers: hdr('10.3.9.9') })).toBe('identifier')
  expect(checkEmailSendAllowance({ identifier: 'victim+1@example.com', headers: hdr('10.3.9.10') })).toBeNull()
})

test('blocks the per-IP burst regardless of identifier rotation', () => {
  for (let i = 0; i < AUTH_EMAIL_IP_LIMIT; i++) {
    expect(checkEmailSendAllowance({ identifier: `u${i}@example.com`, headers: hdr('10.0.0.9') })).toBeNull()
  }
  expect(checkEmailSendAllowance({ identifier: 'another@example.com', headers: hdr('10.0.0.9') })).toBe('ip')
})

const ONION = 'stasherabcdefghijklmnopqrstuvwxyz234567abcdefghijklmnopq.onion'

describe('onion mirror', () => {
  afterEach(() => { delete process.env.ONION_HOST })

  test('email codes share the larger mirror budget instead of the per-address one', () => {
    process.env.ONION_HOST = ONION
    const headers = { host: ONION, 'x-forwarded-for': '127.0.0.1' }
    for (let i = 0; i < AUTH_EMAIL_IP_LIMIT_ONION; i++) {
      expect(checkEmailSendAllowance({ identifier: `m${i}@example.com`, headers })).toBeNull()
    }
    expect(checkEmailSendAllowance({ identifier: 'one-more@example.com', headers })).toBe('ip')
  })

  test('phrase signups share the larger mirror budget', () => {
    process.env.ONION_HOST = ONION
    const headers = { host: ONION, 'x-forwarded-for': '127.0.0.1' }
    for (let i = 0; i < AUTH_PUBKEY_SIGNUP_LIMIT_ONION; i++) {
      expect(checkPubkeySignupAllowance({ headers })).toBe(true)
    }
    expect(checkPubkeySignupAllowance({ headers })).toBe(false)
  })

  test('a clearnet request that names the mirror in a forwarded header keeps its own address limit', () => {
    process.env.ONION_HOST = ONION
    const headers = { host: 'stasher.news', 'x-forwarded-host': ONION, 'x-forwarded-for': '10.9.0.1' }
    for (let i = 0; i < AUTH_EMAIL_IP_LIMIT; i++) {
      expect(checkEmailSendAllowance({ identifier: `c${i}@example.com`, headers })).toBeNull()
    }
    expect(checkEmailSendAllowance({ identifier: 'c-more@example.com', headers })).toBe('ip')
  })
})

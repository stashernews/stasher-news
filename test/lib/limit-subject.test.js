/* eslint-env jest */
import { isIngressOnion, limitSubject, subjectRateLimit, __resetSubjectLogsForTests } from '@/lib/limit-subject'
import { USER_ID } from '@/lib/constants'
import { __resetForTests } from '@/lib/rate-limit'
import { logWarn } from '@/lib/logger'

jest.mock('../../lib/logger', () => ({ __esModule: true, logWarn: jest.fn() }))

// the v3 address test/config/onion-caddy.test.js uses
const ONION = 'stasherabcdefghijklmnopqrstuvwxyz234567abcdefghijklmnopq.onion'
const mirror = (headers = {}) => ({ host: ONION, 'x-forwarded-for': '127.0.0.1', ...headers })
const clear = (headers = {}) => ({ host: 'stasher.news', 'x-forwarded-for': '203.0.113.9', ...headers })

beforeEach(() => {
  __resetForTests()
  __resetSubjectLogsForTests()
  jest.clearAllMocks()
  process.env.ONION_HOST = ONION
})

afterAll(() => { delete process.env.ONION_HOST })

describe('isIngressOnion', () => {
  test('is true only for a request whose Host is the configured mirror address', () => {
    expect(isIngressOnion(mirror())).toBe(true)
    expect(isIngressOnion(clear())).toBe(false)
    expect(isIngressOnion(mirror({ host: ONION.toUpperCase() }))).toBe(true)
  })

  test('ignores a client-settable forwarded host', () => {
    expect(isIngressOnion(clear({ 'x-forwarded-host': ONION }))).toBe(false)
  })

  test('is false when the mirror is unconfigured or misconfigured', () => {
    delete process.env.ONION_HOST
    expect(isIngressOnion(mirror())).toBe(false)
    process.env.ONION_HOST = 'stasher.news'
    expect(isIngressOnion(mirror())).toBe(false)
  })
})

describe('limitSubject', () => {
  test('clearnet counts the client address, as today', () => {
    expect(limitSubject({ headers: clear() })).toEqual({ kind: 'address', key: '203.0.113.9' })
  })

  test('a signed-out mirror request shares one budget for all of Tor', () => {
    expect(limitSubject({ headers: mirror() })).toEqual({ kind: 'onion', key: 'onion' })
  })

  test('a signed-in mirror request is counted per account', () => {
    expect(limitSubject({ me: { id: 42 }, headers: mirror() })).toEqual({ kind: 'account', key: 'user:42' })
  })

  test('the anonymous placeholder is not an account', () => {
    expect(limitSubject({ me: { id: USER_ID.anon }, headers: mirror() })).toEqual({ kind: 'onion', key: 'onion' })
  })

  test('a non-positive or non-integer account id is not an account', () => {
    expect(limitSubject({ me: { id: 'abc' }, headers: mirror() })).toEqual({ kind: 'onion', key: 'onion' })
    expect(limitSubject({ me: { id: 0 }, headers: mirror() })).toEqual({ kind: 'onion', key: 'onion' })
    expect(limitSubject({ me: { id: -1 }, headers: mirror() })).toEqual({ kind: 'onion', key: 'onion' })
    expect(limitSubject({ me: { id: null }, headers: mirror() })).toEqual({ kind: 'onion', key: 'onion' })
  })

  test('a forged forwarded host does not move a clearnet request onto the mirror budget', () => {
    expect(limitSubject({ me: { id: 42 }, headers: clear({ 'x-forwarded-host': ONION }) })).toEqual({ kind: 'address', key: '203.0.113.9' })
  })
})

describe('subjectRateLimit', () => {
  test('an onion subject gets the onion budget and an address subject the per-address one', () => {
    const onion = { kind: 'onion', key: 'onion' }
    const address = { kind: 'address', key: '203.0.113.9' }
    const opts = { name: 't', limit: 3, onionLimit: 30, windowMs: 60_000 }
    for (let i = 0; i < 30; i++) expect(subjectRateLimit({ ...opts, subject: onion }).allowed).toBe(true)
    expect(subjectRateLimit({ ...opts, subject: onion }).allowed).toBe(false)
    for (let i = 0; i < 3; i++) expect(subjectRateLimit({ ...opts, subject: address }).allowed).toBe(true)
    expect(subjectRateLimit({ ...opts, subject: address }).allowed).toBe(false)
  })

  test('an account subject is counted per account at the ordinary limit', () => {
    const opts = { name: 't', limit: 2, onionLimit: 20, windowMs: 60_000 }
    for (let i = 0; i < 2; i++) subjectRateLimit({ ...opts, subject: { kind: 'account', key: 'user:42' } })
    expect(subjectRateLimit({ ...opts, subject: { kind: 'account', key: 'user:42' } }).allowed).toBe(false)
    expect(subjectRateLimit({ ...opts, subject: { kind: 'account', key: 'user:43' } }).allowed).toBe(true)
  })

  test('logs a refusal with the limiter and the subject kind, at most once a minute', () => {
    const opts = { name: 't', limit: 1, windowMs: 60_000, subject: { kind: 'address', key: '203.0.113.9' } }
    subjectRateLimit(opts)
    subjectRateLimit(opts)
    subjectRateLimit(opts)
    expect(logWarn).toHaveBeenCalledTimes(1)
    expect(logWarn).toHaveBeenCalledWith({ limiter: 't', subject: 'address' }, 'rate limit refused')
  })
})

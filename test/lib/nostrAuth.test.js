/* eslint-env jest */
import { finalizeEvent, generateSecretKey, getEventHash } from 'nostr-tools'
import { schnorr } from '@noble/curves/secp256k1'
import { bytesToHex } from '@noble/hashes/utils.js'
import { verifyNostrAuthEvent, resolveAllowedOrigins, NOSTR_AUTH_MAX_BYTES } from '@/lib/nostrAuth'

jest.mock('../../lib/domains', () => ({
  __esModule: true,
  getDomainMapping: jest.fn(async () => null)
}))

const CHALLENGE = 'b'.repeat(64)
const ORIGIN = 'https://stasher.news'
const NOW = 1_760_000_000

function makeSignedEvent (overrides = {}, secretKey = generateSecretKey()) {
  const base = {
    kind: 27235,
    created_at: NOW,
    tags: [
      ['challenge', CHALLENGE],
      ['u', ORIGIN],
      ['method', 'GET']
    ],
    content: 'Stasher News Authentication',
    ...overrides
  }
  return finalizeEvent(base, secretKey)
}

describe('verifyNostrAuthEvent', () => {
  it('accepts a valid signed kind 27235 auth event', () => {
    const event = makeSignedEvent()
    const result = verifyNostrAuthEvent(JSON.stringify(event), {
      allowedOrigins: new Set([ORIGIN]),
      nowSeconds: NOW
    })
    expect(result).toEqual({ k1: CHALLENGE, pubkey: event.pubkey })
  })

  it('rejects a tampered content hash or signature', () => {
    const event = makeSignedEvent()
    expect(() => verifyNostrAuthEvent(JSON.stringify({ ...event, content: 'tampered' }), {
      allowedOrigins: new Set([ORIGIN]),
      nowSeconds: NOW
    })).toThrow(/event id/)

    const badSig = (event.sig[0] === '0' ? '1' : '0') + event.sig.slice(1)
    expect(() => verifyNostrAuthEvent(JSON.stringify({ ...event, sig: badSig }), {
      allowedOrigins: new Set([ORIGIN]),
      nowSeconds: NOW
    })).toThrow(/signature/)
  })

  it('rejects non-27235 event kinds', () => {
    const event = makeSignedEvent({ kind: 1 })
    expect(() => verifyNostrAuthEvent(JSON.stringify(event), {
      allowedOrigins: new Set([ORIGIN]),
      nowSeconds: NOW
    })).toThrow(/kind/)
  })

  it('rejects expired or far-future timestamps', () => {
    const oldEvent = makeSignedEvent({ created_at: NOW - 301 })
    expect(() => verifyNostrAuthEvent(JSON.stringify(oldEvent), {
      allowedOrigins: new Set([ORIGIN]),
      nowSeconds: NOW
    })).toThrow(/timestamp/)

    const futureEvent = makeSignedEvent({ created_at: NOW + 301 })
    expect(() => verifyNostrAuthEvent(JSON.stringify(futureEvent), {
      allowedOrigins: new Set([ORIGIN]),
      nowSeconds: NOW
    })).toThrow(/timestamp/)
  })

  it('rejects missing, duplicate, or malformed challenge tags', () => {
    const missing = makeSignedEvent({ tags: [['u', ORIGIN]] })
    expect(() => verifyNostrAuthEvent(JSON.stringify(missing), {
      allowedOrigins: new Set([ORIGIN]),
      nowSeconds: NOW
    })).toThrow(/challenge/)

    const dup = makeSignedEvent({ tags: [['challenge', CHALLENGE], ['challenge', 'c'.repeat(64)], ['u', ORIGIN]] })
    expect(() => verifyNostrAuthEvent(JSON.stringify(dup), {
      allowedOrigins: new Set([ORIGIN]),
      nowSeconds: NOW
    })).toThrow(/challenge/)

    const short = makeSignedEvent({ tags: [['challenge', 'abc'], ['u', ORIGIN]] })
    expect(() => verifyNostrAuthEvent(JSON.stringify(short), {
      allowedOrigins: new Set([ORIGIN]),
      nowSeconds: NOW
    })).toThrow(/challenge/)
  })

  it('rejects uppercase hex pubkeys', () => {
    const sk = generateSecretKey()
    const pubkey = bytesToHex(schnorr.getPublicKey(sk)).toUpperCase()
    const event = {
      kind: 27235,
      created_at: NOW,
      tags: [['challenge', CHALLENGE], ['u', ORIGIN]],
      content: 'Stasher News Authentication',
      pubkey
    }
    event.id = getEventHash({ ...event, pubkey: pubkey.toLowerCase() })
    event.sig = bytesToHex(schnorr.sign(event.id, sk))
    expect(() => verifyNostrAuthEvent(JSON.stringify(event), {
      allowedOrigins: new Set([ORIGIN]),
      nowSeconds: NOW
    })).toThrow(/pubkey/)
  })

  it('rejects events whose u tag origin is not allowed', () => {
    const event = makeSignedEvent({ tags: [['challenge', CHALLENGE], ['u', 'https://other.example']] })
    expect(() => verifyNostrAuthEvent(JSON.stringify(event), {
      allowedOrigins: new Set([ORIGIN]),
      nowSeconds: NOW
    })).toThrow(/origin/)

    const noU = makeSignedEvent({ tags: [['challenge', CHALLENGE]] })
    expect(() => verifyNostrAuthEvent(JSON.stringify(noU), {
      allowedOrigins: new Set([ORIGIN]),
      nowSeconds: NOW
    })).toThrow(/u tag/)
  })

  it('fails closed when allowedOrigins is an empty Set', () => {
    const event = makeSignedEvent()
    expect(() => verifyNostrAuthEvent(JSON.stringify(event), {
      allowedOrigins: new Set(),
      nowSeconds: NOW
    })).toThrow(/no allowed auth origins/)
  })

  it('rejects non-http(s) u tag schemes and clamps invalid x-forwarded-proto headers', async () => {
    const dataEvent = makeSignedEvent({ tags: [['challenge', CHALLENGE], ['u', 'data:text/plain,hello']] })
    expect(() => verifyNostrAuthEvent(JSON.stringify(dataEvent), {
      allowedOrigins: new Set([ORIGIN, 'null']),
      nowSeconds: NOW
    })).toThrow(/invalid u tag/)

    const prevUrl = process.env.NEXT_PUBLIC_URL
    process.env.NEXT_PUBLIC_URL = ORIGIN
    try {
      const origins = await resolveAllowedOrigins({ host: 'custom.example', 'x-forwarded-proto': 'javascript' })
      expect(origins.has('null')).toBe(false)
      expect(origins.has(ORIGIN)).toBe(true)
    } finally {
      if (prevUrl === undefined) delete process.env.NEXT_PUBLIC_URL
      else process.env.NEXT_PUBLIC_URL = prevUrl
    }
  })

  it('rejects oversized payloads', () => {
    const huge = 'x'.repeat(NOSTR_AUTH_MAX_BYTES + 1)
    expect(() => verifyNostrAuthEvent(huge, { nowSeconds: NOW })).toThrow(/payload/)
  })
})

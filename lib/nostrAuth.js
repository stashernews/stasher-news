import { createHash } from 'node:crypto'
import { schnorr } from '@noble/curves/secp256k1'
import { getDomainMapping } from '@/lib/domains'
import { isOnionOriginUrl, parseSafeHost } from '@/lib/safe-url'

export const NOSTR_AUTH_KIND = 27235
export const NOSTR_AUTH_MAX_SKEW_SECONDS = 300
export const NOSTR_AUTH_MAX_BYTES = 8192
export const NOSTR_HEX_64 = /^[0-9a-f]{64}$/
export const NOSTR_HEX_128 = /^[0-9a-f]{128}$/

/**
 * Verifies a signed Nostr authentication event (kind 27235).
 * Enforces lowercase hex identifiers, bounded payload size, recent timestamp,
 * a single 64-hex challenge tag, optional origin matching on the `u` tag,
 * SHA-256 event id equality, and a valid BIP-340 Schnorr signature.
 *
 * @param {string} eventJson
 * @param {{ allowedOrigins?: Set<string>, nowSeconds?: number }} [options]
 * @returns {{ k1: string, pubkey: string }}
 */
export function verifyNostrAuthEvent (eventJson, { allowedOrigins, nowSeconds = Math.floor(Date.now() / 1000) } = {}) {
  if (typeof eventJson !== 'string' || eventJson.length === 0 || eventJson.length > NOSTR_AUTH_MAX_BYTES) {
    throw new Error('invalid auth event payload')
  }

  let e
  try {
    e = JSON.parse(eventJson)
  } catch {
    throw new Error('invalid auth event json')
  }

  if (!e || typeof e !== 'object' || Array.isArray(e)) {
    throw new Error('invalid auth event object')
  }
  if (e.kind !== NOSTR_AUTH_KIND) {
    throw new Error('invalid event kind')
  }
  if (typeof e.pubkey !== 'string' || !NOSTR_HEX_64.test(e.pubkey)) {
    throw new Error('invalid pubkey')
  }
  if (typeof e.id !== 'string' || !NOSTR_HEX_64.test(e.id)) {
    throw new Error('invalid event id')
  }
  if (typeof e.sig !== 'string' || !NOSTR_HEX_128.test(e.sig)) {
    throw new Error('invalid signature')
  }
  if (typeof e.content !== 'string') {
    throw new Error('invalid event content')
  }
  if (!Number.isInteger(e.created_at) || Math.abs(nowSeconds - e.created_at) > NOSTR_AUTH_MAX_SKEW_SECONDS) {
    throw new Error('event timestamp out of range')
  }
  if (!Array.isArray(e.tags) || !e.tags.every(tag => Array.isArray(tag) && tag.every(v => typeof v === 'string'))) {
    throw new Error('invalid event tags')
  }

  const challengeTags = e.tags.filter(t => t[0] === 'challenge' && t.length === 2)
  if (challengeTags.length !== 1 || !NOSTR_HEX_64.test(challengeTags[0][1])) {
    throw new Error('expected a single valid challenge tag')
  }

  if (allowedOrigins !== undefined) {
    if (!(allowedOrigins instanceof Set) || allowedOrigins.size === 0) {
      throw new Error('no allowed auth origins configured')
    }
    const urlTags = e.tags.filter(t => t[0] === 'u' && t.length === 2)
    if (urlTags.length !== 1) {
      throw new Error('expected a single u tag matching site origin')
    }
    let parsedUrl
    try {
      parsedUrl = new URL(urlTags[0][1])
    } catch {
      throw new Error('invalid u tag url')
    }
    if ((parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') || parsedUrl.origin === 'null') {
      throw new Error('invalid u tag url')
    }
    if (!allowedOrigins.has(parsedUrl.origin)) {
      throw new Error('event origin does not match site origin')
    }
  }

  const serialized = JSON.stringify([0, e.pubkey, e.created_at, e.kind, e.tags, e.content])
  const id = createHash('sha256').update(serialized).digest('hex')
  if (id !== e.id) {
    throw new Error('invalid event id')
  }

  let valid = false
  try {
    valid = schnorr.verify(e.sig, e.id, e.pubkey)
  } catch {
    valid = false
  }
  if (!valid) {
    throw new Error('invalid signature')
  }

  return { k1: challengeTags[0][1], pubkey: e.pubkey }
}

function extractHeaderHost (headers) {
  if (!headers) return null
  if (typeof headers.get === 'function') {
    return headers.get('x-forwarded-host') || headers.get('host') || null
  }
  return headers['x-forwarded-host'] || headers.host || null
}

function extractHeaderProto (headers) {
  if (!headers) return null
  const raw = typeof headers.get === 'function' ? headers.get('x-forwarded-proto') : headers['x-forwarded-proto']
  if (typeof raw !== 'string') return null
  const value = raw.split(',')[0].trim().toLowerCase()
  return value === 'http' || value === 'https' ? value : null
}

/**
 * Builds the set of allowed request origins for verifying signed Nostr auth
 * events: configured public origin, configured onion origin, and any active
 * custom domain matching the request host.
 *
 * @param {Headers|Record<string, any>|null|undefined} headers
 * @returns {Promise<Set<string>>}
 */
export async function resolveAllowedOrigins (headers) {
  const origins = new Set()
  const publicUrl = process.env.NEXT_PUBLIC_URL
  if (publicUrl) {
    try {
      origins.add(new URL(publicUrl).origin)
    } catch {}
  }

  const onionHost = process.env.ONION_HOST?.trim().toLowerCase()
  if (onionHost) {
    const onionUrl = `http://${onionHost}`
    if (isOnionOriginUrl(onionUrl, onionHost)) {
      try {
        origins.add(new URL(onionUrl).origin)
      } catch {}
    }
  }

  const rawHost = extractHeaderHost(headers)
  const hostValue = typeof rawHost === 'string' ? rawHost.split(',')[0].trim() : null
  const parsedHost = hostValue ? parseSafeHost(hostValue) : null
  if (parsedHost) {
    try {
      const mapping = await getDomainMapping(parsedHost.hostname)
      if (mapping) {
        const proto = extractHeaderProto(headers) || (publicUrl?.startsWith('http://') ? 'http' : 'https')
        origins.add(new URL(`${proto}://${hostValue}`).origin)
      }
    } catch {}
  }

  return origins
}

export function allowedAuthOrigins (req) {
  return resolveAllowedOrigins(req?.headers)
}

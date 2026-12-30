import WebSocket from 'isomorphic-ws'
import sharp from 'sharp'
import { nip19, verifyEvent } from 'nostr-tools'
import { AbstractSimplePool } from 'nostr-tools/pool'
import { snFetch } from '@/lib/fetch'
import { assertPublicHost, ssrfEnforced, ssrfSafeLookup } from '@/lib/ssrf'
import { TOR_REGEXP } from '@/lib/url'
import {
  IMAGE_PIXELS_MAX,
  MAX_BIO_TEXT_LENGTH,
  MAX_POST_TEXT_LENGTH,
  MAX_TITLE_LENGTH,
  UPLOAD_SIZE_MAX_AVATAR
} from '@/lib/constants'
import { NOSTR_MAX_RELAY_NUM, normalizeRelayUrl, validateNoteId } from '@/lib/nostr'

export { validateNoteId }

export const DEFAULT_PROFILE_RELAYS = [
  'wss://purplepag.es',
  'wss://relay.damus.io',
  'wss://nos.lol',
  'wss://relay.primal.net'
]

const MAX_RELAY_PAYLOAD_BYTES = 512 * 1024
const RELAY_HANDSHAKE_TIMEOUT_MS = 3000
const DEFAULT_RELAY_QUERY_TIMEOUT_MS = 4000
const MAX_AVATAR_REDIRECTS = 3
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])
const ALLOWED_SHARP_FORMATS = new Set(['jpeg', 'png', 'webp', 'gif', 'avif', 'heif'])
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\uFFFE\uFFFF]/g
const HEX_64_RE = /^[0-9a-f]{64}$/i
const URL_IN_TEXT_RE = /https?:\/\/[^\s<>)"']+/i

function stripControlChars (value) {
  if (typeof value !== 'string') return ''
  return value.replace(CONTROL_CHARS_RE, '')
}

function assertPublicRelayUrl (raw) {
  const normalized = normalizeRelayUrl(raw)
  if (!normalized) {
    throw new Error('relay url must use wss://')
  }
  const parsed = new URL(normalized)
  if (TOR_REGEXP.test(parsed.hostname)) {
    throw new Error('onion relay urls are not supported for server fetches')
  }
  if (ssrfEnforced()) {
    assertPublicHost(parsed.hostname)
  }
  return normalized
}

export function sanitizeRelayUrls (urls, { max = 6 } = {}) {
  if (!Array.isArray(urls)) return []
  const seen = new Set()
  const out = []
  for (const raw of urls) {
    try {
      const url = assertPublicRelayUrl(raw)
      if (!seen.has(url)) {
        seen.add(url)
        out.push(url)
        if (out.length >= max) break
      }
    } catch {
      // skip invalid or non-public relays
    }
  }
  return out
}

class SsrfSafeWebSocket extends WebSocket {
  constructor (address, protocols, options) {
    const safeUrl = assertPublicRelayUrl(String(address))
    const safeOptions = {
      ...(options && typeof options === 'object' ? options : {}),
      lookup: ssrfEnforced() ? ssrfSafeLookup : undefined,
      followRedirects: false,
      perMessageDeflate: false,
      maxPayload: MAX_RELAY_PAYLOAD_BYTES,
      handshakeTimeout: RELAY_HANDSHAKE_TIMEOUT_MS
    }
    if (protocols !== undefined && protocols !== null) {
      super(safeUrl, protocols, safeOptions)
    } else {
      super(safeUrl, safeOptions)
    }
  }
}

async function queryRelays (relays, filters, { timeoutMs = DEFAULT_RELAY_QUERY_TIMEOUT_MS, maxEvents = 40 } = {}) {
  const safeRelays = sanitizeRelayUrls(relays, { max: 6 })
  if (!safeRelays.length) return []

  const pool = new AbstractSimplePool({
    verifyEvent,
    websocketImplementation: SsrfSafeWebSocket
  })
  const eventsById = new Map()
  let timer
  let sub

  try {
    await new Promise(resolve => {
      let settled = false
      const done = () => {
        if (settled) return
        settled = true
        if (timer) clearTimeout(timer)
        try { sub?.close() } catch {}
        resolve()
      }

      timer = setTimeout(done, timeoutMs)
      try {
        sub = pool.subscribeManyEose(safeRelays, filters, {
          maxWait: timeoutMs,
          onevent: ev => {
            if (settled || !ev || typeof ev.id !== 'string' || eventsById.has(ev.id)) return
            if (eventsById.size >= maxEvents) {
              done()
              return
            }
            try {
              if (verifyEvent(ev)) {
                eventsById.set(ev.id, ev)
                if (eventsById.size >= maxEvents) done()
              }
            } catch {}
          },
          onclose: done
        })
      } catch {
        done()
      }
    })
  } finally {
    if (timer) clearTimeout(timer)
    try { sub?.close() } catch {}
    try { pool.destroy() } catch {}
  }

  return [...eventsById.values()]
}

function mergeRelays (userRelays = [], hintRelays = [], { maxHints = 2, maxTotal = 6 } = {}) {
  const hints = sanitizeRelayUrls(hintRelays, { max: maxHints })
  const user = sanitizeRelayUrls(userRelays, { max: maxTotal })
  return sanitizeRelayUrls([...hints, ...user, ...DEFAULT_PROFILE_RELAYS], { max: maxTotal })
}

export function sanitizeSuggestedName (raw) {
  if (typeof raw !== 'string') return null
  const cleaned = raw
    .trim()
    .replace(/[\s-]+/g, '_')
    .replace(/[^\w_]/g, '')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 32)
  return cleaned.length > 0 ? cleaned : null
}

function safePictureUrl (raw) {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  try {
    const parsed = new URL(trimmed)
    const allowHttp = !ssrfEnforced()
    if (parsed.protocol !== 'https:' && !(allowHttp && parsed.protocol === 'http:')) return null
    if (parsed.username || parsed.password) return null
    if (TOR_REGEXP.test(parsed.hostname)) return null
    if (ssrfEnforced()) assertPublicHost(parsed.hostname)
    return parsed.toString()
  } catch {
    return null
  }
}

export async function fetchNostrProfileFromRelays (pubkey, userRelays = []) {
  if (typeof pubkey !== 'string' || !HEX_64_RE.test(pubkey)) {
    throw new Error('invalid nostr pubkey')
  }
  const hex = pubkey.toLowerCase()
  const relays = mergeRelays(userRelays)
  const events = await queryRelays(relays, [
    { kinds: [0], authors: [hex], limit: 5 },
    { kinds: [10002], authors: [hex], limit: 5 }
  ], { maxEvents: 25 })

  let latestProfile = null
  let latestRelayList = null
  for (const ev of events) {
    if (ev.pubkey.toLowerCase() !== hex) continue
    if (ev.kind === 0 && (!latestProfile || ev.created_at > latestProfile.created_at)) {
      latestProfile = ev
    } else if (ev.kind === 10002 && (!latestRelayList || ev.created_at > latestRelayList.created_at)) {
      latestRelayList = ev
    }
  }

  let metadata = {}
  if (latestProfile?.content) {
    try {
      const parsed = JSON.parse(latestProfile.content)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        metadata = parsed
      }
    } catch {}
  }

  const relayUrls = latestRelayList?.tags
    ? sanitizeRelayUrls(
      latestRelayList.tags
        .filter(t => Array.isArray(t) && t[0] === 'r' && typeof t[1] === 'string')
        .map(t => t[1]),
      { max: NOSTR_MAX_RELAY_NUM }
    )
    : []

  const name = stripControlChars(metadata.name).trim() || null
  const displayName = stripControlChars(metadata.display_name || metadata.displayName).trim() || null
  const aboutRaw = stripControlChars(metadata.about).trim()
  const about = aboutRaw ? aboutRaw.slice(0, MAX_BIO_TEXT_LENGTH) : null
  const nip05 = stripControlChars(metadata.nip05).trim() || null
  const pictureUrl = safePictureUrl(metadata.picture)
  const suggestedName = sanitizeSuggestedName(name || displayName)

  return {
    pubkey: hex,
    name,
    displayName,
    suggestedName,
    about,
    pictureUrl,
    nip05,
    relays: relayUrls
  }
}

export async function fetchSafeAvatarBuffer (imageUrl, { size = 200, timeout = 8000 } = {}) {
  let currentUrl = safePictureUrl(imageUrl)
  if (!currentUrl) {
    throw new Error('unsupported avatar url')
  }

  let res = null
  for (let hop = 0; hop <= MAX_AVATAR_REDIRECTS; hop++) {
    res = await snFetch(currentUrl, {
      timeout,
      size: UPLOAD_SIZE_MAX_AVATAR,
      redirect: 'manual',
      headers: { accept: 'image/jpeg,image/png,image/webp,image/gif,image/avif,image/heif' }
    })

    if (REDIRECT_STATUSES.has(res.status)) {
      if (hop === MAX_AVATAR_REDIRECTS) {
        throw new Error('too many avatar redirects')
      }
      const location = res.headers.get('location')
      if (!location) {
        throw new Error('invalid avatar redirect')
      }
      let nextUrl
      try {
        nextUrl = new URL(location, currentUrl).toString()
      } catch {
        throw new Error('invalid avatar redirect')
      }
      const safeNext = safePictureUrl(nextUrl)
      if (!safeNext) {
        throw new Error('unsupported avatar url')
      }
      currentUrl = safeNext
      continue
    }
    break
  }

  if (!res || !res.ok) {
    throw new Error(`avatar download failed with status ${res?.status ?? 'unknown'}`)
  }

  const contentType = (res.headers.get('content-type') || '').toLowerCase().split(';')[0].trim()
  if (contentType && (contentType.startsWith('image/svg') || contentType.startsWith('text/') || contentType.startsWith('application/'))) {
    throw new Error('unsupported avatar content type')
  }

  const rawBuffer = Buffer.from(await res.arrayBuffer())
  if (rawBuffer.length === 0 || rawBuffer.length > UPLOAD_SIZE_MAX_AVATAR) {
    throw new Error('avatar size out of allowed range')
  }

  const img = sharp(rawBuffer, {
    limitInputPixels: IMAGE_PIXELS_MAX,
    failOn: 'error',
    sequentialRead: true
  })
  const metadata = await img.metadata()
  if (!metadata?.format || !ALLOWED_SHARP_FORMATS.has(metadata.format)) {
    throw new Error('unsupported avatar image format')
  }

  const buffer = await img
    .rotate()
    .resize(size, size, { fit: 'cover' })
    .jpeg({ quality: 85, mozjpeg: true })
    .toBuffer()

  return {
    buffer,
    width: size,
    height: size,
    contentType: 'image/jpeg'
  }
}

function isReplyNote (event) {
  if (event.kind !== 1 || !Array.isArray(event.tags)) return false
  return event.tags.some(t => Array.isArray(t) && t[0] === 'e' && t[3] !== 'mention')
}

function deriveTitle (text) {
  const clean = text.trim()
  if (!clean) return null
  const firstLine = clean.split(/\r?\n/)[0].trim()
  const candidate = firstLine || clean
  return candidate.length > MAX_TITLE_LENGTH ? candidate.slice(0, MAX_TITLE_LENGTH).trim() : candidate
}

function extractFirstUrl (text) {
  const match = text.match(URL_IN_TEXT_RE)
  if (!match) return null
  try {
    const parsed = new URL(match[0])
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null
    return parsed.toString()
  } catch {
    return null
  }
}

export function normalizeNostrNoteEvent (event, viewerPubkey) {
  const cleanContent = stripControlChars(event.content || '').trim()
  const tags = Array.isArray(event.tags) ? event.tags : []
  const pubkey = String(event.pubkey || '').toLowerCase()
  const isAddressable = event.kind >= 30000 && event.kind < 40000

  let noteId
  let title
  if (isAddressable) {
    const dTag = tags.find(t => Array.isArray(t) && t[0] === 'd' && typeof t[1] === 'string')?.[1] || ''
    noteId = nip19.naddrEncode({ kind: event.kind, pubkey, identifier: dTag })
    const rawTitle = tags.find(t => Array.isArray(t) && t[0] === 'title' && typeof t[1] === 'string')?.[1]
    title = stripControlChars(rawTitle || '').trim().slice(0, MAX_TITLE_LENGTH) || deriveTitle(cleanContent)
  } else {
    noteId = nip19.noteEncode(event.id)
    title = deriveTitle(cleanContent)
  }

  const text = cleanContent.length > MAX_POST_TEXT_LENGTH
    ? cleanContent.slice(0, MAX_POST_TEXT_LENGTH)
    : cleanContent
  const url = extractFirstUrl(text)
  const isMine = Boolean(viewerPubkey && pubkey === viewerPubkey.toLowerCase())

  return {
    noteId,
    kind: event.kind,
    pubkey,
    isMine,
    createdAt: new Date(event.created_at * 1000),
    title,
    text,
    url
  }
}

export async function fetchNostrNotesFromRelays (pubkey, userRelays = [], { limit = 15 } = {}) {
  if (typeof pubkey !== 'string' || !HEX_64_RE.test(pubkey)) {
    throw new Error('invalid nostr pubkey')
  }
  const hex = pubkey.toLowerCase()
  const safeLimit = Math.min(Math.max(Number(limit) || 15, 1), 30)
  const relays = mergeRelays(userRelays)

  const events = await queryRelays(relays, [
    { kinds: [1], authors: [hex], limit: Math.max(safeLimit * 4, 60) },
    { kinds: [30023], authors: [hex], limit: safeLimit }
  ], { maxEvents: Math.max(safeLimit * 5, 100) })

  const articlesByD = new Map()
  const shortNotes = []
  for (const ev of events) {
    if (ev.pubkey.toLowerCase() !== hex) continue
    if (ev.kind === 30023) {
      const dTag = (ev.tags || []).find(t => Array.isArray(t) && t[0] === 'd')?.[1] ?? ''
      const existing = articlesByD.get(dTag)
      if (!existing || ev.created_at > existing.created_at) {
        articlesByD.set(dTag, ev)
      }
    } else if (ev.kind === 1 && !isReplyNote(ev)) {
      shortNotes.push(ev)
    }
  }

  return [...articlesByD.values(), ...shortNotes]
    .sort((a, b) => b.created_at - a.created_at)
    .slice(0, safeLimit)
    .map(ev => normalizeNostrNoteEvent(ev, hex))
}

function extractNip19FromReference (reference) {
  if (typeof reference !== 'string') return null
  let value = reference.trim()
  if (!value || value.length > 1024) return null
  if (value.toLowerCase().startsWith('nostr:')) {
    value = value.slice(6).trim()
  }
  if (/^https?:\/\//i.test(value)) {
    try {
      const parsed = new URL(value)
      if (parsed.hostname === 'njump.me' || parsed.hostname.endsWith('.njump.me')) {
        value = parsed.pathname.replace(/^\/+/, '').split('/')[0]
      }
    } catch {
      return null
    }
  }
  return validateNoteId(value)
}

export async function fetchNostrNoteByReference (reference, viewerPubkey, userRelays = []) {
  const parsed = extractNip19FromReference(reference)
  if (!parsed) {
    throw new Error('invalid nostr note link or id')
  }

  let filter
  let hintRelays = []
  let expectedId = null
  let expectedAddr = null

  if (parsed.type === 'note') {
    expectedId = parsed.data
    filter = { ids: [parsed.data], limit: 1 }
  } else if (parsed.type === 'nevent') {
    expectedId = parsed.data.id
    hintRelays = parsed.data.relays || []
    filter = { ids: [parsed.data.id], limit: 1 }
  } else if (parsed.type === 'naddr') {
    expectedAddr = {
      kind: parsed.data.kind,
      pubkey: String(parsed.data.pubkey).toLowerCase(),
      identifier: parsed.data.identifier
    }
    hintRelays = parsed.data.relays || []
    filter = {
      kinds: [expectedAddr.kind],
      authors: [expectedAddr.pubkey],
      '#d': [expectedAddr.identifier],
      limit: 5
    }
  }

  const relays = mergeRelays(userRelays, hintRelays)
  const events = await queryRelays(relays, [filter], { maxEvents: 10 })

  const matching = events.filter(ev => {
    if (expectedId) return ev.id === expectedId
    if (expectedAddr) {
      const dTag = (ev.tags || []).find(t => Array.isArray(t) && t[0] === 'd')?.[1] ?? ''
      return ev.kind === expectedAddr.kind &&
        ev.pubkey.toLowerCase() === expectedAddr.pubkey &&
        dTag === expectedAddr.identifier
    }
    return false
  })

  if (!matching.length) return null
  matching.sort((a, b) => b.created_at - a.created_at)
  return normalizeNostrNoteEvent(matching[0], viewerPubkey)
}

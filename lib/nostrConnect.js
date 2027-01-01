import { SimplePool } from 'nostr-tools/pool'
import {
  generateSecretKey,
  getPublicKey,
  finalizeEvent,
  verifyEvent,
  nip44,
  nip04
} from 'nostr-tools'
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js'
import { DEFAULT_NIP46_RELAYS, normalizeRelayUrl } from '@/lib/nostr'

export const NIP46_KIND = 24133
export const DEFAULT_NIP46_PERMS = 'sign_event:27235,sign_event:1,sign_event:30023,sign_event:30402'
export const NIP46_SESSION_KEY = 'sn_nostr_signer_session'

const HEX_64_RE = /^[0-9a-f]{64}$/i
const NIP05_RE = /^(?:([^@]+)@)?([a-z0-9.-]+\.[a-z]{2,})$/i

function randomHex (bytes = 16) {
  if (typeof globalThis.crypto?.getRandomValues === 'function') {
    const arr = new Uint8Array(bytes)
    globalThis.crypto.getRandomValues(arr)
    return bytesToHex(arr)
  }
  return bytesToHex(generateSecretKey()).slice(0, bytes * 2)
}

function sanitizeAuthUrl (raw) {
  try {
    const parsed = new URL(raw)
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null
    return parsed.href
  } catch {
    return null
  }
}

export function buildNostrConnectUri ({
  clientPubkey,
  relays = DEFAULT_NIP46_RELAYS,
  secret,
  perms = DEFAULT_NIP46_PERMS,
  appName = 'Stasher News',
  appUrl
}) {
  const params = new URLSearchParams()
  for (const relay of relays) {
    const normalized = normalizeRelayUrl(relay)
    if (normalized) params.append('relay', normalized)
  }
  if (secret) params.set('secret', secret)
  if (perms) params.set('perms', perms)
  if (appName) params.set('name', appName)
  if (appUrl) params.set('url', appUrl)
  return `nostrconnect://${clientPubkey}?${params.toString()}`
}

export function decryptNip46Content (content, clientSecretKey, senderPubkey) {
  if (typeof content !== 'string' || !content) return null
  const isNip04 = content.includes('?iv=')
  const attempts = isNip04 ? ['nip04', 'nip44'] : ['nip44', 'nip04']

  for (const cipher of attempts) {
    try {
      if (cipher === 'nip04') {
        const plaintext = nip04.decrypt(clientSecretKey, senderPubkey, content)
        return { cipher: 'nip04', payload: JSON.parse(plaintext) }
      }
      const convKey = nip44.getConversationKey(clientSecretKey, senderPubkey)
      const plaintext = nip44.decrypt(content, convKey)
      return { cipher: 'nip44', payload: JSON.parse(plaintext) }
    } catch {
      // try the fallback cipher
    }
  }
  return null
}

function encryptNip46Content (payload, clientSecretKey, remoteSignerPubkey, cipher) {
  const plaintext = JSON.stringify(payload)
  if (cipher === 'nip04') {
    return nip04.encrypt(clientSecretKey, remoteSignerPubkey, plaintext)
  }
  const convKey = nip44.getConversationKey(clientSecretKey, remoteSignerPubkey)
  return nip44.encrypt(plaintext, convKey)
}

export class Nip46Client {
  constructor ({
    clientSecretKey,
    remoteSignerPubkey = null,
    relays = DEFAULT_NIP46_RELAYS,
    cipher = 'nip44',
    onAuthUrl,
    since
  }) {
    this.clientSecretKey = clientSecretKey
    this.clientPubkey = getPublicKey(clientSecretKey)
    this.remoteSignerPubkey = remoteSignerPubkey ? remoteSignerPubkey.toLowerCase() : null
    this.relays = [...new Set(relays.map(normalizeRelayUrl).filter(Boolean))]
    if (!this.relays.length) {
      throw new Error('no valid wss relays specified for remote signer')
    }
    this.cipher = cipher === 'nip04' ? 'nip04' : 'nip44'
    this.onAuthUrl = onAuthUrl
    this.since = since ?? Math.floor(Date.now() / 1000) - 120
    this.pool = new SimplePool()
    this.sub = null
    this.closed = false
    this.seenEventIds = new Set()
    this.pending = new Map()
    this.connectWaiter = null
    this.seq = 0
    this.idPrefix = randomHex(4)
    this._hiddenAt = 0
    this._lastResubscribeAt = Date.now()
    this._onVisibilityChange = () => {
      if (this.closed || typeof document === 'undefined') return
      if (document.visibilityState === 'hidden') {
        this._hiddenAt = Date.now()
        return
      }
      const now = Date.now()
      if (now - this._lastResubscribeAt < 2000) return
      this._lastResubscribeAt = now
      this._hiddenAt = 0
      this.resubscribe()
    }
    this._onFocus = () => {
      if (this.closed) return
      const now = Date.now()
      if (!this._hiddenAt || now - this._hiddenAt < 2500) return
      if (now - this._lastResubscribeAt < 2000) return
      this._lastResubscribeAt = now
      this._hiddenAt = 0
      this.resubscribe()
    }
    this._bindWakeListeners()
    this.subscribe()
  }

  _bindWakeListeners () {
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', this._onVisibilityChange)
    }
    if (typeof window !== 'undefined') {
      window.addEventListener('focus', this._onFocus)
    }
  }

  _unbindWakeListeners () {
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this._onVisibilityChange)
    }
    if (typeof window !== 'undefined') {
      window.removeEventListener('focus', this._onFocus)
    }
  }

  subscribe () {
    if (this.closed) return
    try { this.sub?.close() } catch {}
    this.sub = this.pool.subscribe(
      this.relays,
      {
        kinds: [NIP46_KIND],
        '#p': [this.clientPubkey],
        since: this.since
      },
      {
        onevent: ev => this._handleEvent(ev)
      }
    )
  }

  resubscribe () {
    if (this.closed) return
    this.subscribe()
  }

  _handleEvent (ev) {
    if (this.closed || !ev || typeof ev.id !== 'string') return
    if (this.seenEventIds.has(ev.id)) return
    this.seenEventIds.add(ev.id)

    try {
      if (!verifyEvent(ev)) return
    } catch {
      return
    }

    const sender = String(ev.pubkey || '').toLowerCase()
    if (this.remoteSignerPubkey && sender !== this.remoteSignerPubkey) return

    const decrypted = decryptNip46Content(ev.content, this.clientSecretKey, sender)
    if (!decrypted || !decrypted.payload || typeof decrypted.payload !== 'object') return

    const { cipher, payload } = decrypted
    this.cipher = cipher

    if (this.connectWaiter) {
      if (payload.result === this.connectWaiter.secret) {
        this.remoteSignerPubkey = sender
        const waiter = this.connectWaiter
        this.connectWaiter = null
        clearTimeout(waiter.timer)
        waiter.resolve(this)
      }
      return
    }

    const { id, result, error } = payload
    if (!id) return
    const req = this.pending.get(id)
    if (!req) return

    if (result === 'auth_url') {
      const safeUrl = sanitizeAuthUrl(error)
      if (safeUrl && this.onAuthUrl) this.onAuthUrl(safeUrl)
      return
    }

    clearTimeout(req.timer)
    this.pending.delete(id)
    if (error) {
      req.reject(new Error(typeof error === 'string' ? error : 'remote signer rejected request'))
    } else if (result !== undefined) {
      req.resolve(result)
    } else {
      req.reject(new Error('empty response from remote signer'))
    }
  }

  waitForConnectSecret (secret, { timeoutMs = 180_000 } = {}) {
    if (this.closed) return Promise.reject(new Error('signer connection closed'))
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.connectWaiter) {
          this.connectWaiter = null
          reject(new Error('timed out waiting for signer approval'))
        }
      }, timeoutMs)
      this.connectWaiter = { secret, resolve, reject, timer }
    })
  }

  async sendRequest (method, params = [], { timeoutMs = 60_000 } = {}) {
    if (this.closed) throw new Error('signer connection closed')
    if (!this.remoteSignerPubkey) throw new Error('remote signer is not connected')

    this.seq += 1
    const id = `${this.idPrefix}-${this.seq}`
    const content = encryptNip46Content(
      { id, method, params },
      this.clientSecretKey,
      this.remoteSignerPubkey,
      this.cipher
    )
    const event = finalizeEvent(
      {
        kind: NIP46_KIND,
        tags: [['p', this.remoteSignerPubkey]],
        content,
        created_at: Math.floor(Date.now() / 1000)
      },
      this.clientSecretKey
    )

    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id)
          reject(new Error('remote signer timed out'))
        }
      }, timeoutMs)

      this.pending.set(id, { resolve, reject, timer })
      if (!this.sub) this.subscribe()
      const publishes = this.pool.publish(this.relays, event)
      Promise.any(publishes).catch(() => {
        if (this.pending.has(id)) {
          clearTimeout(timer)
          this.pending.delete(id)
          reject(new Error('could not reach remote signer relays'))
        }
      })
    })
  }

  async signEvent (eventTemplate, { timeoutMs = 60_000 } = {}) {
    const result = await this.sendRequest('sign_event', [JSON.stringify(eventTemplate)], { timeoutMs })
    let signed
    try {
      signed = JSON.parse(result)
    } catch {
      throw new Error('invalid signed event returned by remote signer')
    }
    if (!verifyEvent(signed)) {
      throw new Error('remote signer returned an invalid signature')
    }
    return signed
  }

  toSession (userPubkey) {
    return {
      clientSecretKeyHex: bytesToHex(this.clientSecretKey),
      remoteSignerPubkey: this.remoteSignerPubkey,
      relays: this.relays,
      userPubkey: String(userPubkey || '').toLowerCase(),
      cipher: this.cipher
    }
  }

  close () {
    if (this.closed) return
    this.closed = true
    this._unbindWakeListeners()
    if (this.connectWaiter) {
      clearTimeout(this.connectWaiter.timer)
      this.connectWaiter.reject(new Error('signer connection closed'))
      this.connectWaiter = null
    }
    for (const req of this.pending.values()) {
      clearTimeout(req.timer)
      req.reject(new Error('signer connection closed'))
    }
    this.pending.clear()
    try { this.sub?.close() } catch {}
    this.sub = null
    try { this.pool.destroy() } catch {}
  }
}

export function createNostrConnectSession ({
  relays = DEFAULT_NIP46_RELAYS,
  appName = 'Stasher News',
  appUrl,
  perms = DEFAULT_NIP46_PERMS,
  onAuthUrl
} = {}) {
  const safeRelays = [...new Set(relays.map(normalizeRelayUrl).filter(Boolean))]
  const clientSecretKey = generateSecretKey()
  const clientPubkey = getPublicKey(clientSecretKey)
  const secret = randomHex(16)
  const origin = appUrl || (typeof window !== 'undefined' ? window.location.origin : 'https://stasher.news')
  const uri = buildNostrConnectUri({
    clientPubkey,
    relays: safeRelays,
    secret,
    perms,
    appName,
    appUrl: origin
  })
  const client = new Nip46Client({
    clientSecretKey,
    relays: safeRelays,
    onAuthUrl
  })

  return {
    uri,
    secret,
    client,
    waitForConnect: ({ timeoutMs = 180_000 } = {}) => client.waitForConnectSecret(secret, { timeoutMs }),
    close: () => client.close()
  }
}

async function resolveNip05BunkerPointer (input) {
  const match = input.match(NIP05_RE)
  if (!match) return null
  const name = (match[1] || '_').toLowerCase()
  const domain = match[2].toLowerCase()
  try {
    const res = await fetch(`https://${domain}/.well-known/nostr.json?name=${encodeURIComponent(name)}`, {
      redirect: 'error'
    })
    if (!res.ok) return null
    const data = await res.json()
    const names = data?.names && typeof data.names === 'object' ? data.names : {}
    const entry = Object.entries(names).find(([k]) => k.toLowerCase() === name)
    const pubkey = entry?.[1]?.toLowerCase()
    if (!pubkey || !HEX_64_RE.test(pubkey)) return null
    const nip46Relays = data?.nip46?.[pubkey] || data?.nip46?.[entry[1]] || data?.relays?.[pubkey] || []
    const relays = [...new Set((Array.isArray(nip46Relays) ? nip46Relays : []).map(normalizeRelayUrl).filter(Boolean))]
    if (!relays.length) return null
    return { pubkey, relays, secret: null }
  } catch {
    return null
  }
}

export function parseBunkerUrl (rawInput) {
  if (typeof rawInput !== 'string') return null
  const trimmed = rawInput.trim()
  if (!/^bunker:\/\//i.test(trimmed)) return null
  try {
    const parsed = new URL(`https://${trimmed.slice('bunker://'.length)}`)
    const pubkey = parsed.hostname.toLowerCase()
    if (!HEX_64_RE.test(pubkey)) return null
    const relays = [...new Set(parsed.searchParams.getAll('relay').map(normalizeRelayUrl).filter(Boolean))]
    if (!relays.length) return null
    const secret = parsed.searchParams.get('secret') || null
    return { pubkey, relays, secret }
  } catch {
    return null
  }
}

export async function connectBunker (rawInput, {
  perms = DEFAULT_NIP46_PERMS,
  onAuthUrl,
  timeoutMs = 45_000
} = {}) {
  const input = typeof rawInput === 'string' ? rawInput.trim() : ''
  if (!input) throw new Error('Token or NIP-05 address is required')

  let pointer = null
  if (/^bunker:\/\//i.test(input)) {
    pointer = parseBunkerUrl(input)
  } else {
    pointer = await resolveNip05BunkerPointer(input)
  }

  if (!pointer?.pubkey || !HEX_64_RE.test(pointer.pubkey)) {
    throw new Error('Invalid bunker token or NIP-05 address')
  }
  const relays = [...new Set((pointer.relays || []).map(normalizeRelayUrl).filter(Boolean))]
  if (!relays.length) {
    throw new Error('No valid relays found for remote signer')
  }

  const client = new Nip46Client({
    clientSecretKey: generateSecretKey(),
    remoteSignerPubkey: pointer.pubkey.toLowerCase(),
    relays,
    onAuthUrl
  })

  try {
    await client.sendRequest('connect', [pointer.pubkey.toLowerCase(), pointer.secret || '', perms], { timeoutMs })
    return client
  } catch (err) {
    client.close()
    throw err
  }
}

function getBrowserSessionStorage () {
  if (typeof window === 'undefined') return null
  try {
    return window.sessionStorage || null
  } catch {
    return null
  }
}

export function saveNip46Session (session) {
  const storage = getBrowserSessionStorage()
  if (!storage) return
  try {
    if (!session?.clientSecretKeyHex || !session?.remoteSignerPubkey || !session?.userPubkey || !session?.relays?.length) return
    storage.setItem(NIP46_SESSION_KEY, JSON.stringify(session))
  } catch {}
}

export function loadNip46Session (expectedUserPubkey) {
  const storage = getBrowserSessionStorage()
  if (!storage) return null
  if (!expectedUserPubkey || !HEX_64_RE.test(expectedUserPubkey)) {
    return null
  }
  try {
    const raw = storage.getItem(NIP46_SESSION_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw)
    if (
      !parsed ||
      typeof parsed.clientSecretKeyHex !== 'string' ||
      !HEX_64_RE.test(parsed.clientSecretKeyHex) ||
      typeof parsed.remoteSignerPubkey !== 'string' ||
      !HEX_64_RE.test(parsed.remoteSignerPubkey) ||
      typeof parsed.userPubkey !== 'string' ||
      parsed.userPubkey.toLowerCase() !== expectedUserPubkey.toLowerCase() ||
      !Array.isArray(parsed.relays) ||
      parsed.relays.length === 0
    ) {
      clearNip46Session()
      return null
    }
    return parsed
  } catch {
    clearNip46Session()
    return null
  }
}

export function createClientFromNip46Session (session, { onAuthUrl } = {}) {
  return new Nip46Client({
    clientSecretKey: hexToBytes(session.clientSecretKeyHex),
    remoteSignerPubkey: session.remoteSignerPubkey,
    relays: session.relays,
    cipher: session.cipher || 'nip44',
    onAuthUrl
  })
}

export function clearNip46Session () {
  const storage = getBrowserSessionStorage()
  if (!storage) return
  try {
    storage.removeItem(NIP46_SESSION_KEY)
  } catch {}
}

export async function publishEventToRelays (
  signedEvent,
  relays,
  { timeoutMs = 8000, graceAfterFirstMs = 1500, minSuccesses = 2 } = {}
) {
  const safeRelays = [...new Set((relays || []).map(normalizeRelayUrl).filter(Boolean))]
  if (!safeRelays.length) {
    return { successfulRelays: [], failedRelays: [] }
  }

  const targetSuccesses = Math.min(Math.max(1, minSuccesses), safeRelays.length)
  const pool = new SimplePool()
  const successfulRelays = []
  const failedMap = new Map()
  const pendingRelays = new Set(safeRelays)

  try {
    await new Promise(resolve => {
      let settled = false
      let overallTimer = null
      let graceTimer = null

      const finish = () => {
        if (settled) return
        settled = true
        if (overallTimer) clearTimeout(overallTimer)
        if (graceTimer) clearTimeout(graceTimer)
        resolve()
      }

      overallTimer = setTimeout(finish, timeoutMs)

      for (const relay of safeRelays) {
        let publishPromises
        try {
          publishPromises = pool.publish([relay], signedEvent)
        } catch (error) {
          pendingRelays.delete(relay)
          failedMap.set(relay, error)
          if (pendingRelays.size === 0) finish()
          continue
        }

        Promise.allSettled(publishPromises)
          .then(settledResults => {
            if (settled) return
            pendingRelays.delete(relay)
            const first = settledResults[0]
            if (first?.status === 'fulfilled') {
              successfulRelays.push(relay)
              if (successfulRelays.length >= targetSuccesses || pendingRelays.size === 0) {
                finish()
              } else if (!graceTimer) {
                graceTimer = setTimeout(finish, graceAfterFirstMs)
              }
            } else {
              failedMap.set(relay, first?.reason || new Error('publish failed'))
              if (pendingRelays.size === 0) finish()
            }
          })
          .catch(error => {
            if (settled) return
            pendingRelays.delete(relay)
            failedMap.set(relay, error)
            if (pendingRelays.size === 0) finish()
          })
      }
    })
  } finally {
    try { pool.destroy() } catch {}
  }

  const failedRelays = []
  for (const [relay, error] of failedMap.entries()) {
    failedRelays.push({ relay, error })
  }
  for (const relay of pendingRelays) {
    failedRelays.push({ relay, error: new Error('timeout') })
  }

  return { successfulRelays, failedRelays }
}

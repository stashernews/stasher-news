/* eslint-env jest */
import { finalizeEvent, generateSecretKey, getPublicKey, nip04, nip44 } from 'nostr-tools'
import { bytesToHex } from '@noble/hashes/utils.js'
import {
  buildNostrConnectUri,
  decryptNip46Content,
  parseBunkerUrl,
  Nip46Client,
  NIP46_SESSION_KEY,
  publishEventToRelays,
  clearNip46Session,
  saveNip46Session,
  loadNip46Session
} from '@/lib/nostrConnect'

let mockPublishImpl = () => [Promise.resolve()]

jest.mock('nostr-tools/pool', () => ({
  SimplePool: class MockPool {
    subscribe () { return { close: jest.fn() } }
    publish (relays, ev) { return mockPublishImpl(relays, ev) }
    destroy () {}
  }
}))

describe('buildNostrConnectUri', () => {
  it('encodes query parameters once without double-encoding perms', () => {
    const clientPubkey = 'a'.repeat(64)
    const uri = buildNostrConnectUri({
      clientPubkey,
      relays: ['wss://relay.nsec.app/'],
      secret: 'deadbeef',
      perms: 'sign_event:27235,sign_event:1',
      appName: 'Stasher News',
      appUrl: 'https://stasher.news'
    })
    expect(uri.startsWith(`nostrconnect://${clientPubkey}?`)).toBe(true)
    const parsed = new URL(uri.replace('nostrconnect://', 'https://'))
    expect(parsed.searchParams.get('perms')).toBe('sign_event:27235,sign_event:1')
    expect(parsed.searchParams.get('secret')).toBe('deadbeef')
    expect(parsed.searchParams.getAll('relay')).toEqual(['wss://relay.nsec.app'])
  })
})

describe('parseBunkerUrl', () => {
  it('accepts uppercase schemes/pubkeys and base64 secrets containing +', () => {
    const pk = 'A'.repeat(64)
    const parsed = parseBunkerUrl(`BUNKER://${pk}?relay=wss%3A%2F%2Frelay.nsec.app&secret=abc%2Bdef%3D`)
    expect(parsed).toEqual({
      pubkey: 'a'.repeat(64),
      relays: ['wss://relay.nsec.app'],
      secret: 'abc+def='
    })
  })
})

describe('decryptNip46Content', () => {
  it('decrypts both NIP-44 and NIP-04 payloads', () => {
    const clientSk = generateSecretKey()
    const signerSk = generateSecretKey()
    const clientPk = getPublicKey(clientSk)
    const signerPk = getPublicKey(signerSk)

    const payload = { id: '1', result: 'ok' }
    const convKey = nip44.getConversationKey(signerSk, clientPk)
    const c44 = nip44.encrypt(JSON.stringify(payload), convKey)
    expect(decryptNip46Content(c44, clientSk, signerPk)).toEqual({ cipher: 'nip44', payload })

    const c04 = nip04.encrypt(signerSk, clientPk, JSON.stringify(payload))
    expect(decryptNip46Content(c04, clientSk, signerPk)).toEqual({ cipher: 'nip04', payload })
  })
})

describe('Nip46Client connect secret validation', () => {
  it('ignores ack or mismatched secrets and only resolves on exact secret match', async () => {
    const clientSk = generateSecretKey()
    const signerSk = generateSecretKey()
    const clientPk = getPublicKey(clientSk)
    const convKey = nip44.getConversationKey(signerSk, clientPk)

    const client = new Nip46Client({
      clientSecretKey: clientSk,
      relays: ['wss://relay.nsec.app']
    })

    let resolved = false
    const promise = client.waitForConnectSecret('expected-secret', { timeoutMs: 2000 }).then(() => {
      resolved = true
    })

    const sendReply = (result) => {
      const ev = finalizeEvent({
        kind: 24133,
        created_at: Math.floor(Date.now() / 1000),
        tags: [['p', clientPk]],
        content: nip44.encrypt(JSON.stringify({ id: 'req-1', result }), convKey)
      }, signerSk)
      client._handleEvent(ev)
    }

    sendReply('ack')
    sendReply('wrong-secret')
    await Promise.resolve()
    expect(resolved).toBe(false)

    sendReply('expected-secret')
    await promise
    expect(resolved).toBe(true)
    expect(client.remoteSignerPubkey).toBe(getPublicKey(signerSk))
    client.close()
  })
})

describe('NIP-46 sessionStorage helpers', () => {
  const store = new Map()
  const prevWindow = global.window

  beforeEach(() => {
    store.clear()
    global.window = {
      sessionStorage: {
        getItem: k => store.get(k) ?? null,
        setItem: (k, v) => store.set(k, v),
        removeItem: k => store.delete(k)
      }
    }
  })

  afterEach(() => {
    global.window = prevWindow
  })

  it('returns cached session only for matching expected user pubkey and clears mismatches', () => {
    const session = {
      clientSecretKeyHex: bytesToHex(generateSecretKey()),
      remoteSignerPubkey: 'b'.repeat(64),
      userPubkey: 'c'.repeat(64),
      relays: ['wss://relay.nsec.app'],
      cipher: 'nip44'
    }
    saveNip46Session(session)
    expect(loadNip46Session('c'.repeat(64))).toEqual(session)
    expect(loadNip46Session('d'.repeat(64))).toBeNull()
    expect(store.has(NIP46_SESSION_KEY)).toBe(false)
  })

  it('no-ops safely when window.sessionStorage getter throws', () => {
    const win = {}
    Object.defineProperty(win, 'sessionStorage', {
      configurable: true,
      get: () => { throw new Error('SecurityError') }
    })
    global.window = win
    const session = {
      clientSecretKeyHex: bytesToHex(generateSecretKey()),
      remoteSignerPubkey: 'b'.repeat(64),
      userPubkey: 'c'.repeat(64),
      relays: ['wss://relay.nsec.app'],
      cipher: 'nip44'
    }

    expect(() => saveNip46Session(session)).not.toThrow()
    expect(loadNip46Session('c'.repeat(64))).toBeNull()
    expect(() => clearNip46Session()).not.toThrow()
  })
})

describe('publishEventToRelays', () => {
  beforeEach(() => {
    jest.useFakeTimers()
    mockPublishImpl = () => [Promise.resolve()]
  })

  afterEach(() => {
    jest.useRealTimers()
  })

  it('resolves as soon as minSuccesses relays accept without waiting for hanging relays', async () => {
    const never = new Promise(() => {})
    mockPublishImpl = (relays) => {
      if (relays[0] === 'wss://hang.example.com') return [never]
      return [Promise.resolve()]
    }

    let settled = false
    const promise = publishEventToRelays(
      { id: '1' },
      ['wss://fast1.example.com', 'wss://fast2.example.com', 'wss://hang.example.com'],
      { timeoutMs: 2000, graceAfterFirstMs: 500, minSuccesses: 2 }
    ).then(res => {
      settled = true
      return res
    })

    await jest.advanceTimersByTimeAsync(0)
    expect(settled).toBe(true)
    const result = await promise
    expect(result.successfulRelays.sort()).toEqual(['wss://fast1.example.com', 'wss://fast2.example.com'])
    expect(result.failedRelays.map(f => f.relay)).toEqual(['wss://hang.example.com'])
  })

  it('resolves after graceAfterFirstMs once one relay accepts', async () => {
    const never = new Promise(() => {})
    mockPublishImpl = (relays) => {
      if (relays[0] === 'wss://fast.example.com') return [Promise.resolve()]
      return [never]
    }

    let settled = false
    const promise = publishEventToRelays(
      { id: '2' },
      ['wss://fast.example.com', 'wss://slow.example.com'],
      { timeoutMs: 2000, graceAfterFirstMs: 60, minSuccesses: 2 }
    ).then(res => {
      settled = true
      return res
    })

    await jest.advanceTimersByTimeAsync(59)
    expect(settled).toBe(false)
    await jest.advanceTimersByTimeAsync(1)
    expect(settled).toBe(true)
    const result = await promise
    expect(result.successfulRelays).toEqual(['wss://fast.example.com'])
    expect(result.failedRelays.map(f => f.relay)).toEqual(['wss://slow.example.com'])
  })

  it('resolves immediately when the final pending relay succeeds after other relays failed', async () => {
    mockPublishImpl = (relays) => {
      if (relays[0] === 'wss://fail.example.com') {
        return [Promise.reject(new Error('rejected'))]
      }
      return [new Promise(resolve => setTimeout(resolve, 20))]
    }

    let settled = false
    const promise = publishEventToRelays(
      { id: '3' },
      ['wss://fail.example.com', 'wss://ok.example.com'],
      { timeoutMs: 2000, graceAfterFirstMs: 1500, minSuccesses: 2 }
    ).then(res => {
      settled = true
      return res
    })

    await jest.advanceTimersByTimeAsync(19)
    expect(settled).toBe(false)
    await jest.advanceTimersByTimeAsync(1)
    expect(settled).toBe(true)
    const result = await promise
    expect(result.successfulRelays).toEqual(['wss://ok.example.com'])
    expect(result.failedRelays.map(f => f.relay)).toEqual(['wss://fail.example.com'])
  })
})

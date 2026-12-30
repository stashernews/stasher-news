/* eslint-env jest */
import sharp from 'sharp'
import { nip19 } from 'nostr-tools'
import { snFetch } from '@/lib/fetch'
import {
  sanitizeRelayUrls,
  sanitizeSuggestedName,
  validateNoteId,
  normalizeNostrNoteEvent,
  fetchSafeAvatarBuffer,
  fetchNostrProfileFromRelays,
  fetchNostrNotesFromRelays
} from '@/lib/nostrServer'

let mockSubscribeCalls = []
let mockSubscribeEvents = []

jest.mock('nostr-tools/pool', () => ({
  AbstractSimplePool: class MockPool {
    subscribeManyEose (relays, filters, opts) {
      mockSubscribeCalls.push({ relays, filters })
      for (const ev of mockSubscribeEvents) {
        opts.onevent(ev)
      }
      opts.onclose()
      return { close: jest.fn() }
    }

    destroy () {}
  }
}))

jest.mock('nostr-tools', () => {
  const actual = jest.requireActual('nostr-tools')
  return {
    ...actual,
    verifyEvent: jest.fn(() => true)
  }
})

jest.mock('../../lib/fetch', () => ({
  __esModule: true,
  snFetch: jest.fn()
}))

const PUBKEY = 'a'.repeat(64)
const OTHER_PUBKEY = 'b'.repeat(64)
const EVENT_ID = 'c'.repeat(64)

describe('sanitizeRelayUrls', () => {
  const prevEnv = process.env.NODE_ENV
  beforeEach(() => {
    process.env.NODE_ENV = 'production'
  })
  afterEach(() => {
    process.env.NODE_ENV = prevEnv
  })

  it('keeps unique public wss relays and strips trailing slashes', () => {
    const result = sanitizeRelayUrls([
      'wss://RELAY.DAMUS.IO/',
      'wss://relay.damus.io',
      'wss://nos.lol/',
      'ws://relay.damus.io',
      'ws+unix:///var/run/relay.sock',
      'wss://127.0.0.1:8080',
      'wss://169.254.169.254/latest',
      'wss://example.onion'
    ], { max: 5 })
    expect(result).toEqual(['wss://relay.damus.io', 'wss://nos.lol'])
  })

  it('enforces the max cap', () => {
    const result = sanitizeRelayUrls([
      'wss://r1.example.com',
      'wss://r2.example.com',
      'wss://r3.example.com'
    ], { max: 2 })
    expect(result).toHaveLength(2)
  })
})

describe('sanitizeSuggestedName', () => {
  it('cleans display names to valid Stasher usernames', () => {
    expect(sanitizeSuggestedName('Alice-in Wonder! ')).toBe('Alice_in_Wonder')
    expect(sanitizeSuggestedName('___')).toBeNull()
    expect(sanitizeSuggestedName('a'.repeat(50))).toHaveLength(32)
  })
})

describe('validateNoteId', () => {
  it('accepts note, nevent, and naddr values and rejects npub or junk', () => {
    const note = nip19.noteEncode(EVENT_ID)
    const nevent = nip19.neventEncode({ id: EVENT_ID })
    const naddr = nip19.naddrEncode({ kind: 30023, pubkey: PUBKEY, identifier: 'hello' })
    const npub = nip19.npubEncode(PUBKEY)

    expect(validateNoteId(note)?.type).toBe('note')
    expect(validateNoteId(nevent)?.type).toBe('nevent')
    expect(validateNoteId(naddr)?.type).toBe('naddr')
    expect(validateNoteId(npub)).toBeNull()
    expect(validateNoteId('not-a-note')).toBeNull()
  })
})

describe('normalizeNostrNoteEvent', () => {
  it('normalizes kind 1 notes and strips control characters', () => {
    const ev = {
      id: EVENT_ID,
      kind: 1,
      pubkey: PUBKEY,
      created_at: 1_760_000_000,
      tags: [],
      content: 'Hello\u0007 Nostr\nCheck https://example.com/post'
    }
    const normalized = normalizeNostrNoteEvent(ev, PUBKEY)
    expect(normalized.noteId).toBe(nip19.noteEncode(EVENT_ID))
    expect(normalized.isMine).toBe(true)
    expect(normalized.title).toBe('Hello Nostr')
    expect(normalized.url).toBe('https://example.com/post')
  })

  it('normalizes kind 30023 articles and sets isMine=false for other authors', () => {
    const ev = {
      id: EVENT_ID,
      kind: 30023,
      pubkey: OTHER_PUBKEY,
      created_at: 1_760_000_000,
      tags: [['d', 'slug-1'], ['title', 'Long Form\u0008 Article']],
      content: 'Body text here'
    }
    const normalized = normalizeNostrNoteEvent(ev, PUBKEY)
    expect(normalized.noteId).toBe(nip19.naddrEncode({ kind: 30023, pubkey: OTHER_PUBKEY, identifier: 'slug-1' }))
    expect(normalized.isMine).toBe(false)
    expect(normalized.title).toBe('Long Form Article')
  })

  it('uses naddr and title tag for other addressable kinds (30000-39999)', () => {
    const ev = {
      id: EVENT_ID,
      kind: 30402,
      pubkey: PUBKEY,
      created_at: 1_760_000_000,
      tags: [['d', 'bounty-42'], ['title', 'Bounty Listing']],
      content: 'Listing details'
    }
    const normalized = normalizeNostrNoteEvent(ev, PUBKEY)
    expect(normalized.noteId).toBe(nip19.naddrEncode({ kind: 30402, pubkey: PUBKEY, identifier: 'bounty-42' }))
    expect(normalized.title).toBe('Bounty Listing')
  })
})

describe('fetchSafeAvatarBuffer', () => {
  const prevEnv = process.env.NODE_ENV
  beforeEach(() => {
    process.env.NODE_ENV = 'production'
    snFetch.mockReset()
  })
  afterEach(() => {
    process.env.NODE_ENV = prevEnv
  })

  it('rejects non-https, onion, and private addresses before fetching', async () => {
    await expect(fetchSafeAvatarBuffer('http://example.com/a.png')).rejects.toThrow(/unsupported/)
    await expect(fetchSafeAvatarBuffer('https://abc123.onion/a.png')).rejects.toThrow(/unsupported/)
    await expect(fetchSafeAvatarBuffer('https://127.0.0.1/a.png')).rejects.toThrow(/unsupported/)
    expect(snFetch).not.toHaveBeenCalled()
  })

  it('rejects SVG content types', async () => {
    snFetch.mockResolvedValue({
      ok: true,
      headers: new Map([['content-type', 'image/svg+xml']]),
      arrayBuffer: async () => Buffer.from('<svg></svg>')
    })
    await expect(fetchSafeAvatarBuffer('https://cdn.example.com/a.svg')).rejects.toThrow(/content type/)
  })

  it('rejects redirects to onion or private addresses and excessive redirect hops', async () => {
    snFetch.mockResolvedValueOnce({
      ok: false,
      status: 302,
      headers: new Map([['location', 'http://abc123.onion/avatar.png']])
    })
    await expect(fetchSafeAvatarBuffer('https://cdn.example.com/start.png')).rejects.toThrow(/unsupported/)
    expect(snFetch).toHaveBeenCalledTimes(1)

    snFetch.mockReset()
    snFetch.mockResolvedValueOnce({
      ok: false,
      status: 302,
      headers: new Map([['location', 'https://127.0.0.1/avatar.png']])
    })
    await expect(fetchSafeAvatarBuffer('https://cdn.example.com/start.png')).rejects.toThrow(/unsupported/)
    expect(snFetch).toHaveBeenCalledTimes(1)

    snFetch.mockReset()
    snFetch.mockResolvedValue({
      ok: false,
      status: 302,
      headers: new Map([['location', 'https://cdn.example.com/loop.png']])
    })
    await expect(fetchSafeAvatarBuffer('https://cdn.example.com/start.png')).rejects.toThrow(/too many/)
  })

  it('resizes valid images to square JPEG and strips metadata', async () => {
    const pngBuf = await sharp({
      create: { width: 400, height: 300, channels: 3, background: { r: 100, g: 120, b: 140 } }
    }).png().toBuffer()

    snFetch.mockResolvedValue({
      ok: true,
      headers: new Map([['content-type', 'image/png']]),
      arrayBuffer: async () => pngBuf
    })

    const result = await fetchSafeAvatarBuffer('https://cdn.example.com/pic.png', { size: 200 })
    expect(result.contentType).toBe('image/jpeg')
    expect(result.width).toBe(200)
    expect(result.height).toBe(200)
    const meta = await sharp(result.buffer).metadata()
    expect(meta.format).toBe('jpeg')
    expect(meta.width).toBe(200)
    expect(meta.height).toBe(200)
    expect(meta.exif).toBeUndefined()
  })
})

describe('relay query filters', () => {
  beforeEach(() => {
    mockSubscribeCalls = []
    mockSubscribeEvents = []
  })

  it('fetches kind 0 and kind 10002 in separate filters', async () => {
    mockSubscribeEvents = [
      {
        id: '1'.repeat(64),
        kind: 0,
        pubkey: PUBKEY,
        created_at: 1_760_000_000,
        tags: [],
        content: JSON.stringify({ name: 'alice' })
      },
      {
        id: '2'.repeat(64),
        kind: 10002,
        pubkey: PUBKEY,
        created_at: 1_760_000_001,
        tags: [['r', 'wss://nos.lol']],
        content: ''
      }
    ]

    const profile = await fetchNostrProfileFromRelays(PUBKEY)
    expect(mockSubscribeCalls).toHaveLength(1)
    expect(mockSubscribeCalls[0].filters).toEqual([
      { kinds: [0], authors: [PUBKEY], limit: 5 },
      { kinds: [10002], authors: [PUBKEY], limit: 5 }
    ])
    expect(profile.name).toBe('alice')
    expect(profile.relays).toEqual(['wss://nos.lol'])
  })

  it('queries a widened limit and returns top-level notes for reply-heavy authors', async () => {
    const replies = Array.from({ length: 40 }, (_, i) => ({
      id: i.toString(16).padStart(64, '0'),
      kind: 1,
      pubkey: PUBKEY,
      created_at: 1_760_000_500 - i,
      tags: [['e', 'f'.repeat(64), '', 'reply']],
      content: `Reply ${i}`
    }))
    const topLevel = {
      id: 'e'.repeat(64),
      kind: 1,
      pubkey: PUBKEY,
      created_at: 1_760_000_100,
      tags: [],
      content: 'Top-level note'
    }
    const article = {
      id: 'd'.repeat(64),
      kind: 30023,
      pubkey: PUBKEY,
      created_at: 1_760_000_050,
      tags: [['d', 'article-1'], ['title', 'Long Form']],
      content: 'Article body'
    }
    mockSubscribeEvents = [...replies, topLevel, article]

    const notes = await fetchNostrNotesFromRelays(PUBKEY, [], { limit: 15 })
    expect(mockSubscribeCalls).toHaveLength(1)
    expect(mockSubscribeCalls[0].filters).toEqual([
      { kinds: [1], authors: [PUBKEY], limit: 60 },
      { kinds: [30023], authors: [PUBKEY], limit: 15 }
    ])
    expect(notes.map(n => n.kind)).toEqual([1, 30023])
    expect(notes[0].text).toBe('Top-level note')
    expect(notes[1].title).toBe('Long Form')
  })
})

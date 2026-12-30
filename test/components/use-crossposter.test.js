/* eslint-env jest */
import { finalizeEvent, generateSecretKey, getPublicKey, nip19 } from 'nostr-tools'
import {
  UPDATE_NOTE_ID,
  assertExpectedSignerPubkey,
  buildCrosspostEvent,
  crosspostMatchesItem,
  itemToContent,
  noteIdForEvent,
  publishPreparedCrosspost
} from '@/components/use-crossposter'
import { publishEventToRelays } from '@/lib/nostrConnect'
import {
  PENDING_NOSTR_LINK_MAX_ATTEMPTS,
  getPendingCrosspost,
  recordPendingCrosspost
} from '@/lib/pending-nostr-crosspost'

jest.mock('../../components/editor', () => ({
  __esModule: true,
  SNEditor: 'textarea'
}))
jest.mock('../../lib/nostrConnect', () => ({
  __esModule: true,
  clearNip46Session: jest.fn(),
  createClientFromNip46Session: jest.fn(),
  loadNip46Session: jest.fn(() => null),
  publishEventToRelays: jest.fn(),
  saveNip46Session: jest.fn()
}))

beforeEach(() => {
  jest.clearAllMocks()
})

function makeStorage () {
  const map = new Map()
  return {
    getItem: k => map.get(k) ?? null,
    setItem: (k, v) => map.set(k, v),
    removeItem: k => map.delete(k)
  }
}

const SK1 = generateSecretKey()
const PK1 = getPublicKey(SK1)
const SK2 = generateSecretKey()
const PK2 = getPublicKey(SK2)

const BASE_ITEM = {
  id: '42',
  title: 'Original title',
  text: 'Original body',
  url: null,
  subNames: ['monero'],
  bountyPiconeros: null,
  pollCost: null,
  pollExpiresAt: null,
  poll: null,
  moneroWall: null,
  deletedAt: null,
  noteId: null
}

function makeSignedEntry (item = BASE_ITEM, overrides = {}) {
  const template = buildCrosspostEvent(item, { nowSeconds: 1_760_000_000 })
  const signedEvent = finalizeEvent(template, SK1)
  return {
    itemId: String(item.id),
    userId: '7',
    signedEvent,
    relays: ['wss://nos.lol'],
    noteId: 'note1mocked',
    published: false,
    linkAttempts: 0,
    ...overrides
  }
}

describe('use-crossposter pure builders', () => {
  it('cross-posts only the public teaser for a locked Monerowall post', () => {
    const item = {
      id: 42,
      title: 'Deep Dive',
      text: 'Public teaser paragraph.\n[monerowall]\nSecret paid body text!',
      subNames: ['monero'],
      moneroWall: { publiclyUnlocked: false }
    }
    const content = itemToContent(item, { includeTitle: false, baseUrl: 'https://stasher.news' })
    expect(content).toContain('Public teaser paragraph.')
    expect(content).not.toContain('[monerowall]')
    expect(content).not.toContain('Secret paid body text!')
    expect(content).toContain('Read full post on Stasher News:')
    expect(content).toContain('https://stasher.news/items/42')
  })

  it('strips the monerowall marker once unlocked', () => {
    const item = {
      id: 43,
      title: 'Unlocked Post',
      text: 'Intro.\n[monerowall]\nFull body.',
      moneroWall: { publiclyUnlocked: true }
    }
    const content = itemToContent(item, { includeTitle: false, baseUrl: 'https://stasher.news' })
    expect(content).toContain('Intro.')
    expect(content).toContain('Full body.')
    expect(content).not.toContain('[monerowall]')
  })

  it('builds discussions as kind 1 notes with title and hashtags', () => {
    const ev = buildCrosspostEvent({
      id: 55,
      title: 'Why privacy matters',
      text: 'Discussion body here.',
      subNames: ['Monero']
    }, { nowSeconds: 1_760_000_000, baseUrl: 'https://stasher.news' })

    expect(ev.kind).toBe(1)
    expect(ev.content).toContain('Why privacy matters')
    expect(ev.content).toContain('Discussion body here.')
    expect(ev.content).toContain('https://stasher.news/items/55')
    expect(ev.tags).toContainEqual(['t', 'stashernews'])
    expect(ev.tags).toContainEqual(['t', 'monero'])
  })

  it('formats bounties using bountyPiconeros in XMR and includes hashtags', () => {
    const ev = buildCrosspostEvent({
      id: 99,
      title: 'Build a tool',
      text: 'Details here',
      bountyPiconeros: '150000000000',
      subNames: ['Monero', 'bounties']
    }, { nowSeconds: 1_760_000_000, baseUrl: 'https://stasher.news' })

    expect(ev.kind).toBe(30402)
    expect(ev.tags).toContainEqual(['price', '0.15', 'XMR'])
    expect(ev.tags).toContainEqual(['t', 'stashernews'])
    expect(ev.tags).toContainEqual(['t', 'monero'])
    expect(ev.tags).toContainEqual(['t', 'bounties'])
    expect(JSON.stringify(ev.tags)).not.toContain('SATS')
  })

  it('computes naddr from the d tag regardless of tag order', () => {
    const pubkey = 'a'.repeat(64)
    const noteId = noteIdForEvent({
      kind: 30023,
      pubkey,
      id: 'b'.repeat(64),
      tags: [['t', 'stashernews'], ['d', '123']]
    })
    expect(noteId).toBe(nip19.naddrEncode({ kind: 30023, pubkey, identifier: '123' }))
  })
})

describe('assertExpectedSignerPubkey', () => {
  it('allows matching pubkeys case-insensitively and skips when unset', () => {
    expect(() => assertExpectedSignerPubkey(PK1.toUpperCase(), PK1)).not.toThrow()
    expect(() => assertExpectedSignerPubkey(PK2, null)).not.toThrow()
  })

  it('throws NOSTR_PUBKEY_MISMATCH when the active signer differs', () => {
    let caught
    try {
      assertExpectedSignerPubkey(PK2, PK1)
    } catch (err) {
      caught = err
    }
    expect(caught).toBeInstanceOf(Error)
    expect(caught.code).toBe('NOSTR_PUBKEY_MISMATCH')
    expect(caught.message).toMatch(/switch your extension or remote signer/i)
  })
})

describe('crosspostMatchesItem', () => {
  it('returns true for unchanged items and false when title, text, url, or subNames changed', () => {
    const entry = makeSignedEntry(BASE_ITEM)
    expect(crosspostMatchesItem(entry.signedEvent, BASE_ITEM)).toBe(true)
    expect(crosspostMatchesItem(entry.signedEvent, { ...BASE_ITEM, title: 'Updated title' })).toBe(false)
    expect(crosspostMatchesItem(entry.signedEvent, { ...BASE_ITEM, text: 'Updated body' })).toBe(false)
    expect(crosspostMatchesItem(entry.signedEvent, { ...BASE_ITEM, url: 'https://example.com' })).toBe(false)
    expect(crosspostMatchesItem(entry.signedEvent, { ...BASE_ITEM, subNames: ['bitcoin'] })).toBe(false)
  })

  it('matches randomized poll options regardless of server shuffle order', () => {
    const pollItem = {
      ...BASE_ITEM,
      pollCost: 1,
      pollExpiresAt: '2027-01-10T00:00:00.000Z',
      poll: {
        options: [
          { id: '2', option: 'Beta' },
          { id: '3', option: 'Gamma' },
          { id: '1', option: 'Alpha' }
        ]
      }
    }
    const entry = makeSignedEntry(pollItem)
    const reshuffled = {
      ...pollItem,
      poll: {
        options: [
          { id: '3', option: 'Gamma' },
          { id: '1', option: 'Alpha' },
          { id: '2', option: 'Beta' }
        ]
      }
    }
    const edited = {
      ...pollItem,
      poll: {
        options: [
          { id: '1', option: 'Alpha' },
          { id: '2', option: 'Beta-edited' },
          { id: '3', option: 'Gamma' }
        ]
      }
    }

    expect(crosspostMatchesItem(entry.signedEvent, reshuffled)).toBe(true)
    expect(crosspostMatchesItem(entry.signedEvent, edited)).toBe(false)
  })

  it('sorts poll options deterministically when ids are null or empty', () => {
    const first = {
      ...BASE_ITEM,
      pollCost: 1,
      pollExpiresAt: '2027-01-10T00:00:00.000Z',
      poll: {
        options: [
          { id: '', option: 'Charlie' },
          { id: null, option: 'Alpha' },
          { id: '1', option: 'Bravo' }
        ]
      }
    }
    const entry = makeSignedEntry(first)
    const reordered = {
      ...first,
      poll: {
        options: [
          { id: '1', option: 'Bravo' },
          { id: '', option: 'Charlie' },
          { id: null, option: 'Alpha' }
        ]
      }
    }

    expect(crosspostMatchesItem(entry.signedEvent, reordered)).toBe(true)
    const pollTag = entry.signedEvent.tags.find(t => t[0] === 'poll')
    expect(pollTag.slice(4)).toEqual(['Alpha', 'Bravo', 'Charlie'])
  })
})

describe('publishPreparedCrosspost', () => {
  it('saves noteId and succeeds when at least one relay accepts despite partial failures', async () => {
    publishEventToRelays.mockResolvedValue({
      successfulRelays: ['wss://nos.lol', 'wss://relay.primal.net'],
      failedRelays: [{ relay: 'wss://relay.damus.io', error: new Error('restricted') }]
    })
    const client = { mutate: jest.fn(async () => ({})) }
    const toaster = { success: jest.fn(), warning: jest.fn() }
    const ok = await publishPreparedCrosspost({
      client,
      toaster,
      entry: {
        itemId: '419056',
        userId: '7',
        signedEvent: { id: 'a'.repeat(64), kind: 1, pubkey: 'b'.repeat(64), tags: [] },
        relays: ['wss://relay.damus.io', 'wss://nos.lol', 'wss://relay.primal.net'],
        noteId: 'note1partial'
      }
    })

    expect(ok).toBe(true)
    expect(client.mutate).toHaveBeenCalledWith({
      mutation: UPDATE_NOTE_ID,
      variables: { id: '419056', noteId: 'note1partial' }
    })
    expect(toaster.success).toHaveBeenCalledWith('crossposted to nostr (2/3 relays)')
    expect(toaster.warning).not.toHaveBeenCalled()
  })

  it('does not save noteId when zero relays accept the event', async () => {
    publishEventToRelays.mockResolvedValue({
      successfulRelays: [],
      failedRelays: [{ relay: 'wss://relay.damus.io', error: new Error('timeout') }]
    })
    const client = { mutate: jest.fn(async () => ({})) }
    const toaster = { success: jest.fn(), warning: jest.fn() }
    const ok = await publishPreparedCrosspost({
      client,
      toaster,
      entry: {
        itemId: '419057',
        userId: '7',
        signedEvent: { id: 'c'.repeat(64), kind: 1, pubkey: 'b'.repeat(64), tags: [] },
        relays: ['wss://relay.damus.io'],
        noteId: 'note1none'
      }
    })

    expect(ok).toBe(false)
    expect(client.mutate).not.toHaveBeenCalled()
    expect(toaster.warning).toHaveBeenCalled()
  })

  it('drops and warns without publishing when the post was edited before confirmation', async () => {
    const storage = makeStorage()
    const entry = makeSignedEntry(BASE_ITEM)
    recordPendingCrosspost(storage, entry)
    const client = { mutate: jest.fn(), query: jest.fn() }
    const toaster = { success: jest.fn(), warning: jest.fn() }

    const ok = await publishPreparedCrosspost({
      client,
      toaster,
      entry,
      storage,
      currentItem: { ...BASE_ITEM, title: 'Edited title' }
    })

    expect(ok).toBe(false)
    expect(publishEventToRelays).not.toHaveBeenCalled()
    expect(client.mutate).not.toHaveBeenCalled()
    expect(getPendingCrosspost(storage, entry.itemId, entry.userId)).toBeNull()
    expect(toaster.warning).toHaveBeenCalledWith(
      expect.stringMatching(/edited before confirmation/i),
      { persistOnNavigate: true }
    )
  })

  it('marks published on UPDATE_NOTE_ID failure and retries only link save without rebroadcasting', async () => {
    const storage = makeStorage()
    const entry = makeSignedEntry(BASE_ITEM)
    recordPendingCrosspost(storage, entry)
    publishEventToRelays.mockResolvedValue({ successfulRelays: ['wss://nos.lol'], failedRelays: [] })
    const client = {
      mutate: jest.fn()
        .mockRejectedValueOnce(new Error('network blip'))
        .mockResolvedValueOnce({ data: { updateNoteId: { id: '42', noteId: entry.noteId } } }),
      query: jest.fn()
    }
    const toaster = { success: jest.fn(), warning: jest.fn() }

    const first = await publishPreparedCrosspost({ client, toaster, entry, storage, currentItem: BASE_ITEM })
    expect(first).toBe(false)
    expect(publishEventToRelays).toHaveBeenCalledTimes(1)
    const stored = getPendingCrosspost(storage, entry.itemId, entry.userId)
    expect(stored).toMatchObject({ published: true, linkAttempts: 1, noteId: entry.noteId })

    const second = await publishPreparedCrosspost({ client, toaster, entry: stored, storage, currentItem: BASE_ITEM })
    expect(second).toBe(true)
    expect(publishEventToRelays).toHaveBeenCalledTimes(1)
    expect(client.mutate).toHaveBeenNthCalledWith(2, {
      mutation: UPDATE_NOTE_ID,
      variables: { id: entry.itemId, noteId: entry.noteId }
    })
    expect(getPendingCrosspost(storage, entry.itemId, entry.userId)).toBeNull()
  })

  it('removes a published entry after reaching max link retry attempts', async () => {
    const storage = makeStorage()
    const entry = makeSignedEntry(BASE_ITEM, {
      published: true,
      linkAttempts: PENDING_NOSTR_LINK_MAX_ATTEMPTS - 1
    })
    recordPendingCrosspost(storage, entry)
    const client = { mutate: jest.fn().mockRejectedValue(new Error('still down')) }
    const toaster = { success: jest.fn(), warning: jest.fn() }

    const ok = await publishPreparedCrosspost({ client, toaster, entry, storage, currentItem: BASE_ITEM })
    expect(ok).toBe(false)
    expect(publishEventToRelays).not.toHaveBeenCalled()
    expect(getPendingCrosspost(storage, entry.itemId, entry.userId)).toBeNull()
    expect(toaster.warning).toHaveBeenCalledWith(expect.stringMatching(/could not link/i))
  })
})

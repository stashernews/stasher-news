/* eslint-env jest */
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools'
import {
  UPDATE_NOTE_ID,
  assertExpectedSignerPubkey,
  buildCrosspostEvent,
  crosspostMatchesItem,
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
})

describe('publishPreparedCrosspost', () => {
  beforeEach(() => {
    publishEventToRelays.mockReset()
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

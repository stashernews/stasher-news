/* eslint-env jest */
import {
  PENDING_NOSTR_CROSSPOST_MAX_AGE_MS,
  claimInFlightCrosspost,
  getPendingCrosspost,
  markPendingCrosspostPublished,
  readPendingCrossposts,
  recordPendingCrosspost,
  releaseInFlightCrosspost,
  removePendingCrosspost
} from '@/lib/pending-nostr-crosspost'

function makeStorage () {
  const map = new Map()
  return {
    getItem: k => map.get(k) ?? null,
    setItem: (k, v) => map.set(k, v),
    removeItem: k => map.delete(k)
  }
}

describe('pending-nostr-crosspost ledger', () => {
  it('stores, filters by userId, and removes entries', () => {
    const storage = makeStorage()
    recordPendingCrosspost(storage, {
      itemId: 10,
      userId: 7,
      signedEvent: { id: 'e1' },
      relays: ['wss://nos.lol'],
      noteId: 'note1a'
    }, { now: 1000 })
    recordPendingCrosspost(storage, {
      itemId: 11,
      userId: 8,
      signedEvent: { id: 'e2' },
      relays: ['wss://nos.lol'],
      noteId: 'note1b'
    }, { now: 1000 })

    expect(readPendingCrossposts(storage, 7, { now: 2000 }).map(e => e.itemId)).toEqual(['10'])
    expect(getPendingCrosspost(storage, 10, 7, { now: 2000 })?.noteId).toBe('note1a')
    expect(getPendingCrosspost(storage, 10, 8, { now: 2000 })).toBeNull()

    removePendingCrosspost(storage, 10)
    expect(readPendingCrossposts(storage, 7, { now: 2000 })).toEqual([])
    expect(readPendingCrossposts(storage, 8, { now: 2000 }).map(e => e.itemId)).toEqual(['11'])
  })

  it('evicts expired entries past max age', () => {
    const storage = makeStorage()
    recordPendingCrosspost(storage, {
      itemId: 20,
      userId: 7,
      signedEvent: { id: 'old' },
      relays: ['wss://nos.lol'],
      noteId: 'note1old'
    }, { now: 1000 })

    expect(readPendingCrossposts(storage, 7, { now: 1000 + PENDING_NOSTR_CROSSPOST_MAX_AGE_MS })).toEqual([])
  })

  it('deduplicates concurrent in-flight broadcasts by itemId', () => {
    expect(claimInFlightCrosspost(42)).toBe(true)
    expect(claimInFlightCrosspost('42')).toBe(false)
    releaseInFlightCrosspost(42)
    expect(claimInFlightCrosspost(42)).toBe(true)
    releaseInFlightCrosspost(42)
  })

  it('reports storage write failures from recordPendingCrosspost', () => {
    const throwingStorage = {
      getItem: () => null,
      setItem: () => { throw new Error('quota exceeded') },
      removeItem: () => {}
    }
    const ok = recordPendingCrosspost(throwingStorage, {
      itemId: 99,
      userId: 7,
      signedEvent: { id: 'e99' },
      relays: ['wss://nos.lol'],
      noteId: 'note1x'
    }, { now: 1000 })
    expect(ok).toBe(false)
  })

  it('marks an entry published and increments linkAttempts across retries', () => {
    const storage = makeStorage()
    const saved = recordPendingCrosspost(storage, {
      itemId: 55,
      userId: 7,
      signedEvent: { id: 'e55' },
      relays: ['wss://nos.lol'],
      noteId: null
    }, { now: 1000 })
    expect(saved).toBe(true)
    expect(getPendingCrosspost(storage, 55, 7, { now: 2000 })).toMatchObject({
      published: false,
      linkAttempts: 0
    })

    const first = markPendingCrosspostPublished(storage, 55, 'note1linked')
    expect(first).toMatchObject({ published: true, noteId: 'note1linked', linkAttempts: 1 })
    const second = markPendingCrosspostPublished(storage, 55, 'note1linked')
    expect(second).toMatchObject({ published: true, noteId: 'note1linked', linkAttempts: 2 })
    expect(markPendingCrosspostPublished(storage, 999, 'note1missing')).toBeNull()
  })
})

/* eslint-env jest */
import { nip19 } from 'nostr-tools'
import { publishEventToRelays } from '@/lib/nostrConnect'
import {
  itemToContent,
  buildCrosspostEvent,
  noteIdForEvent,
  publishPreparedCrosspost,
  UPDATE_NOTE_ID
} from '@/components/use-crossposter'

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
})

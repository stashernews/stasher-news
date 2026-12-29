/* eslint-env jest */
import { finalizeEvent, generateSecretKey, nip19 } from 'nostr-tools'
import nostrResolvers from '@/api/resolvers/nostr'
import itemResolvers from '@/api/resolvers/item'
import { consumeChallenge } from '@/api/resolvers/phrase'
import { fetchNostrProfileFromRelays, fetchSafeAvatarBuffer } from '@/lib/nostrServer'
import { putObject, deleteObjects } from '@/api/s3'

jest.mock('../../../components/editor', () => ({ __esModule: true, SNEditor: 'textarea' }))
jest.mock('../../../api/payIn', () => ({ __esModule: true, default: {} }))
jest.mock('../../../lib/lexical/server/html', () => ({ __esModule: true, lexicalHTMLGenerator: async () => '' }))

jest.mock('../../../api/resolvers/phrase', () => ({
  __esModule: true,
  consumeChallenge: jest.fn(async () => true)
}))

jest.mock('../../../lib/nostrServer', () => ({
  __esModule: true,
  fetchNostrProfileFromRelays: jest.fn(),
  fetchSafeAvatarBuffer: jest.fn(),
  fetchNostrNotesFromRelays: jest.fn(async () => []),
  fetchNostrNoteByReference: jest.fn(async () => null),
  sanitizeRelayUrls: jest.fn(arr => arr)
}))

jest.mock('../../../api/s3', () => ({
  __esModule: true,
  putObject: jest.fn(async () => {}),
  deleteObjects: jest.fn(async () => [])
}))

jest.mock('../../../lib/domains', () => ({
  __esModule: true,
  getDomainMapping: jest.fn(async () => null)
}))

jest.mock('../../../api/resolvers/item', () => {
  const actual = jest.requireActual('../../../api/resolvers/item')
  return {
    __esModule: true,
    ...actual,
    createItem: jest.fn(async () => ({})),
    updateItem: jest.fn(async () => ({}))
  }
})

const ORIGIN = 'https://stasher.news'
const CHALLENGE = 'b'.repeat(64)

function makeAuthEvent (sk = generateSecretKey()) {
  return JSON.stringify(finalizeEvent({
    kind: 27235,
    created_at: Math.floor(Date.now() / 1000),
    tags: [['challenge', CHALLENGE], ['u', ORIGIN], ['method', 'GET']],
    content: 'Stasher News Authentication'
  }, sk))
}

beforeEach(() => {
  jest.clearAllMocks()
  process.env.NOSTR_AUTH = '1'
  process.env.NEXT_PUBLIC_URL = ORIGIN
  consumeChallenge.mockResolvedValue(true)
})

afterAll(() => {
  delete process.env.NOSTR_AUTH
  delete process.env.NEXT_PUBLIC_URL
})

describe('Mutation.linkNostr', () => {
  it('links a valid nostr key for the authenticated user', async () => {
    const sk = generateSecretKey()
    const event = makeAuthEvent(sk)
    const pubkey = JSON.parse(event).pubkey
    const models = {
      user: { update: jest.fn(async ({ data }) => ({ id: 7, nostrAuthPubkey: data.nostrAuthPubkey })) },
      account: { findMany: jest.fn(async () => []) }
    }
    const res = await nostrResolvers.Mutation.linkNostr(null, { event }, { me: { id: 7 }, models, headers: {} })
    expect(res.nostr).toBe(true)
    expect(models.user.update).toHaveBeenCalledWith({
      where: { id: 7 },
      data: { nostrAuthPubkey: pubkey }
    })
  })

  it('rejects duplicate pubkeys with a clear error', async () => {
    const err = new Error('Unique constraint')
    err.code = 'P2002'
    const models = {
      user: { update: jest.fn(async () => { throw err }) }
    }
    await expect(
      nostrResolvers.Mutation.linkNostr(null, { event: makeAuthEvent() }, { me: { id: 7 }, models, headers: {} })
    ).rejects.toThrow(/already linked/)
  })

  it('blocks API-key sessions and disabled env', async () => {
    await expect(
      nostrResolvers.Mutation.linkNostr(null, { event: makeAuthEvent() }, { me: { id: 7, apiKey: true }, models: {}, headers: {} })
    ).rejects.toThrow(/API Key/)

    delete process.env.NOSTR_AUTH
    await expect(
      nostrResolvers.Mutation.linkNostr(null, { event: makeAuthEvent() }, { me: { id: 7 }, models: {}, headers: {} })
    ).rejects.toThrow(/not enabled/)
  })
})

describe('Mutation.importNostrProfile', () => {
  it('updates name, clears userLoader before bio write, claims NIP-05, and treats avatar failure as non-fatal', async () => {
    const pubkey = 'd'.repeat(64)
    const state = {
      id: 7,
      name: 'oldname',
      bioId: null,
      nostrAuthPubkey: pubkey,
      nostrPubkey: null,
      nostrRelays: []
    }
    const models = {
      user: {
        findUnique: jest.fn(async ({ where }) => (where?.name ? null : state)),
        update: jest.fn(async ({ data }) => Object.assign(state, data))
      },
      upload: {
        create: jest.fn(),
        delete: jest.fn()
      }
    }
    const userLoader = { clear: jest.fn() }
    fetchNostrProfileFromRelays.mockResolvedValue({ pictureUrl: 'https://cdn.example.com/a.png' })
    fetchSafeAvatarBuffer.mockRejectedValue(new Error('timeout'))

    const result = await nostrResolvers.Mutation.importNostrProfile(
      null,
      {
        input: {
          name: 'newname',
          importAvatar: true,
          bio: 'Hello Stasher',
          showProfileLink: true,
          claimNip05: true
        }
      },
      { me: { id: 7 }, models, userLoader }
    )

    expect(state.name).toBe('newname')
    expect(state.hideNostr).toBe(false)
    expect(state.nostrPubkey).toBe(pubkey)
    expect(userLoader.clear).toHaveBeenCalledWith(7)
    expect(result.nip05Claimed).toBe(true)
    expect(result.avatarImported).toBe(false)
    expect(result.bioImported).toBe(true)
    expect(result.warnings).toHaveLength(1)
    expect(putObject).not.toHaveBeenCalled()
    expect(deleteObjects).not.toHaveBeenCalled()
  })
})

describe('Query.myNostrProfile per-user rate limit isolation', () => {
  it('isolates rate limit buckets per user id', async () => {
    fetchNostrProfileFromRelays.mockResolvedValue({
      pubkey: 'e'.repeat(64),
      name: 'alice',
      displayName: null,
      suggestedName: 'alice',
      about: null,
      pictureUrl: null,
      nip05: null,
      relays: []
    })
    const makeModels = (id) => ({
      user: {
        findUnique: jest.fn(async ({ where }) => where?.name
          ? null
          : { id, name: `u${id}`, bioId: null, nostrAuthPubkey: 'e'.repeat(64), nostrPubkey: null, nostrRelays: [] })
      }
    })

    for (let i = 0; i < 15; i++) {
      await nostrResolvers.Query.myNostrProfile(null, {}, { me: { id: 9001 }, models: makeModels(9001) })
    }
    await expect(
      nostrResolvers.Query.myNostrProfile(null, {}, { me: { id: 9001 }, models: makeModels(9001) })
    ).rejects.toThrow(/slow down/)

    await expect(
      nostrResolvers.Query.myNostrProfile(null, {}, { me: { id: 9002 }, models: makeModels(9002) })
    ).resolves.toMatchObject({ pubkey: 'e'.repeat(64) })
  })
})

describe('Mutation.updateNoteId', () => {
  const validNoteId = nip19.noteEncode('c'.repeat(64))

  it('requires authentication and valid note ids', async () => {
    await expect(
      itemResolvers.Mutation.updateNoteId(null, { id: 1, noteId: validNoteId }, { me: null, models: {} })
    ).rejects.toThrow()

    await expect(
      itemResolvers.Mutation.updateNoteId(null, { id: 1, noteId: 'bad-id' }, { me: { id: 7 }, models: {} })
    ).rejects.toThrow(/invalid nostr note id/)

    await expect(
      itemResolvers.Mutation.updateNoteId(null, { id: 'not-a-number', noteId: validNoteId }, { me: { id: 7 }, models: {} })
    ).rejects.toThrow(/invalid id/)
  })

  it('maps duplicate noteId conflicts to a user-facing error', async () => {
    const err = new Error('Unique constraint')
    err.code = 'P2002'
    const models = {
      item: {
        findUnique: jest.fn(async () => ({ id: 1, userId: 7, parentId: null, bio: false, deletedAt: null, subNames: ['monero'] })),
        update: jest.fn(async () => { throw err })
      }
    }
    await expect(
      itemResolvers.Mutation.updateNoteId(null, { id: 1, noteId: validNoteId }, { me: { id: 7 }, models })
    ).rejects.toThrow(/already linked/)
  })
})

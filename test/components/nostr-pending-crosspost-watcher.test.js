/* eslint-env jest */
import { createRoot } from 'react-dom/client'
import { act } from 'react'
import { parseHTML } from 'linkedom'
import NostrPendingCrosspostWatcher from '@/components/nostr-pending-crosspost-watcher'
import {
  PENDING_NOSTR_CROSSPOST_KEY,
  recordPendingCrosspost
} from '@/lib/pending-nostr-crosspost'
import { publishPreparedCrosspost } from '@/components/use-crossposter'

jest.mock(`${process.cwd()}/components/me`, () => ({ useMe: () => ({ me: mockMe }) }))
jest.mock(`${process.cwd()}/components/site-settings`, () => ({ useSiteSettings: () => mockSiteSettings }))
jest.mock(`${process.cwd()}/components/toast`, () => ({ useToast: () => mockToaster }))
jest.mock('@apollo/client/react', () => ({ useApolloClient: () => mockClient }))
jest.mock(`${process.cwd()}/components/use-crossposter`, () => ({
  __esModule: true,
  publishPreparedCrosspost: jest.fn()
}))

let mockMe
let mockSiteSettings
let mockToaster
let mockClient
let win
let storageMap
let mockStorage
let container
let root

function makeItem (id, feeStatus = 'FEE_PAID') {
  return {
    id: String(id),
    feeStatus,
    deletedAt: null,
    noteId: null,
    title: `Post ${id}`,
    text: 'body',
    url: null,
    subNames: ['monero'],
    bountyPiconeros: null,
    pollCost: null,
    pollExpiresAt: null,
    poll: null,
    moneroWall: null
  }
}

function makeEntry (itemId, userId) {
  return {
    itemId: String(itemId),
    userId: String(userId),
    signedEvent: { id: 'a'.repeat(64) },
    relays: ['wss://nos.lol'],
    noteId: `note1${itemId}`
  }
}

beforeAll(() => {
  const parsed = parseHTML('<!doctype html><html><body></body></html>')
  win = parsed.window
  global.window = win
  global.document = parsed.document
  global.navigator = win.navigator
  global.HTMLElement = win.HTMLElement
  global.Node = win.Node
  global.IS_REACT_ACT_ENVIRONMENT = true
  container = parsed.document.createElement('div')
  parsed.document.body.appendChild(container)
  root = createRoot(container)
})

afterAll(() => {
  delete global.window
  delete global.document
  delete global.navigator
  delete global.HTMLElement
  delete global.Node
  delete global.IS_REACT_ACT_ENVIRONMENT
})

beforeEach(() => {
  jest.useFakeTimers()
  storageMap = new Map()
  mockStorage = {
    getItem: k => storageMap.get(k) ?? null,
    setItem: (k, v) => storageMap.set(k, v),
    removeItem: k => storageMap.delete(k)
  }
  Object.defineProperty(win, 'localStorage', {
    configurable: true,
    get: () => mockStorage
  })
  mockMe = { id: 7 }
  mockSiteSettings = { nostrEnabled: true }
  mockToaster = { success: jest.fn(), warning: jest.fn(), danger: jest.fn() }
  mockClient = { query: jest.fn() }
  publishPreparedCrosspost.mockReset()
  publishPreparedCrosspost.mockResolvedValue(true)
})

afterEach(async () => {
  await act(async () => { root.render(null) })
  jest.useRealTimers()
  jest.clearAllMocks()
})

describe('NostrPendingCrosspostWatcher', () => {
  it('drops stale in-flight sweep on account switch and runs deferred sweep for the new account', async () => {
    let resolveUser7Query
    mockClient.query.mockImplementation(({ variables }) => {
      if (variables.id === '101') {
        return new Promise(resolve => { resolveUser7Query = resolve })
      }
      return Promise.resolve({ data: { item: makeItem(variables.id, 'FEE_PAID') } })
    })

    recordPendingCrosspost(mockStorage, makeEntry(101, 7))
    recordPendingCrosspost(mockStorage, makeEntry(202, 8))

    await act(async () => { root.render(<NostrPendingCrosspostWatcher />) })
    expect(mockClient.query).toHaveBeenCalledTimes(1)
    expect(mockClient.query).toHaveBeenCalledWith(expect.objectContaining({ variables: { id: '101' } }))

    mockMe = { id: 8 }
    await act(async () => { root.render(<NostrPendingCrosspostWatcher />) })

    expect(publishPreparedCrosspost).not.toHaveBeenCalled()

    await act(async () => {
      resolveUser7Query({ data: { item: makeItem(101, 'FEE_PAID') } })
      await Promise.resolve()
    })

    expect(publishPreparedCrosspost).not.toHaveBeenCalled()

    await act(async () => {
      await jest.advanceTimersByTimeAsync(0)
    })

    expect(mockClient.query).toHaveBeenCalledWith(expect.objectContaining({ variables: { id: '202' } }))
    expect(publishPreparedCrosspost).toHaveBeenCalledTimes(1)
    expect(publishPreparedCrosspost).toHaveBeenCalledWith(
      expect.objectContaining({
        storage: mockStorage,
        entry: expect.objectContaining({ itemId: '202', userId: '8' })
      })
    )
  })

  it('cancels stale in-flight sweep on logout without scheduling further polling', async () => {
    let resolveQuery
    mockClient.query.mockImplementation(() => new Promise(resolve => { resolveQuery = resolve }))
    recordPendingCrosspost(mockStorage, makeEntry(303, 7))

    await act(async () => { root.render(<NostrPendingCrosspostWatcher />) })
    expect(mockClient.query).toHaveBeenCalledTimes(1)

    mockMe = null
    await act(async () => { root.render(<NostrPendingCrosspostWatcher />) })

    await act(async () => {
      resolveQuery({ data: { item: makeItem(303, 'PENDING_FEE') } })
      await Promise.resolve()
      await jest.advanceTimersByTimeAsync(60_000)
    })

    expect(publishPreparedCrosspost).not.toHaveBeenCalled()
    expect(mockClient.query).toHaveBeenCalledTimes(1)
  })

  it('ignores unrelated storage events and sweeps on PENDING_NOSTR_CROSSPOST_KEY', async () => {
    mockClient.query.mockResolvedValue({ data: { item: makeItem(404, 'FEE_PAID') } })

    await act(async () => { root.render(<NostrPendingCrosspostWatcher />) })
    expect(mockClient.query).not.toHaveBeenCalled()

    // Seed directly to simulate a write from another tab without firing the same-tab event.
    mockStorage.setItem(PENDING_NOSTR_CROSSPOST_KEY, JSON.stringify([
      { ...makeEntry(404, 7), at: Date.now() }
    ]))

    await act(async () => {
      const unrelated = new win.Event('storage')
      Object.defineProperty(unrelated, 'key', { value: 'other-key' })
      Object.defineProperty(unrelated, 'storageArea', { value: mockStorage })
      win.dispatchEvent(unrelated)
      await Promise.resolve()
    })
    expect(mockClient.query).not.toHaveBeenCalled()

    await act(async () => {
      const matching = new win.Event('storage')
      Object.defineProperty(matching, 'key', { value: PENDING_NOSTR_CROSSPOST_KEY })
      Object.defineProperty(matching, 'storageArea', { value: mockStorage })
      win.dispatchEvent(matching)
      await Promise.resolve()
    })
    expect(mockClient.query).toHaveBeenCalledWith(expect.objectContaining({ variables: { id: '404' } }))
    expect(publishPreparedCrosspost).toHaveBeenCalledTimes(1)
  })

  it('no-ops safely when window.localStorage throws', async () => {
    Object.defineProperty(win, 'localStorage', {
      configurable: true,
      get: () => { throw new Error('SecurityError') }
    })

    await act(async () => {
      root.render(<NostrPendingCrosspostWatcher />)
      const matching = new win.Event('storage')
      Object.defineProperty(matching, 'key', { value: PENDING_NOSTR_CROSSPOST_KEY })
      win.dispatchEvent(matching)
      await Promise.resolve()
    })

    expect(mockClient.query).not.toHaveBeenCalled()
    expect(publishPreparedCrosspost).not.toHaveBeenCalled()
  })
})

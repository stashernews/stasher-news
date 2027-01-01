/* eslint-env jest */
// Hook harness on the repo's react-dom/client + linkedom setup (no
// testing-library). useItemSubmit is the shared submit path for posts, comments
// and their edits; the test drives its returned callback and asserts which fee
// modal the submit surfaces, because the two flows settle on different signals:
//   - a create (or a PENDING_FEE item) is gated by Item.feeStatus, which flips
//     to FEE_PAID when the posting fee is observed → PostingFeeModal
//   - an EDIT's upload fee has no record state that flips (Item.feeStatus still
//     reads FEE_PAID from the creation fee), so it must track the fee PayIn
//     directly → UploadFeeModal (polls PayIn.feeCovered)
import { createRoot } from 'react-dom/client'
import { act } from 'react'
import { parseHTML } from 'linkedom'
import useItemSubmit from '@/components/use-item-submit'
import PostingFeeModal from '@/components/posting-fee-modal'
import UploadFeeModal from '@/components/upload-fee-modal'
import { UPDATE_COMMENT } from '@/fragments/payIn'
import { getPendingCrosspost, removePendingCrosspost } from '@/lib/pending-nostr-crosspost'

jest.mock('next/router', () => ({ useRouter: () => ({ push: mockRouterPush }) }))
jest.mock(`${process.cwd()}/components/me`, () => ({ useMe: () => ({ me: mockMe }) }))
jest.mock(`${process.cwd()}/components/site-settings`, () => ({ useSiteSettings: () => mockSiteSettings }))
jest.mock(`${process.cwd()}/components/modal`, () => ({ useShowModal: () => mockShowModal }))
jest.mock(`${process.cwd()}/components/toast`, () => ({ useToast: () => mockToaster }))
jest.mock(`${process.cwd()}/components/territory-branding`, () => ({
  __esModule: true,
  useBranding: () => null
}))
jest.mock(`${process.cwd()}/components/use-crossposter`, () => ({
  __esModule: true,
  UPDATE_NOTE_ID: 'UPDATE_NOTE_ID',
  hasImmediateCrosspostSigner: (...args) => mockHasImmediateSigner(...args),
  default: () => mockCrossposter
}))
jest.mock(`${process.cwd()}/components/payIn/hooks/use-pay-in-mutation`, () => ({
  __esModule: true,
  default: () => [mockMutate]
}))
// PostingFeeModal/UploadFeeModal import useQuery at module scope; loading the
// real apollo client in this sandbox is unnecessary for a selection test
jest.mock('@apollo/client/react', () => ({
  useQuery: () => ({ data: null }),
  useApolloClient: () => ({ mutate: mockClientMutate })
}))
// components/form imports { SNEditor } from './editor', whose transitive
// lexical deps are ESM-only and unloadable under jest's VM (territory-form-
// premiums stub trick)
jest.mock(`${process.cwd()}/components/editor`, () => ({
  SNEditor: () => null
}))

// Valid base58 (charset [1-9A-HJ-NP-Za-km-z], 95 chars) so moneroUriAddress()
// accepts it. Leading '5' mimics a stagenet primary address; content is filler.
const URI_FULL = 'monero:5' + 'F'.repeat(94) + '?tx_amount=0.001'

let mockRouterPush
let mockMe
let mockSiteSettings
let mockShowModal
let mockToaster
let mockCrossposter
let mockHasImmediateSigner
let mockClientMutate
let mockMutate
let submitRef

let container
let root

beforeAll(() => {
  const parsed = parseHTML('<!doctype html><html><body></body></html>')
  global.window = parsed.window
  const storageMap = new Map()
  global.window.localStorage = {
    getItem: k => storageMap.get(k) ?? null,
    setItem: (k, v) => storageMap.set(k, v),
    removeItem: k => storageMap.delete(k)
  }
  global.document = parsed.document
  global.navigator = parsed.window.navigator
  global.HTMLElement = parsed.window.HTMLElement
  global.Node = parsed.window.Node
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
  mockRouterPush = jest.fn()
  mockMe = { id: 7, privates: {} }
  mockSiteSettings = { nostrEnabled: true }
  mockShowModal = jest.fn()
  mockToaster = { success: jest.fn(), warning: jest.fn(), danger: jest.fn() }
  mockCrossposter = jest.fn()
  mockHasImmediateSigner = jest.fn(() => false)
  mockClientMutate = jest.fn(async () => ({}))
  mockMutate = jest.fn()
})

afterEach(async () => {
  await act(async () => { root.render(null) })
  submitRef = undefined
  removePendingCrosspost(global.window.localStorage, 99)
  jest.clearAllMocks()
})

// the PayIn payload the mutation root field resolves to (PAY_IN_FIELDS subset)
function payInResponse (id) {
  return {
    id,
    payInState: 'PAID',
    moneroUri: URI_FULL,
    payerPrivates: { result: { __typename: 'Item', id: 99 } }
  }
}

function Harness ({ item, navigateOnSubmit }) {
  submitRef = useItemSubmit(UPDATE_COMMENT, { item, navigateOnSubmit })
  return null
}

async function submit ({ item, navigateOnSubmit, values = { text: 'edited with a big video' } }) {
  await act(async () => {
    root.render(<Harness item={item} navigateOnSubmit={navigateOnSubmit} />)
  })
  await act(async () => {
    await submitRef(values, { resetForm: jest.fn() })
  })
}

function openedModal () {
  expect(mockShowModal).toHaveBeenCalledTimes(1)
  return mockShowModal.mock.calls[0][0](jest.fn())
}

describe('useItemSubmit fee modal selection', () => {
  test('an edit with an upload fee opens the coverage-tracked upload fee modal', async () => {
    mockMutate.mockResolvedValue({ data: { upsertComment: payInResponse(17650) } })
    await submit({ item: { id: 99, text: 'old text' } })

    const element = openedModal()
    expect(element.type).toBe(UploadFeeModal)
    expect(element.props.payInId).toBe(17650)
    expect(element.props.moneroUri).toBe(URI_FULL)
    expect(element.props.itemId).toBe(99)
  })

  test('an in-place edit with an upload fee opens the modal without an itemId to navigate to', async () => {
    mockMutate.mockResolvedValue({ data: { upsertComment: payInResponse(17653) } })
    await submit({ item: { id: 99, text: 'old text' }, navigateOnSubmit: false })

    const element = openedModal()
    expect(element.type).toBe(UploadFeeModal)
    expect(element.props.itemId).toBeUndefined()
    expect(element.props.payInId).toBe(17653)
    expect(element.props.moneroUri).toBe(URI_FULL)
  })

  test('a create with a posting fee keeps the feeStatus-gated posting fee modal', async () => {
    mockMutate.mockResolvedValue({ data: { upsertComment: payInResponse(17651) } })
    await submit({ item: undefined })

    const element = openedModal()
    expect(element.type).toBe(PostingFeeModal)
    expect(element.props.itemId).toBe(99)
  })

  test('a new post with a posting fee moves to its page under the modal; an untitled create stays put', async () => {
    mockMutate.mockResolvedValue({ data: { upsertComment: payInResponse(17654) } })
    // feed-redirecting forms (default) and in-place ones (bounty create) alike
    for (const navigateOnSubmit of [undefined, false]) {
      mockShowModal.mockClear()
      mockRouterPush.mockClear()
      await submit({ item: undefined, navigateOnSubmit, values: { title: 'a post', text: 'body' } })
      expect(openedModal().type).toBe(PostingFeeModal)
      expect(mockRouterPush).toHaveBeenCalledWith('/items/99')
    }

    mockShowModal.mockClear()
    mockRouterPush.mockClear()
    await submit({ item: undefined, navigateOnSubmit: false, values: { text: 'a reply' } })
    expect(openedModal().type).toBe(PostingFeeModal)
    expect(mockRouterPush).not.toHaveBeenCalled()
  })

  test('a logged-out create with a posting fee stays put', async () => {
    mockMe = null
    mockMutate.mockResolvedValue({ data: { upsertComment: payInResponse(17655) } })
    await submit({ item: undefined, values: { title: 'a post', text: 'body' } })

    expect(openedModal().type).toBe(PostingFeeModal)
    // logged-out authors can't read their own pending item, so they never navigate to it
    expect(mockRouterPush).not.toHaveBeenCalled()
  })

  test('a submit with no fee navigates and opens no modal', async () => {
    mockMutate.mockResolvedValue({
      data: { upsertComment: { id: 17652, payerPrivates: { result: { __typename: 'Item', id: 99 } } } }
    })
    await submit({ item: { id: 99, text: 'old text' } })

    expect(mockShowModal).not.toHaveBeenCalled()
    expect(mockRouterPush).toHaveBeenCalledWith('/items/99')
  })

  test('importedNoteId links the note via updateNoteId and skips outbound crossposting', async () => {
    mockMutate.mockResolvedValue({
      data: { upsertDiscussion: { id: 17660, payerPrivates: { result: { __typename: 'Item', id: 101 } } } }
    })
    await submit({
      item: undefined,
      values: { title: 'imported post', text: 'body', crosspost: true, importedNoteId: 'note1abc' }
    })

    expect(mockClientMutate).toHaveBeenCalledWith({
      mutation: 'UPDATE_NOTE_ID',
      variables: { id: 101, noteId: 'note1abc' }
    })
    expect(mockCrossposter).not.toHaveBeenCalled()
    // importedNoteId must not leak into upsert mutation variables
    expect(mockMutate.mock.calls[0][0].variables).not.toHaveProperty('importedNoteId')
  })

  test('crosspost on a fee-gated create waits until PostingFeeModal onPaid fires', async () => {
    mockMutate.mockResolvedValue({ data: { upsertDiscussion: payInResponse(17661) } })
    await submit({
      item: undefined,
      values: { title: 'fee-gated post', text: 'body', crosspost: true }
    })

    expect(mockCrossposter).not.toHaveBeenCalled()
    const element = openedModal()
    expect(element.type).toBe(PostingFeeModal)
    await element.props.onPaid()
    expect(mockCrossposter).toHaveBeenCalledWith(99)
  })

  test('crosspost on a fee-gated create opens modal first, prepares via controller, queues in localStorage, and publishes onPaid with verifyContent', async () => {
    const prepared = {
      itemId: '99',
      userId: '7',
      signedEvent: { id: 'a'.repeat(64) },
      relays: ['wss://nos.lol'],
      noteId: 'note1queued'
    }
    mockCrossposter.prepare = jest.fn(async () => prepared)
    mockCrossposter.publishPrepared = jest.fn(async () => true)
    mockMutate.mockResolvedValue({ data: { upsertDiscussion: payInResponse(17664) } })
    await submit({
      item: undefined,
      values: { title: 'fee-gated post', text: 'body', crosspost: true }
    })

    expect(mockCrossposter.prepare).not.toHaveBeenCalled()
    const element = openedModal()
    expect(element.type).toBe(PostingFeeModal)
    expect(element.props.crosspostController).toBeDefined()

    await act(async () => {
      await element.props.crosspostController.prepare()
    })
    expect(mockCrossposter.prepare).toHaveBeenCalledWith(99)
    expect(getPendingCrosspost(global.window.localStorage, 99, 7)).toMatchObject(prepared)
    expect(element.props.crosspostController.status).toBe('queued')

    await element.props.onPaid()
    expect(mockCrossposter.publishPrepared).toHaveBeenCalledWith(
      expect.objectContaining(prepared),
      { verifyContent: true }
    )
    expect(mockCrossposter).not.toHaveBeenCalled()
  })

  test('onPaid awaits an in-flight crosspostController.prepare() instead of double-signing', async () => {
    const prepared = {
      itemId: '99',
      userId: '7',
      signedEvent: { id: 'b'.repeat(64) },
      relays: ['wss://nos.lol'],
      noteId: 'note1inflight'
    }
    let resolvePrepare
    mockCrossposter.prepare = jest.fn(() => new Promise(resolve => { resolvePrepare = resolve }))
    mockCrossposter.publishPrepared = jest.fn(async () => true)
    mockMutate.mockResolvedValue({ data: { upsertDiscussion: payInResponse(17665) } })
    await submit({
      item: undefined,
      values: { title: 'fee-gated post', text: 'body', crosspost: true }
    })

    const element = openedModal()
    const preparePromise = element.props.crosspostController.prepare()
    const paidPromise = element.props.onPaid()

    expect(mockCrossposter).not.toHaveBeenCalled()
    expect(mockCrossposter.publishPrepared).not.toHaveBeenCalled()

    resolvePrepare(prepared)
    await preparePromise
    await paidPromise

    expect(mockCrossposter).not.toHaveBeenCalled()
    expect(mockCrossposter.publishPrepared).toHaveBeenCalledWith(
      expect.objectContaining(prepared),
      { verifyContent: true }
    )
  })

  test('crosspost does not run when nostrEnabled is false in site settings', async () => {
    mockSiteSettings = { nostrEnabled: false }
    mockMutate.mockResolvedValue({
      data: { upsertDiscussion: { id: 17663, payerPrivates: { result: { __typename: 'Item', id: 103 } } } }
    })
    await submit({
      item: undefined,
      values: { title: 'regular post', text: 'body', crosspost: true }
    })

    expect(mockCrossposter).not.toHaveBeenCalled()
  })

  test('crosspost on a bounty create does not run before funding', async () => {
    mockMutate.mockResolvedValue({
      data: { upsertBounty: { id: 17662, payerPrivates: { result: { __typename: 'Item', id: 102 } } } }
    })
    await submit({
      item: undefined,
      values: { title: 'new bounty', text: 'details', crosspost: true, bountyPiconeros: 50_000_000_000 }
    })

    expect(mockCrossposter).not.toHaveBeenCalled()
  })
})

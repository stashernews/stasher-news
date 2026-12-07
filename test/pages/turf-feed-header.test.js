/* eslint-env jest */
// Page wiring for the turf header on the New and Top feeds (Lit already has
// it). Renders the page components on the repo's react-dom/client + linkedom
// harness (no @testing-library in this repo — see
// test/components/monero-payment-view.test.js). Every child of the page is
// stubbed with a text marker, so the assertions are about wiring: which turf
// record the header gets, where it sits, and that it is absent on the
// site-wide feeds.
import { createRoot } from 'react-dom/client'
import { act } from 'react'
import { parseHTML } from 'linkedom'
import { SUB_FULL } from '@/fragments/subs'
import { AMA_TURF } from '@/lib/constants'
import NewFeed from '@/pages/~/new/[type]'
import TopFeed from '@/pages/~/top/[type]/[when]'

let mockQuery = {}
jest.mock('next/router', () => ({ useRouter: () => ({ query: mockQuery }) }))

const mockUseQuery = jest.fn()
jest.mock('@apollo/client/react', () => ({ useQuery: (...args) => mockUseQuery(...args) }))
// getServerSideProps is built at module load and pulls in the whole API layer
jest.mock('../../api/ssrApollo', () => ({ getGetServerSideProps: () => async () => ({ props: {} }) }))
jest.mock('../../components/layout', () => ({
  __esModule: true,
  default: ({ sub, children }) => <div>[layout sub={String(sub)}]{children}</div>
}))
jest.mock('../../components/items', () => ({ __esModule: true, default: () => <div>[items]</div> }))
// the header under test is a marker carrying the record it was given
jest.mock('../../components/territory-header', () => ({
  __esModule: true,
  default: ({ sub }) => <div>[territory-header {sub.name} {sub.status}]</div>
}))
jest.mock('../../components/new-header', () => ({ __esModule: true, default: () => <div>[new-header]</div> }))
jest.mock('../../components/top-header', () => ({ __esModule: true, default: () => <div>[top-header]</div> }))
jest.mock('../../components/ama', () => ({ AmaEvents: () => <div>[ama-events]</div> }))
jest.mock('../../components/me', () => ({ useMe: () => ({ me: null }) }))

const SSR_SUB = { name: 'bitcoin', status: 'ACTIVE' }
const LIVE_SUB = { name: 'bitcoin', status: 'GRACE' }

let container
let root

beforeAll(() => {
  const parsed = parseHTML('<!doctype html><html><body></body></html>')
  global.window = parsed.window
  global.document = parsed.document
  global.navigator = parsed.window.navigator
  global.HTMLElement = parsed.window.HTMLElement
  global.Node = parsed.window.Node
  global.IS_REACT_ACT_ENVIRONMENT = true
  container = parsed.document.createElement('div')
  parsed.document.body.appendChild(container)
  // root created once and reused — re-creating it per render logs redundant
  // createRoot() warnings, which the review gate treats as test-output noise.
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

afterEach(async () => {
  // render(null) unmounts the tree and empties the container; clearing
  // innerHTML first would orphan React's tracked nodes.
  await act(async () => { root.render(null) })
  jest.clearAllMocks()
  mockQuery = {}
})

// clientData is what the page's Sub query returns; omit it for "not returned yet"
async function render (page, { ssrData, clientData } = {}) {
  mockUseQuery.mockReturnValue({ data: clientData })
  await act(async () => { root.render(page) })
  return container.textContent
}

describe('New feed of a turf', () => {
  beforeEach(() => { mockQuery = { sub: 'bitcoin', type: 'posts' } })

  test('renders the territory header first, with the turf record', async () => {
    const text = await render(<NewFeed ssrData={{ sub: SSR_SUB }} />, { clientData: { sub: SSR_SUB } })
    expect(text).toBe('[layout sub=bitcoin][territory-header bitcoin ACTIVE][new-header][items]')
  })

  test('reads the header from the server data until the client query has returned', async () => {
    const text = await render(<NewFeed ssrData={{ sub: SSR_SUB }} />)
    expect(text).toBe('[layout sub=bitcoin][territory-header bitcoin ACTIVE][new-header][items]')
  })

  test('the client record wins once loaded, so cache updates reach the header', async () => {
    const text = await render(<NewFeed ssrData={{ sub: SSR_SUB }} />, { clientData: { sub: LIVE_SUB } })
    expect(text).toContain('[territory-header bitcoin GRACE]')
  })
})

describe('site-wide New feed', () => {
  beforeEach(() => { mockQuery = { type: 'posts' } })

  test('renders no territory header', async () => {
    const text = await render(<NewFeed ssrData={{ sub: null }} />, { clientData: { sub: null } })
    expect(text).toBe('[layout sub=undefined][new-header][items]')
  })
})

describe('Top feed of a turf', () => {
  beforeEach(() => { mockQuery = { sub: 'bitcoin', type: 'posts', when: 'day' } })

  test('renders the territory header first, with the turf record', async () => {
    const text = await render(<TopFeed ssrData={{ sub: SSR_SUB }} />, { clientData: { sub: SSR_SUB } })
    expect(text).toBe('[layout sub=bitcoin][territory-header bitcoin ACTIVE][top-header][items]')
  })

  test('subscribes to the turf record with the page variables', async () => {
    await render(<TopFeed ssrData={{ sub: SSR_SUB }} />, { clientData: { sub: SSR_SUB } })
    expect(mockUseQuery).toHaveBeenCalledTimes(1)
    expect(mockUseQuery).toHaveBeenCalledWith(SUB_FULL, { variables: expect.objectContaining({ sub: 'bitcoin', sort: 'top' }) })
  })

  test('reads the header from the server data until the client query has returned', async () => {
    const text = await render(<TopFeed ssrData={{ sub: SSR_SUB }} />)
    expect(text).toBe('[layout sub=bitcoin][territory-header bitcoin ACTIVE][top-header][items]')
  })

  test('the client record wins once loaded, so cache updates reach the header', async () => {
    const text = await render(<TopFeed ssrData={{ sub: SSR_SUB }} />, { clientData: { sub: LIVE_SUB } })
    expect(text).toContain('[territory-header bitcoin GRACE]')
  })

  test('still lists AMA events on the AMA turf', async () => {
    mockQuery = { sub: AMA_TURF, type: 'posts', when: 'day' }
    const ama = { name: AMA_TURF, status: 'ACTIVE' }
    const text = await render(<TopFeed ssrData={{ sub: ama }} />, { clientData: { sub: ama } })
    expect(text).toBe(`[layout sub=${AMA_TURF}][territory-header ${AMA_TURF} ACTIVE][top-header][ama-events][items]`)
  })

  test('without server data it renders the list, then shows the header once the client record arrives', async () => {
    expect(await render(<TopFeed ssrData={null} />)).toBe('[layout sub=bitcoin][top-header][items]')
    expect(await render(<TopFeed ssrData={null} />, { clientData: { sub: SSR_SUB } })).toBe('[layout sub=bitcoin][territory-header bitcoin ACTIVE][top-header][items]')
  })
})

describe('site-wide Top feed', () => {
  beforeEach(() => { mockQuery = { type: 'posts', when: 'day' } })

  test('renders no territory header', async () => {
    const text = await render(<TopFeed ssrData={{ sub: null }} />, { clientData: { sub: null } })
    expect(text).toBe('[layout sub=undefined][top-header][items]')
  })
})

/* eslint-env jest */
import { StrictMode, act } from 'react'
import { createRoot } from 'react-dom/client'
import { parseHTML } from 'linkedom'
import NostrSignerModal from '@/components/nostr-signer-modal'
import { createNostrConnectSession } from '@/lib/nostrConnect'

jest.mock('qrcode.react', () => ({ QRCodeSVG: () => null }))
jest.mock(`${process.cwd()}/components/form`, () => ({
  Form: ({ children }) => <form>{children}</form>,
  Input: () => null,
  SubmitButton: ({ children }) => <button type='submit'>{children}</button>
}))
jest.mock(`${process.cwd()}/components/accordian-item`, () => ({
  __esModule: true,
  default: () => null
}))
jest.mock(`${process.cwd()}/components/copy-chip`, () => ({
  __esModule: true,
  default: () => null
}))
jest.mock(`${process.cwd()}/svgs/clipboard-line.svg`, () => ({
  __esModule: true,
  default: props => <svg {...props} />
}))
jest.mock(`${process.cwd()}/svgs/moon-fill.svg`, () => ({
  __esModule: true,
  default: props => <svg {...props} />
}))
jest.mock(`${process.cwd()}/lib/nostrConnect`, () => ({
  __esModule: true,
  createNostrConnectSession: jest.fn(),
  connectBunker: jest.fn()
}))

let win
let container
let root

beforeAll(() => {
  const parsed = parseHTML('<!doctype html><html><body></body></html>')
  win = parsed.window
  Object.defineProperty(win, 'location', {
    configurable: true,
    value: { origin: 'https://stasher.news' }
  })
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

afterEach(async () => {
  await act(async () => { root.render(null) })
  jest.clearAllMocks()
})

describe('NostrSignerModal', () => {
  it('completes QR connection under React StrictMode without prematurely closing the client', async () => {
    const resolvers = []
    createNostrConnectSession.mockImplementation(() => ({
      uri: 'nostrconnect://test',
      waitForConnect: () => new Promise(resolve => { resolvers.push(resolve) }),
      close: jest.fn()
    }))

    const onConnected = jest.fn()
    const onClose = jest.fn()
    await act(async () => {
      root.render(
        <StrictMode>
          <NostrSignerModal onConnected={onConnected} onClose={onClose} />
        </StrictMode>
      )
    })

    const client = { close: jest.fn() }
    const activeResolve = resolvers[resolvers.length - 1]
    await act(async () => {
      activeResolve(client)
      await Promise.resolve()
    })

    expect(client.close).not.toHaveBeenCalled()
    expect(onConnected).toHaveBeenCalledWith(client)
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('closes a late-resolving client without invoking callbacks after unmount', async () => {
    let resolveConnect
    createNostrConnectSession.mockImplementation(() => ({
      uri: 'nostrconnect://test',
      waitForConnect: () => new Promise(resolve => { resolveConnect = resolve }),
      close: jest.fn()
    }))

    const onConnected = jest.fn()
    const onClose = jest.fn()
    await act(async () => {
      root.render(<NostrSignerModal onConnected={onConnected} onClose={onClose} />)
    })

    await act(async () => { root.render(null) })

    const client = { close: jest.fn() }
    await act(async () => {
      resolveConnect(client)
      await Promise.resolve()
    })

    expect(client.close).toHaveBeenCalledTimes(1)
    expect(onConnected).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
  })
})

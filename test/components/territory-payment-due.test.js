/* eslint-env jest */
import { createRoot } from 'react-dom/client'
import { act } from 'react'
import { parseHTML } from 'linkedom'
import TerritoryPaymentDue from '@/components/territory-payment-due'

const mockShowModal = jest.fn()
const mockPaySub = jest.fn()

jest.mock('../../components/me', () => ({
  __esModule: true,
  useMe: () => ({
    me: {
      id: 42,
      privates: {
        territoryMonthlyPiconeros: '20000000000',
        territoryYearlyPiconeros: '200000000000',
        territoryOncePiconeros: '1000000000000'
      }
    }
  })
}))
jest.mock('../../components/modal', () => ({
  __esModule: true,
  useShowModal: () => mockShowModal
}))
jest.mock('@apollo/client/react', () => ({
  __esModule: true,
  useApolloClient: () => ({})
}))
jest.mock('../../components/payIn/hooks/use-pay-in-mutation', () => ({
  __esModule: true,
  default: () => [mockPaySub]
}))
jest.mock('../../components/territory-pending-fee-modal', () => ({
  __esModule: true,
  default: props => <div data-testid='territory-modal' data-pay-in-id={props.payInId} />
}))
jest.mock('../../components/fee-button', () => ({
  __esModule: true,
  FeeButtonProvider: ({ children }) => children,
  default: () => <span />
}))
jest.mock('../../components/form', () => ({
  __esModule: true,
  Form: ({ onSubmit, children }) => (
    <>
      <button type='button' data-testid='due-submit' onClick={() => onSubmit({ name: 'test-turf' })}>submit</button>
      {children}
    </>
  )
}))
jest.mock('../../components/countdown', () => ({
  __esModule: true,
  LongCountdown: () => <span />
}))
const mockToaster = { danger: jest.fn() }
jest.mock('../../components/toast', () => ({
  __esModule: true,
  useToast: () => mockToaster
}))

const URI_FULL = 'monero:5' + 'F'.repeat(94) + '?tx_amount=0.001'
const RESPONSE_TS = '2026-12-17T12:00:05.000Z'
const SUB_TS = '2026-12-17T12:00:00.000Z'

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

const dueSub = (overrides = {}) => ({
  name: 'test-turf',
  userId: 42,
  status: 'GRACE',
  billingStatus: 'PAID',
  billingType: 'MONTHLY',
  billPaidUntil: '2026-12-16T12:00:00.000Z',
  billingAutoRenew: true,
  updatedAt: SUB_TS,
  ...overrides
})

async function renderDue (sub) {
  await act(async () => {
    root.render(<TerritoryPaymentDue sub={sub} />)
  })
}

async function clickSubmit () {
  await act(async () => {
    container.querySelector('[data-testid="due-submit"]').dispatchEvent(new window.Event('click', { bubbles: true }))
  })
}

describe('TerritoryPaymentDue modal first click', () => {
  test.each(['GRACE', 'STOPPED'])('opens the modal immediately for a %s due payment', async status => {
    mockPaySub.mockResolvedValue({
      data: {
        paySub: {
          id: 77,
          moneroUri: URI_FULL,
          receivedPiconeros: 0,
          expectedPiconeros: 1000000000,
          payerPrivates: { result: { updatedAt: RESPONSE_TS } }
        }
      }
    })
    await renderDue(dueSub({ status }))
    await clickSubmit()
    expect(mockPaySub).toHaveBeenCalledTimes(1)
    expect(mockPaySub).toHaveBeenCalledWith({ variables: { name: 'test-turf' } })
    expect(mockShowModal).toHaveBeenCalledTimes(1)
    const element = mockShowModal.mock.calls[0][0](jest.fn())
    expect(element.props).toMatchObject({
      moneroUri: URI_FULL,
      subName: 'test-turf',
      payInId: 77,
      issuedSubUpdatedAt: RESPONSE_TS,
      receivedPiconeros: 0,
      expectedPiconeros: 1000000000
    })
  })

  test('falls back to the selected Sub timestamp for a re-entry response without a result', async () => {
    mockPaySub.mockResolvedValue({
      data: { paySub: { id: 78, moneroUri: URI_FULL, receivedPiconeros: 0, expectedPiconeros: 1000000000 } }
    })
    await renderDue(dueSub({ status: 'GRACE' }))
    await clickSubmit()
    expect(mockShowModal).toHaveBeenCalledTimes(1)
    const element = mockShowModal.mock.calls[0][0](jest.fn())
    expect(element.props).toMatchObject({ payInId: 78, issuedSubUpdatedAt: SUB_TS })
  })

  test('does not open the modal without a response PayIn ID', async () => {
    mockPaySub.mockResolvedValue({
      data: { paySub: { id: null, moneroUri: URI_FULL, receivedPiconeros: 0, expectedPiconeros: 1000000000 } }
    })
    await renderDue(dueSub({ status: 'GRACE' }))
    await clickSubmit()
    expect(mockShowModal).not.toHaveBeenCalled()
  })

  test('the pending-fee re-pay button also opens the modal with the invoice and timestamp', async () => {
    mockPaySub.mockResolvedValue({
      data: {
        paySub: {
          id: 79,
          moneroUri: URI_FULL,
          receivedPiconeros: 0,
          expectedPiconeros: 1000000000,
          payerPrivates: { result: { updatedAt: RESPONSE_TS } }
        }
      }
    })
    await renderDue(dueSub({ status: 'GRACE', billingStatus: 'PENDING_FEE' }))
    const payButton = [...container.querySelectorAll('button')].find(b => b.textContent.includes('pay turf fee'))
    await act(async () => { payButton.dispatchEvent(new window.Event('click', { bubbles: true })) })
    expect(mockPaySub).toHaveBeenCalledWith({ variables: { name: 'test-turf' } })
    expect(mockShowModal).toHaveBeenCalledTimes(1)
    const element = mockShowModal.mock.calls[0][0](jest.fn())
    expect(element.props).toMatchObject({ payInId: 79, issuedSubUpdatedAt: RESPONSE_TS })
  })

  async function clickPayButton () {
    const payButton = [...container.querySelectorAll('button')].find(b => b.textContent.includes('pay turf fee'))
    await act(async () => { payButton.dispatchEvent(new window.Event('click', { bubbles: true })) })
  }

  test('shows the server message when paying the pending fee fails', async () => {
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {})
    mockPaySub.mockResolvedValue({ error: new Error('turf coverage has expired') })
    await renderDue(dueSub({ status: 'GRACE', billingStatus: 'PENDING_FEE' }))
    await clickPayButton()
    expect(mockToaster.danger).toHaveBeenCalledWith('turf coverage has expired')
    expect(mockShowModal).not.toHaveBeenCalled()
    errorSpy.mockRestore()
  })

  test('shows the server message for an unavailable payment request', async () => {
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {})
    mockPaySub.mockResolvedValue({ error: new Error('payment request is unavailable') })
    await renderDue(dueSub({ status: 'GRACE', billingStatus: 'PENDING_FEE' }))
    await clickPayButton()
    expect(mockToaster.danger).toHaveBeenCalledWith('payment request is unavailable')
    expect(mockShowModal).not.toHaveBeenCalled()
    errorSpy.mockRestore()
  })

  test('stays silent when the invoice payment was canceled', async () => {
    mockPaySub.mockResolvedValue({ payError: Object.assign(new Error('canceled'), { name: 'UserCanceledError' }) })
    await renderDue(dueSub({ status: 'GRACE', billingStatus: 'PENDING_FEE' }))
    await clickPayButton()
    expect(mockToaster.danger).not.toHaveBeenCalled()
    expect(mockShowModal).not.toHaveBeenCalled()
  })
})

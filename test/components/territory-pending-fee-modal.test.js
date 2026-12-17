/* eslint-env jest */
// Component test using the repo's react-dom/client + linkedom harness (no
// @testing-library in this repo — see test/components/monero-payment-view.test.js).
import { createRoot } from 'react-dom/client'
import { act } from 'react'
import { parseHTML } from 'linkedom'
import TerritoryPendingFeeModal from '@/components/territory-pending-fee-modal'

const mockPush = jest.fn()
jest.mock('next/router', () => ({ useRouter: () => ({ push: mockPush }) }))
jest.mock(`${process.cwd()}/components/animation`, () => ({ useAnimation: () => jest.fn() }))
jest.mock(`${process.cwd()}/components/qr`, () => () => <div data-testid='qr' />)
jest.mock(`${process.cwd()}/components/form`, () => ({
  CopyButton: () => <button data-testid='copy' />
}))
jest.mock(`${process.cwd()}/components/payment-success-view`, () => ({
  __esModule: true,
  default: ({ title, note }) => <div><h6>{title}</h6><p>{note}</p></div>
}))

const mockUseQuery = jest.fn()
jest.mock('@apollo/client/react', () => ({ useQuery: (...args) => mockUseQuery(...args) }))
jest.mock(`${process.cwd()}/components/countdown`, () => ({
  LongCountdown: ({ date, onComplete }) => (
    <button type='button' data-testid='countdown' data-date={String(date)} onClick={() => onComplete?.()}>countdown</button>
  )
}))

const URI_FULL = 'monero:5' + 'F'.repeat(94) + '?tx_amount=0.001'
const BASELINE = '2026-12-17T12:00:00.000Z'
const FRESH = '2026-12-17T12:00:01.000Z'
const OLDER = '2026-12-17T11:59:59.999Z'
const DEADLINE = '2026-12-17T14:30:00.000Z'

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

async function renderModal ({
  polledSub,
  initialReceived,
  initialExpected,
  payInId = 42,
  issuedSubUpdatedAt = BASELINE,
  moneroUri = URI_FULL
} = {}) {
  mockUseQuery.mockReturnValue({
    data: polledSub
      ? {
          sub: {
            name: 'test-turf',
            billingStatus: 'PENDING_FEE',
            billingPayInId: 42,
            updatedAt: BASELINE,
            ...polledSub
          }
        }
      : null
  })
  await act(async () => {
    root.render(
      <TerritoryPendingFeeModal
        moneroUri={moneroUri}
        subName='test-turf'
        payInId={payInId}
        issuedSubUpdatedAt={issuedSubUpdatedAt}
        receivedPiconeros={initialReceived}
        expectedPiconeros={initialExpected}
      />
    )
  })
}

describe('TerritoryPendingFeeModal', () => {
  test('shows the short-pay hint when the poll reports a partial payment for the same invoice', async () => {
    await renderModal({ polledSub: { feeReceivedPiconeros: 400000000, billingFeePiconeros: 1000000000 } })
    expect(container.textContent).toMatch(/payment detected but short — received 0\.4 mXMR of 1 mXMR\. Send 0\.0006 XMR \(0\.6 mXMR\) to the same address to complete it\./)
  })

  test('shows no hint when nothing has been received', async () => {
    await renderModal({ polledSub: { feeReceivedPiconeros: 0, billingFeePiconeros: 1000000000 } })
    expect(container.textContent).toContain('Scan to send 1 mXMR (0.001 XMR)')
    expect(container.textContent).not.toMatch(/payment detected but short/)
  })

  test('uses the paySub response to seed the hint before the first poll resolves', async () => {
    await renderModal({ initialReceived: 400000000, initialExpected: 1000000000 })
    expect(container.textContent).toMatch(/payment detected but short/)
  })

  test('shows the pending-fee surface uses "turf", never "territory", in rendered copy', async () => {
    await renderModal({ polledSub: { feeReceivedPiconeros: 400000000, billingFeePiconeros: 1000000000 } })
    expect(container.textContent).toMatch(/Pay the turf fee/)
    expect(container.textContent).toMatch(/Your turf stays hidden until the fee lands/)
    expect(container.textContent).not.toMatch(/territory/i)
  })

  test('polls without cache', async () => {
    await renderModal()
    expect(mockUseQuery.mock.calls[0][1]).toMatchObject({ fetchPolicy: 'no-cache' })
  })

  test('shows the detected-waiting view for a matching PENDING invoice at full coverage', async () => {
    await renderModal({ polledSub: { billingStatus: 'PENDING_FEE', feeReceivedPiconeros: 1000000000, billingFeePiconeros: 1000000000, updatedAt: FRESH } })
    expect(container.textContent).toContain('Payment detected — waiting for confirmation')
    expect(mockPush).not.toHaveBeenCalled()
  })

  test.each([
    ['matching older PAID', { billingStatus: 'PAID', billingPayInId: 42, updatedAt: OLDER }],
    ['matching older LAPSED', { billingStatus: 'LAPSED', billingPayInId: 42, updatedAt: OLDER }],
    ['different older PAID', { billingStatus: 'PAID', billingPayInId: 41, updatedAt: OLDER }],
    ['missing timestamp matching PAID', { billingStatus: 'PAID', billingPayInId: 42, updatedAt: null }]
  ])('an older poll keeps first-render progress (%s)', async (_, polledSub) => {
    await renderModal({ polledSub })
    expect(container.textContent).toContain('Scan to send 1 mXMR (0.001 XMR)')
    expect(container.textContent).not.toContain('Payment detected — your turf is live!')
    expect(container.textContent).not.toContain('This payment request has expired.')
    expect(container.querySelector('[data-testid="qr"]')).toBeTruthy()
    expect(mockPush).not.toHaveBeenCalled()
  })

  test('an older PAID poll with first-render full counters stays in the waiting view', async () => {
    await renderModal({
      polledSub: { billingStatus: 'PAID', billingPayInId: 42, updatedAt: OLDER },
      initialReceived: 1000000000,
      initialExpected: 1000000000
    })
    expect(container.textContent).toContain('Payment detected — waiting for confirmation')
    expect(container.textContent).not.toContain('Payment detected — your turf is live!')
    expect(mockPush).not.toHaveBeenCalled()
  })

  test.each([
    ['different invoice PAID', { billingStatus: 'PAID', billingPayInId: 41, updatedAt: FRESH }],
    ['null invoice PAID', { billingStatus: 'PAID', billingPayInId: null, updatedAt: FRESH }],
    ['different invoice PENDING', { billingStatus: 'PENDING_FEE', billingPayInId: 41, updatedAt: FRESH }],
    ['matching invoice LAPSED', { billingStatus: 'LAPSED', billingPayInId: 42, updatedAt: BASELINE }]
  ])('a fresh poll shows expired for %s', async (_, polledSub) => {
    await renderModal({ polledSub })
    expect(container.textContent).toContain('This payment request has expired.')
    expect(container.querySelector('[data-testid="qr"]')).toBeNull()
    expect(container.textContent).not.toContain('Payment detected')
    expect(mockPush).not.toHaveBeenCalled()
  })

  test('a fresh matching PAID poll shows success and redirects exactly once', async () => {
    await renderModal({ polledSub: { billingStatus: 'PAID', billingPayInId: 42, updatedAt: FRESH } })
    expect(container.textContent).toContain('Payment detected — your turf is live!')
    expect(mockPush).toHaveBeenCalledTimes(1)
    expect(mockPush).toHaveBeenCalledWith('/~test-turf')
  })

  test('shows the payment request deadline from a fresh poll of this invoice', async () => {
    await renderModal({ polledSub: { updatedAt: FRESH, pendingBillingExpiresAt: DEADLINE } })
    expect(container.textContent).toContain('This payment request expires in')
    expect(container.querySelector('[data-testid="countdown"]').getAttribute('data-date')).toBe(DEADLINE)
  })

  test.each([
    ['a stale poll', { updatedAt: OLDER, pendingBillingExpiresAt: DEADLINE }],
    ['a different invoice', { billingPayInId: 41, updatedAt: FRESH, pendingBillingExpiresAt: DEADLINE }],
    ['no stored deadline', { updatedAt: FRESH, pendingBillingExpiresAt: null }]
  ])('shows no deadline for %s', async (_, polledSub) => {
    await renderModal({ polledSub })
    expect(container.textContent).not.toContain('payment request expires')
    expect(container.querySelector('[data-testid="countdown"]')).toBeNull()
  })

  test('the countdown completing marks the request expiring without changing the dialog state', async () => {
    await renderModal({ polledSub: { updatedAt: FRESH, pendingBillingExpiresAt: DEADLINE } })
    await act(async () => {
      container.querySelector('[data-testid="countdown"]').dispatchEvent(new window.Event('click', { bubbles: true }))
    })
    expect(container.textContent).toContain('This payment request is expiring.')
    expect(container.querySelector('[data-testid="qr"]')).toBeTruthy()
    expect(container.textContent).not.toContain('This payment request has expired.')
    expect(mockPush).not.toHaveBeenCalled()
  })

  test('polls the stored deadline field', async () => {
    await renderModal({ polledSub: { updatedAt: FRESH, pendingBillingExpiresAt: DEADLINE } })
    const query = mockUseQuery.mock.calls[0][0]
    const selections = query.definitions[0].selectionSet.selections[0].selectionSet.selections
    expect(selections.map(s => s.name.value)).toContain('pendingBillingExpiresAt')
  })
})

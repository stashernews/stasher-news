/* eslint-env jest */
import { renderToStaticMarkup } from 'react-dom/server'
import { parseHTML } from 'linkedom'
import TipModal, { initialTipAmount, tipStatusCopy } from '@/components/tip-modal'

jest.mock('../../components/editor', () => ({
  __esModule: true,
  SNEditor: 'textarea'
}))
jest.mock('@apollo/client/react', () => ({
  ...jest.requireActual('@apollo/client/react'),
  useApolloClient: () => ({}),
  useMutation: () => [jest.fn()],
  useQuery: () => ({ data: { siteSettings: { minTipPiconeros: '650000000' } } })
}))
jest.mock('../../components/me', () => ({ useMe: () => ({ me: { privates: { tipDefault: '500000000' } } }) }))
jest.mock('../../components/animation', () => ({ useAnimation: () => jest.fn() }))
jest.mock('../../components/toast', () => ({ useToast: () => ({}) }))
jest.mock('@/svgs/up-arrow.svg', () => 'svg')

test('the tip input starts at the configured minimum and the quick slider rounds up', () => {
  const { document } = parseHTML(renderToStaticMarkup(<TipModal item={{ id: 1 }} />))
  const input = document.querySelector('input[type="number"]')
  expect(input.getAttribute('value')).toBe('0.00065')
  expect(input.getAttribute('min')).toBe('0.00065')
  expect(document.querySelector('input[type="range"]').getAttribute('min')).toBe('750000000')
  expect(document.querySelectorAll('button:disabled')).toHaveLength(2)
})

test('a fixed unlock keeps its exact amount below the current tip minimum', () => {
  const { document } = parseHTML(renderToStaticMarkup(<TipModal item={{ id: 1 }} fixedAmount='500000000' unlockMode />))
  const input = document.querySelector('input[type="number"]')
  expect(input.getAttribute('value')).toBe('0.0005')
  expect(input.hasAttribute('disabled')).toBe(true)
  expect(document.querySelector('input[type="range"]')).toBeNull()
})

describe('initialTipAmount', () => {
  test('prefills with the saved default when random tips are off', () => {
    expect(initialTipAmount({ tipDefault: 1000000000 })).toBe('0.001')
  })

  test('picks an amount within range when random tips are on', () => {
    const privates = { tipRandom: true, tipRandomMin: 500000000, tipRandomMax: 2000000000 }
    // randomness: assert bounds only ([0.0005, 0.002] XMR), never exact equality
    expect(Number(initialTipAmount(privates))).toBeGreaterThanOrEqual(0.0005)
    expect(Number(initialTipAmount(privates))).toBeLessThanOrEqual(0.002)
    expect(Number(initialTipAmount(privates))).toBeGreaterThanOrEqual(0.0005)
    expect(Number(initialTipAmount(privates))).toBeLessThanOrEqual(0.002)
  })

  test('falls back to 0.0005 XMR when no settings exist', () => {
    expect(initialTipAmount({})).toBe('0.0005')
    expect(initialTipAmount(undefined)).toBe('0.0005')
    expect(initialTipAmount({ tipDefault: 0 })).toBe('0.0005')
  })

  test('raises an unset or saved tip to the configured minimum when needed', () => {
    expect(initialTipAmount(undefined, '750000000')).toBe('0.00075')
    expect(initialTipAmount({ tipDefault: '500000000' }, '750000000')).toBe('0.00075')
    expect(initialTipAmount({ tipDefault: '2000000000' }, '750000000')).toBe('0.002')
  })

  test('uses the configured minimum when the saved random range is entirely below it', () => {
    const privates = { tipRandom: true, tipRandomMin: '250000000', tipRandomMax: '500000000' }
    expect(initialTipAmount(privates, '750000000')).toBe('0.00075')
  })

  test('handles BigInt-scalar string values from the GraphQL privates', () => {
    // tipDefault/tipRandomMin/tipRandomMax are BigInt GraphQL fields — Apollo
    // delivers them as strings (e.g. '1000000000').
    expect(initialTipAmount({ tipDefault: '1000000000' })).toBe('0.001')
    const privates = { tipRandom: true, tipRandomMin: '1000000000', tipRandomMax: '10000000000' }
    expect(Number(initialTipAmount(privates))).toBeGreaterThanOrEqual(0.001)
    expect(Number(initialTipAmount(privates))).toBeLessThanOrEqual(0.01)
  })
})

describe('tipStatusCopy', () => {
  test('keeps the actionable failure copy', () => {
    expect(tipStatusCopy('EXPIRED')).toMatch(/expired/)
    expect(tipStatusCopy('REORGED')).toMatch(/reorganized/)
  })

  test('EXCLUDED copy explains the tip was not counted (self-tip)', () => {
    expect(tipStatusCopy('EXCLUDED')).toMatch(/not counted/)
  })

  test('returns null for the waiting states (no redundant status line)', () => {
    expect(tipStatusCopy('PENDING')).toBeNull()
    expect(tipStatusCopy(null)).toBeNull()
    expect(tipStatusCopy('DETECTED')).toBeNull()
    expect(tipStatusCopy('CONFIRMED')).toBeNull()
  })
})

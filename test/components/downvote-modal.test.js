/* eslint-env jest */
import { renderToStaticMarkup } from 'react-dom/server'
import { parseHTML } from 'linkedom'
import DownvoteModal from '@/components/downvote-modal'
import {
  DOWNVOTE_MIN_PICONEROS,
  DOWNVOTE_DEFAULT_PICONEROS,
  DOWNVOTE_MAX_PICONEROS,
  DOWNVOTE_LARGE_PICONEROS,
  downvoteAmountError,
  isLargeDownvote
} from '@/lib/downvote'

jest.mock('../../components/editor', () => ({
  __esModule: true,
  SNEditor: 'textarea'
}))

const mockUseQuery = jest.fn()
jest.mock('@apollo/client/react', () => ({
  ...jest.requireActual('@apollo/client/react'),
  useQuery: (...args) => mockUseQuery(...args)
}))
jest.mock('../../components/item-act', () => ({ useAct: () => jest.fn() }))
jest.mock('../../components/animation', () => ({ useAnimation: () => jest.fn() }))
jest.mock('../../components/toast', () => ({ useToast: () => ({}) }))
jest.mock('@/svgs/flag-fill.svg', () => 'svg')

test('prefills the configured downvote and disables presets below the configured minimum', () => {
  mockUseQuery.mockReturnValue({
    data: { siteSettings: { downvoteMinPiconeros: '750000000', defaultDownvotePiconeros: '1100000000' } }
  })
  const { document } = parseHTML(renderToStaticMarkup(<DownvoteModal item={{ id: 1 }} />))
  const slider = document.querySelector('input[type="range"]')
  expect(slider.getAttribute('value')).toBe('1100000000')
  expect(slider.getAttribute('min')).toBe('750000000')
  expect(slider.getAttribute('step')).toBe('any')
  expect(document.querySelectorAll('button:disabled')).toHaveLength(2)
})

test('allows the configured minimum even below the lowest preset', () => {
  mockUseQuery.mockReturnValue({
    data: { siteSettings: { downvoteMinPiconeros: '200000000', defaultDownvotePiconeros: '500000000' } }
  })
  const { document } = parseHTML(renderToStaticMarkup(<DownvoteModal item={{ id: 1 }} />))
  const slider = document.querySelector('input[type="range"]')
  expect(slider.getAttribute('value')).toBe('500000000')
  expect(slider.getAttribute('min')).toBe('200000000')
})

describe('downvote amount floor enforcement', () => {
  test('the floor is 2.5e8 piconeros (0.00025 XMR)', () => {
    expect(DOWNVOTE_MIN_PICONEROS).toBe(250_000_000)
  })

  test('rejects amounts below the 2.5e8 floor', () => {
    expect(downvoteAmountError(DOWNVOTE_MIN_PICONEROS - 1)).not.toBeNull()
    expect(downvoteAmountError(0)).not.toBeNull()
    expect(downvoteAmountError(249_999_999)).toMatch(/at least/)
  })

  test('accepts the floor exactly', () => {
    expect(downvoteAmountError(DOWNVOTE_MIN_PICONEROS)).toBeNull()
  })

  test('accepts the default (5e8) and typical amounts', () => {
    expect(downvoteAmountError(DOWNVOTE_DEFAULT_PICONEROS)).toBeNull()
    expect(downvoteAmountError(500_000_000)).toBeNull()
  })

  test('the prefill default is 0.5 mXMR, matching the tip default', () => {
    expect(DOWNVOTE_DEFAULT_PICONEROS).toBe(500_000_000)
  })
})

describe('downvote amount ceiling (Int32-safe)', () => {
  test('rejects amounts above the max', () => {
    expect(downvoteAmountError(DOWNVOTE_MAX_PICONEROS + 1)).not.toBeNull()
    expect(downvoteAmountError(DOWNVOTE_MAX_PICONEROS + 1)).toMatch(/at most/)
  })

  test('accepts the max exactly', () => {
    expect(downvoteAmountError(DOWNVOTE_MAX_PICONEROS)).toBeNull()
  })

  test('respects a custom min/max override', () => {
    // simulate a server config with a higher floor (e.g. 5e8)
    expect(downvoteAmountError(100_000_000, { min: 500_000_000 })).not.toBeNull()
    expect(downvoteAmountError(500_000_000, { min: 500_000_000 })).toBeNull()
  })
})

describe('downvote amount shape validation', () => {
  test('rejects empty / non-integer / non-positive', () => {
    expect(downvoteAmountError('')).toBe('required')
    expect(downvoteAmountError(null)).toBe('required')
    expect(downvoteAmountError(undefined)).toBe('required')
    expect(downvoteAmountError(1.5)).toMatch(/whole number/)
    expect(downvoteAmountError(-100)).toMatch(/positive/)
  })
})

describe('isLargeDownvote', () => {
  test('false below the threshold', () => {
    expect(isLargeDownvote(DOWNVOTE_DEFAULT_PICONEROS)).toBe(false)
    expect(isLargeDownvote(DOWNVOTE_LARGE_PICONEROS - 1)).toBe(false)
  })

  test('true at/above the threshold', () => {
    expect(isLargeDownvote(DOWNVOTE_LARGE_PICONEROS)).toBe(true)
    expect(isLargeDownvote(DOWNVOTE_MAX_PICONEROS)).toBe(true)
  })
})

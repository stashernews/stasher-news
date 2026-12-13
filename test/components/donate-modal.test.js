/* eslint-env jest */
import { renderToStaticMarkup } from 'react-dom/server'
import { parseHTML } from 'linkedom'
import DonateModal from '@/components/donate-modal'

jest.mock('@apollo/client/react', () => ({ useQuery: () => ({}) }))
jest.mock('../../components/payIn/hooks/use-pay-in-mutation', () => ({
  __esModule: true,
  default: () => [jest.fn()]
}))
jest.mock('../../components/animation', () => ({ useAnimation: () => jest.fn() }))
jest.mock('../../components/toast', () => ({ useToast: () => ({}) }))
jest.mock('../../components/editor', () => ({ SNEditor: 'textarea' }))
jest.mock('../../components/monero-payment-view', () => ({ __esModule: true, default: () => null }))

test('the donation form starts with 50% for rewards and 50% for the platform', () => {
  const html = renderToStaticMarkup(<DonateModal />)
  const { document } = parseHTML(html)
  expect(document.querySelector('input[type="range"]').getAttribute('value')).toBe('50')
  expect(html).toContain('50% rewards / 50% platform')
})

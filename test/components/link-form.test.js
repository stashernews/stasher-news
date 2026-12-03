/* eslint-env jest */
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { parseHTML } from 'linkedom'
import { LinkForm } from '@/components/link-form'
import QuoteCard from '@/components/quote-card'
import { usePostFormShared } from '@/components/use-post-form-shared'
import { useSiteSettings } from '@/components/site-settings'
import { useQuery } from '@apollo/client/react'
import { useRouter } from 'next/router'

jest.mock('next/router', () => ({ useRouter: jest.fn() }))
jest.mock('next/link', () => ({ __esModule: true, default: ({ href, children }) => <a href={href}>{children}</a> }))
jest.mock('@apollo/client/react', () => ({ useQuery: jest.fn() }))
jest.mock('../../components/use-post-form-shared', () => ({ usePostFormShared: jest.fn() }))
jest.mock('../../components/site-settings', () => ({ useSiteSettings: jest.fn() }))
jest.mock('../../components/adv-post-form', () => ({ __esModule: true, default: ({ children }) => children }))
jest.mock('../../components/item', () => ({ __esModule: true, default: () => null }))
jest.mock('../../components/accordian-item', () => ({ __esModule: true, default: () => null }))
jest.mock('../../components/drafts-menu', () => ({ __esModule: true, default: () => null }))
jest.mock('../../components/page-loading', () => ({ __esModule: true, default: () => 'loading draft' }))
jest.mock('../../components/post', () => ({ ItemButtonBar: () => null }))
jest.mock('../../components/monero-wall-form-fields', () => ({
  __esModule: true,
  default: () => null,
  moneroWallInitialValues: () => ({})
}))
jest.mock('../../lib/validate', () => ({ linkSchema: () => {} }))
jest.mock('../../components/form', () => {
  const { Formik, useField, useFormikContext } = jest.requireActual('formik')
  return {
    Form: ({ initial, children }) => <Formik initialValues={initial} onSubmit={() => {}}><>{children}</></Formik>,
    Input: ({ name, onChange, overrideValue }) => {
      const [field, , helpers] = useField(name)
      const formik = useFormikContext()
      React.useEffect(() => {
        if (!overrideValue) return
        helpers.setValue(overrideValue)
        onChange?.(formik, { target: { value: overrideValue } })
      }, [overrideValue])
      return (
        <button
          data-field={name} data-value={field.value} onClick={e => {
            const value = e.currentTarget.dataset.next
            helpers.setValue(value)
            onChange?.(formik, { target: { value } })
          }}
        >{name}
        </button>
      )
    },
    SNInput: () => null
  }
})

const siteUrl = 'https://stasher.news'
const quoteUrl = `${siteUrl}/items/42`
let root, container

beforeEach(() => {
  process.env.NEXT_PUBLIC_URL = siteUrl
  global.window = parseHTML('<html><body><div id="root"></div></body></html>').window
  window.location = new URL(siteUrl)
  window.localStorage = { getItem: () => null }
  global.document = window.document
  global.IS_REACT_ACT_ENVIRONMENT = true
  container = document.getElementById('root')
  root = createRoot(container)
  useRouter.mockReturnValue({ query: {} })
  useSiteSettings.mockReturnValue(null)
  useQuery.mockClear()
  useQuery.mockImplementation((query, { variables, skip }) => {
    if (skip) return {}
    if (query.definitions.some(def => def.name?.value === 'QuotedItem') && Number(variables.id) === 42) {
      return { data: { item: { id: '42', title: 'quoted post', createdAt: new Date().toISOString() } } }
    }
    return {}
  })
})

afterEach(() => {
  act(() => root.unmount())
  delete window.localStorage
  delete global.window
  delete global.document
  delete global.IS_REACT_ACT_ENVIRONMENT
  jest.useRealTimers()
})

test('a quote restored from a server draft shows its preview and looks up earlier quotes', async () => {
  const client = { cache: { modify: () => {} } }
  usePostFormShared.mockReturnValue({ initial: { url: '', title: '' }, draftReady: false, client })
  await act(async () => root.render(<LinkForm />))
  expect(container.textContent).toBe('loading draft')
  usePostFormShared.mockReturnValue({ initial: { url: quoteUrl, title: 'my quote' }, draftReady: true, client })
  await act(async () => root.render(<LinkForm />))
  expect(container.querySelector('a[href="/items/42"]').textContent).toContain('quoted post')
  expect(useQuery.mock.calls.some(([query, { variables, skip }]) =>
    !skip && query.definitions.some(def => def.name?.value === 'EarlierQuotes') &&
    Number(variables.id) === 42 && variables.limit === 3)).toBe(true)
})

test('a configured onion link gets a quote preview when composing on clearnet', async () => {
  const onionHost = `${'a'.repeat(56)}.onion`
  useSiteSettings.mockReturnValue({ onionHost })
  usePostFormShared.mockReturnValue({
    initial: { url: `http://${onionHost}/items/42`, title: '' },
    draftReady: true
  })
  await act(async () => root.render(<LinkForm />))
  expect(container.querySelector('a[href="/items/42"]').textContent).toContain('quoted post')
})

test.each([quoteUrl, null])('the saved draft URL (%s) wins over the original prefill after the first save', async (savedUrl) => {
  useRouter.mockReturnValue({ query: { draft: '7', url: `${siteUrl}/items/11` } })
  usePostFormShared.mockImplementation(({ extraInitialValues }) => {
    const draft = { url: savedUrl, title: 'my quote' }
    return { draft, draftReady: true, initial: { title: draft.title, ...extraInitialValues({ draft }) } }
  })
  await act(async () => root.render(<LinkForm />))
  expect(container.querySelector('[data-field="url"]').dataset.value).toBe(savedUrl ?? '')
})

test('revealing a muted quote does not reveal the next muted target', async () => {
  const muted = { user: { name: 'muted', meMute: true }, createdAt: new Date().toISOString() }
  await act(async () => root.render(<QuoteCard item={{ ...muted, id: '42', title: 'first muted post' }} />))
  await act(async () => container.querySelector('button').click())
  expect(container.textContent).toContain('first muted post')
  await act(async () => root.render(<QuoteCard item={{ ...muted, id: '43', title: 'second muted post' }} />))
  expect(container.textContent).not.toContain('second muted post')
  expect(container.querySelector('button').textContent).toBe('show')
})

test('an old external lookup cannot replace the URL or title after choosing a quote', async () => {
  jest.useFakeTimers()
  let respond
  const lookup = new Promise(resolve => { respond = resolve })
  const client = { query: jest.fn(() => lookup), cache: { modify: () => {} } }
  usePostFormShared.mockReturnValue({ initial: { url: '', title: '' }, draftReady: true, client })
  await act(async () => root.render(<LinkForm />))
  const input = container.querySelector('[data-field="url"]')
  const enter = value => {
    input.dataset.next = value
    input.click()
  }
  await act(async () => enter('https://example.com/short'))
  await act(async () => jest.advanceTimersByTime(500))
  expect(client.query).toHaveBeenCalledTimes(1)
  await act(async () => enter(quoteUrl))
  await act(async () => respond({
    data: { pageTitleAndUnshorted: { title: 'old external title', unshorted: 'https://example.com/destination' } }
  }))
  expect(input.dataset.value).toBe(quoteUrl)
  expect(container.querySelector('[data-field="title"]').dataset.value).toBe('')
  expect(container.querySelector('a[href="/items/42"]').textContent).toContain('quoted post')
})

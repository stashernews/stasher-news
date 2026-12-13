/* eslint-env jest */
// No @testing-library/jsdom in this repo; renders with react-dom/client backed
// by linkedom (see test/components/vote-column.test.js for the harness).
//
// Footer is rendered with its real theme and feed controls, with the
// GraphQL-polling rewards line and tooltip wrapper stubbed. All .svg imports
// resolve to one shared next/jest
// fileMock, so a single mock factory turns them into renderable components
// (see vote-column.test.js). The onion mirror link is pinned for presence
// (http scheme, matching the Caddy Onion-Location convention) and for its
// placement above the source link.
import { createRoot } from 'react-dom/client'
import { act } from 'react'
import { parseHTML } from 'linkedom'
import Footer from '@/components/footer'
import FrontpageHeader from '@/components/frontpage-header'

const ONION_HREF = 'http://stasheruxpuutnaijysjflsfqlymsgvmaid4qbsor3besh7fovfz46ad.onion'

// react-bootstrap's OverlayTrigger pulls the window from @restart/ui/useWindow,
// whose context default is computed at MODULE LOAD — before beforeAll runs, so
// no global window exists yet in jest's node env (undefined context crashes
// the effect). Mocking the module lets this factory bootstrap the linkedom
// window at import time and stash it for the harness (same pattern as
// test/components/header-merged.test.js).
jest.mock('@restart/ui/useWindow', () => {
  const win = parseHTML('<!doctype html><html><body></body></html>').window
  const store = new Map()
  win.localStorage = {
    getItem: k => store.has(k) ? store.get(k) : null,
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: k => store.delete(k),
    clear: () => store.clear()
  }
  global.__TEST_WINDOW__ = win
  return {
    __esModule: true,
    default: () => win,
    WindowProvider: ({ children }) => children
  }
})

jest.mock(`${process.cwd()}/svgs/github-fill.svg`, () => ({ __esModule: true, default: ({ className }) => <svg className={className} /> }))
// next/link pulls router internals that need a full Next context under jest;
// render plain anchors with the resolved href (same mock as header-merged.test.js)
jest.mock('next/link', () => {
  const React = require('react')
  return function MockLink ({ href, children, className, ...rest }) {
    return React.createElement('a', { href: typeof href === 'string' ? href : '/', className, ...rest }, children)
  }
})
jest.mock(`${process.cwd()}/components/animation`, () => ({ __esModule: true, useAnimationEnabled: () => [false, () => {}] }))
jest.mock(`${process.cwd()}/components/use-live-comments`, () => ({ __esModule: true, useLiveCommentsToggle: () => [false, () => {}] }))
jest.mock(`${process.cwd()}/components/action-tooltip`, () => ({ __esModule: true, default: ({ children }) => children }))
jest.mock(`${process.cwd()}/components/footer-rewards`, () => ({ __esModule: true, default: () => null }))

let container

beforeAll(() => {
  const parsed = parseHTML('<!doctype html><html><body></body></html>')
  global.window = parsed.window
  global.document = parsed.document
  global.navigator = parsed.window.navigator
  global.HTMLElement = parsed.window.HTMLElement
  global.Node = parsed.window.Node
  global.IS_REACT_ACT_ENVIRONMENT = true
  window.localStorage = global.__TEST_WINDOW__.localStorage
  window.matchMedia = query => ({
    media: query,
    matches: false,
    addEventListener () {},
    removeEventListener () {}
  })

  container = parsed.document.createElement('div')
  parsed.document.body.appendChild(container)
})

afterAll(() => {
  delete global.window
  delete global.document
  delete global.navigator
  delete global.HTMLElement
  delete global.Node
  delete global.IS_REACT_ACT_ENVIRONMENT
  delete global.__TEST_WINDOW__
})

beforeEach(() => {
  container.innerHTML = ''
  window.localStorage.clear()
  document.documentElement.setAttribute('data-bs-theme', 'light')
})

async function renderFooter (props = {}) {
  const root = createRoot(container)
  await act(async () => {
    root.render(<Footer {...props} />)
  })
  return root
}

test('the footer links the onion mirror directly above the source link', async () => {
  const root = await renderFooter()

  const onion = container.querySelector(`a[href='${ONION_HREF}']`)
  expect(onion).not.toBeNull()
  expect(onion.textContent.trim()).toBe('onion')
  expect(onion.target).toBe('_blank')

  // above, not merely before: the onion link's whole row precedes the source row
  const html = container.innerHTML
  const sourceIdx = html.indexOf('github.com/stashernews/stasher-news')
  expect(sourceIdx).toBeGreaterThan(-1)
  expect(html.indexOf(ONION_HREF)).toBeLessThan(sourceIdx)

  await act(async () => { root.unmount() })
})

test('the frontpage theme switch sits beside the feed controls and stays in sync with the footer', async () => {
  const root = createRoot(container)
  await act(async () => { root.render(<><FrontpageHeader /><Footer /></>) })

  try {
    const feedView = container.querySelector('.fp-head [aria-label="feed view"]')
    const headerSwitch = feedView.parentElement.querySelector('[role="switch"]')
    const footerSwitch = container.querySelector('footer [aria-label="enable dark mode"]')
    expect(headerSwitch).not.toBeNull()
    expect(headerSwitch.getAttribute('aria-checked')).toBe('false')

    await act(async () => { headerSwitch.click() })
    expect(document.documentElement.getAttribute('data-bs-theme')).toBe('dark')
    expect(window.localStorage.getItem('darkMode')).toBe('true')
    expect(footerSwitch.getAttribute('aria-checked')).toBe('true')

    await act(async () => { footerSwitch.click() })
    expect(document.documentElement.getAttribute('data-bs-theme')).toBe('light')
    expect(headerSwitch.getAttribute('aria-checked')).toBe('false')
  } finally {
    await act(async () => { root.unmount() })
  }
})

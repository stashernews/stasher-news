/* eslint-env jest */
// There is no component-render harness in this repo (no @testing-library, no
// jsdom; see test/components/downvote-modal.test.js), so these tests render the
// components with react-dom/client backed by linkedom (already in node_modules,
// CJS-loadable — happy-dom is ESM-only and jest cannot require it here).
//
// Module-resolution quirks this repo's jest setup enforces:
//  - jest.mock() string args are NOT rewritten by SWC, so mocks are registered
//    under runtime-computed absolute paths (process.cwd() = repo root).
//  - SWC hoists jest.mock above imports and const/let, so mock paths cannot
//    reference local variables — process.cwd() is inlined in each call.
//  - upvote.js drags in the lexical editor graph via tip-modal, so tip-modal is
//    mocked (it is never rendered by these tests).
import { createRoot } from 'react-dom/client'
import { act } from 'react'
import { parseHTML } from 'linkedom'
import fs from 'fs'
import path from 'path'
import postcss from 'postcss'
import VoteColumn from '@/components/vote-column'
import DownvoteModal from '@/components/downvote-modal'
import Boost from '@/components/boost-button'

jest.mock(`${process.cwd()}/components/me`, () => ({ useMe: () => ({ me: mockMe }) }))
jest.mock(`${process.cwd()}/components/modal`, () => ({ useShowModal: () => mockShowModal }))
jest.mock(`${process.cwd()}/components/tip-modal`, () => () => null)
jest.mock(`${process.cwd()}/components/toast`, () => ({ useToast: () => ({ danger: jest.fn() }) }))
jest.mock(`${process.cwd()}/components/boost-modal`, () => () => null)
jest.mock(`${process.cwd()}/components/form`, () => ({
  Form: 'div',
  Input: 'input',
  SubmitButton: 'button',
  CopyButton: 'button'
}))
// next/jest maps every .svg to a single shared fileMock module, so one mock
// factory covers BOTH the up-arrow and down-arrow imports (per-icon mock ids
// would collapse into the last factory — see header-merged.test.js). The
// down-arrow svg file is instead asserted directly below.
jest.mock(`${process.cwd()}/svgs/up-arrow.svg`, () => ({ className, style }) => <svg className={className} style={style}><path d='arrow' /></svg>)

// let, not const: reassigned per-test; jest.mock factories reference these
// lazily (mock*-prefixed per babel-plugin-jest-hoist), so TDZ never applies.
let mockShowModal
let mockMe

let win
let container

beforeAll(() => {
  const parsed = parseHTML('<!doctype html><html><body></body></html>')
  win = parsed.window
  global.window = win
  global.document = parsed.document
  global.navigator = win.navigator
  global.HTMLElement = win.HTMLElement
  global.Node = win.Node
  global.IS_REACT_ACT_ENVIRONMENT = true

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
})

beforeEach(() => {
  mockShowModal = jest.fn()
  mockMe = null
  container.innerHTML = ''
})

async function renderVoteColumn (props = {}) {
  const root = createRoot(container)
  await act(async () => {
    root.render(<VoteColumn item={{ id: '1', mine: false }} {...props} />)
  })
  return root
}

// the custom properties an icon sets are its color contract with the theme
async function renderedStyle (element, selector) {
  const root = createRoot(container)
  await act(async () => { root.render(element) })
  const style = container.querySelector(selector).getAttribute('style')
  await act(async () => { root.unmount() })
  return style
}

describe('VoteColumn', () => {
  it('renders an upvote affordance with a visible downvote button', async () => {
    const root = await renderVoteColumn()

    expect(container.querySelector('.upvoteParent')).toBeTruthy()

    const downvote = container.querySelector('[aria-label="downvote"]')
    expect(downvote).toBeTruthy()
    expect(downvote.getAttribute('role')).toBe('button')
    expect(downvote.getAttribute('tabindex')).toBe('0')
    // the down arrow is an svg glyph
    expect(downvote.querySelector('svg')).toBeTruthy()

    await act(async () => { root.unmount() })
  })

  it('clicking the downvote opens the same DownvoteModal the ⋮ menu uses', async () => {
    const root = await renderVoteColumn()

    const downvote = container.querySelector('[aria-label="downvote"]')
    await act(async () => {
      downvote.dispatchEvent(new win.Event('click', { bubbles: true }))
    })

    expect(mockShowModal).toHaveBeenCalledTimes(1)
    const contentFactory = mockShowModal.mock.calls[0][0]
    const node = contentFactory(() => {})
    expect(node.type).toBe(DownvoteModal)
    expect(node.props.item).toEqual({ id: '1', mine: false })

    await act(async () => { root.unmount() })
  })

  it('allows pointer interaction with the downvote inside a clickable feed row', async () => {
    const root = await renderVoteColumn()
    container.className = 'linkBoxParent'
    const downvote = container.querySelector('[aria-label="downvote"]')
    const css = fs.readFileSync(path.join(process.cwd(), 'components/link-to-context.module.css'), 'utf8')
    let pointerEventsEnabled = false

    postcss.parse(css).walkRules(rule => {
      if (!rule.nodes.some(node => node.prop === 'pointer-events' && node.value === 'auto')) return
      const selectors = rule.selector.replace(/:global\(([^)]+)\)/g, '$1')
      if (downvote.matches(selectors)) pointerEventsEnabled = true
    })

    expect(pointerEventsEnabled).toBe(true)
    container.className = ''
    await act(async () => { root.unmount() })
  })

  it('Enter key on the downvote button opens the modal too', async () => {
    const root = await renderVoteColumn()

    const downvote = container.querySelector('[aria-label="downvote"]')
    const keydown = new win.Event('keydown', { bubbles: true })
    Object.defineProperty(keydown, 'key', { value: 'Enter' })
    await act(async () => {
      downvote.dispatchEvent(keydown)
    })

    expect(mockShowModal).toHaveBeenCalledTimes(1)
    await act(async () => { root.unmount() })
  })

  it('passes className and collapsed through to the up arrow', async () => {
    const root = await renderVoteColumn({ className: 'fancy-up', collapsed: true })

    const upArrow = container.querySelector('.upvoteParent svg')
    expect(upArrow.getAttribute('class')).toContain('fancy-up')
    // collapsed disables the upvote, adding the no-self-tip class
    expect(container.querySelector('.upvoteParent .noSelfTips')).toBeTruthy()

    await act(async () => { root.unmount() })
  })

  it('colors the down arrow red when the item is downvoted', async () => {
    const root = await renderVoteColumn({ item: { id: '1', mine: false, meDontLikePiconeros: '1000000000' } })

    const downvote = container.querySelector('[aria-label="downvote"]')
    expect(downvote.classList.contains('downvoteArrowActive')).toBe(true)
    expect(downvote.classList.contains('text-muted')).toBe(false)

    await act(async () => { root.unmount() })
  })

  it('defines the vote tokens in both themes', () => {
    const retro = fs.readFileSync(path.join(process.cwd(), 'styles/retro-theme.scss'), 'utf8')
    for (const theme of ['dark', 'light']) {
      const block = retro.match(new RegExp(`\\[data-bs-theme='${theme}'\\]\\s*\\{[^}]*\\}`))?.[0] ?? ''
      expect(block).toContain('--rt-vote-up:')
      expect(block).toContain('--rt-vote-down:')
    }
  })

  it('colors a downvoted arrow with the down vote token', () => {
    for (const file of ['styles/retro-theme.scss', 'styles/stealth-theme.scss']) {
      const css = fs.readFileSync(path.join(process.cwd(), file), 'utf8')
      expect(css.match(/\.downvoteArrowActive\s*\{[^}]*\}/)?.[0] ?? '').toContain('--rt-vote-down')
    }
  })

  it('draws the down triangle with currentColor so state styles reach the glyph', () => {
    const svg = fs.readFileSync(path.join(process.cwd(), 'svgs/triangle-down.svg'), 'utf8')
    expect(svg).toMatch(/<path[^>]*fill="currentColor"[^>]*>/)
  })

  it('keeps the down arrow muted when the item is not downvoted', async () => {
    const root = await renderVoteColumn()

    const downvote = container.querySelector('[aria-label="downvote"]')
    expect(downvote.classList.contains('downvoteArrowActive')).toBe(false)
    expect(downvote.classList.contains('text-muted')).toBe(true)

    await act(async () => { root.unmount() })
  })

  it('fills the up arrow with the vote token only once it is tipped', async () => {
    mockMe = { privates: {} }
    const tipped = await renderedStyle(<VoteColumn item={{ id: '1', mine: false, mePiconeros: '1000000000' }} />, '.upvoteParent svg')
    expect(tipped).toMatch(/--fill:\s*var\(--rt-vote-up/)
    expect(tipped).toMatch(/--hover-fill:\s*var\(--rt-vote-up/)

    mockMe = null
    const untipped = await renderedStyle(<VoteColumn item={{ id: '1', mine: false }} />, '.upvoteParent svg')
    expect(untipped).toMatch(/--fill:\s*#a5a5a5/)
  })

  it('hides the down arrow when collapsed', async () => {
    const root = await renderVoteColumn({ collapsed: true })

    const downvote = container.querySelector('[aria-label="downvote"]')
    expect(downvote.classList.contains('downvoteCollapsed')).toBe(true)

    await act(async () => { root.unmount() })
  })
})

describe('vote icon glow', () => {
  it.each([
    ['a tipped up arrow', <VoteColumn key='up' item={{ id: '1', mine: false, mePiconeros: '1000000000' }} />],
    ['a lit boost icon', <Boost key='boost' item={{ id: '1', boost: 1 }} />]
  ])('gives %s a resting glow the browser keeps', async (_, element) => {
    mockMe = { privates: {} }
    // `var(--token)90` is not a color: the browser discards the whole glow
    expect(await renderedStyle(element, '.upvoteParent svg')).not.toMatch(/\)\d/)
  })
})

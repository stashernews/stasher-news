/* eslint-env jest */
// Heading structure of the shared content components.
// No @testing-library in this repo: headings are markup decisions, so they are
// pinned with react-dom/server (the test/components/site-settings-limits.test.js
// pattern). Item, ItemJob, AccordianCard, TerritoryDetails, PayInContext and
// NymView are the REAL components, and so is react-bootstrap's Accordion (the
// assertion therefore proves the tag react-bootstrap actually renders). Only
// leaves that need providers (router, me, apollo, the editor graph) or pull
// them in transitively are mocked.
// `@/` aliases resolve in import statements (rewritten at transform time) but
// not in jest.mock() strings, so mock specifiers here are relative paths.
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import fs from 'fs'
import path from 'path'
import postcss from 'postcss'
import Item from '@/components/item'
import ItemJob from '@/components/item-job'
// AccordianCard is a named export; the default export is the feed's
// AccordianItem, which never renders an accordion-header heading
import { AccordianCard } from '@/components/accordian-item'
import { NymView } from '@/components/user-header'
import { TerritoryDetails } from '@/components/territory-header'
import { PayInContext } from '@/components/payIn/context'

// --- environment leaves ---
jest.mock('next/link', () => {
  const React = require('react')
  return {
    __esModule: true,
    default: ({ href, children, ...rest }) => React.createElement('a', { href: typeof href === 'string' ? href : '/', ...rest }, children)
  }
})
jest.mock('next/router', () => ({ useRouter: () => ({ query: {}, push: jest.fn() }) }))
jest.mock('../../components/me', () => ({ useMe: () => ({ me: null }) }))
jest.mock('@apollo/client/react', () => ({
  useMutation: () => [jest.fn()],
  useApolloClient: () => ({ cache: {} })
}))

// react-bootstrap primitives render as plain elements (repo convention for
// component tests, see test/components/bounty-actions.test.js); the Accordion
// under test below stays real
jest.mock('react-bootstrap', () => {
  const React = require('react')
  const box = tag => ({ children, ...rest }) => React.createElement(tag, rest, children)
  return { __esModule: true, Badge: box('span'), Button: box('button'), CardFooter: box('div'), Dropdown: { Divider: box('div'), Item: box('div') } }
})
jest.mock('react-bootstrap/Button', () => {
  const React = require('react')
  return { __esModule: true, default: ({ children, ...rest }) => React.createElement('button', rest, children) }
})
jest.mock('react-bootstrap/Image', () => {
  const React = require('react')
  return { __esModule: true, default: ({ src, width, height, className }) => React.createElement('img', { src, width, height, className }) }
})
jest.mock('react-bootstrap/InputGroup', () => ({ __esModule: true, default: () => null }))
jest.mock('react-bootstrap/Nav', () => ({ __esModule: true, default: () => null }))

// --- Item / ItemJob leaves that need providers ---
jest.mock('../../components/upvote', () => ({ __esModule: true, default: () => null }))
jest.mock('../../components/vote-column', () => ({ __esModule: true, default: () => null }))
jest.mock('../../components/boost-button', () => ({ __esModule: true, default: () => null }))
jest.mock('../../components/item-info', () => ({ __esModule: true, default: () => null, PayInInfo: () => null, InfoDropdownItem: () => null }))
jest.mock('../../components/text', () => ({ __esModule: true, default: () => null, SearchText: () => null }))
jest.mock('../../components/site-settings', () => ({
  useSiteSettingsContext: () => undefined,
  useSiteSettings: () => undefined
}))
jest.mock('../../components/share', () => ({ __esModule: true, default: () => null, CopyLinkDropdownItem: () => null }))
jest.mock('../../components/badge', () => ({ __esModule: true, default: () => null, BadgeTooltip: () => null }))
jest.mock('../../components/sub-popover', () => ({ __esModule: true, default: () => null }))
jest.mock('../../components/pending-fee-badge', () => ({ __esModule: true, default: () => null }))
jest.mock('../../components/pay-posting-fee-button', () => ({ __esModule: true, default: () => null }))
jest.mock('../../components/action-dropdown', () => ({ __esModule: true, default: ({ children }) => children }))
jest.mock('../../components/dont-link-this', () => ({ __esModule: true, default: () => null }))
jest.mock('../../components/bookmark', () => ({ __esModule: true, default: () => null }))
jest.mock('../../components/subscribe', () => ({ __esModule: true, default: () => null }))
jest.mock('../../components/mute', () => ({ __esModule: true, default: () => null }))

// --- NymView leaf: importing user-header.js must not pull the editor graph ---
jest.mock('../../components/form', () => ({ Form: () => null, Input: () => null, SubmitButton: () => null }))

// --- TerritoryDetails / PayInContext leaves that need providers ---
jest.mock('../../components/territory-payment-due', () => ({ __esModule: true, default: () => null, TerritoryBillingLine: () => null }))
// comment.js is covered on the linkedom harness in test/components/bounty-actions.test.js
jest.mock('../../components/comment', () => ({ __esModule: true, default: () => null, CommentFlat: () => null }))

const postItem = {
  id: 1,
  title: 'Post title',
  url: null,
  imgproxyUrls: null,
  xPreview: null,
  quotedItem: null,
  searchTitle: null,
  pollCost: null,
  creatorReward: null,
  bounty: 0,
  bountyPaidTo: null,
  bountyPiconeros: 0,
  isJob: false,
  user: { name: 'alice' },
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
  piconeros: 0,
  boost: 0,
  cost: 0,
  upvotes: 0,
  ncomments: 0,
  commentPiconeros: 0,
  commentCost: 0,
  commentBoost: 0,
  subNames: [],
  mine: false
}

const jobItem = {
  id: 2,
  title: 'Job title',
  company: 'Acme',
  location: null,
  remote: false,
  url: null,
  isJob: true,
  user: { name: 'alice' },
  mine: false,
  piconeros: 0,
  boost: 0,
  cost: 0,
  subNames: [],
  createdAt: '2026-12-01T00:00:00.000Z'
}

test('a full Item renders its title inside an H1; a feed row does not', () => {
  const full = renderToStaticMarkup(<Item item={postItem} full />)
  expect(full).toMatch(/<h1[^>]*><a[^>]*href="\/items\/1"[^>]*>Post title<\/a><\/h1>/)
  expect(renderToStaticMarkup(<Item item={postItem} />)).not.toContain('<h1')
})

test('a full ItemJob renders its title inside an H1; a feed row does not', () => {
  const full = renderToStaticMarkup(<ItemJob item={jobItem} full />)
  expect(full).toMatch(/<h1[^>]*><a[^>]*href="\/items\/2"[^>]*>Job title<\/a><\/h1>/)
  expect(renderToStaticMarkup(<ItemJob item={jobItem} />)).not.toContain('<h1')
})

test('AccordionCard can render its header as an H1', () => {
  const html = renderToStaticMarkup(
    <AccordianCard header='~monero' headerAs='h1'><p>desc</p></AccordianCard>
  )
  expect(html).toContain('<h1 class="accordion-header">')
  expect(html).not.toContain('<h2 class="accordion-header">')
})

test('profile name renders as H1', () => {
  const html = renderToStaticMarkup(<NymView user={{ name: 'alice' }} isMe={false} setEditting={() => {}} />)
  expect(html).toContain('<h1')
  expect(html).toContain('@alice')
})

// --- call sites of the headerAs wiring ---

test('AccordionCard keeps an H2 header by default', () => {
  const html = renderToStaticMarkup(<AccordianCard header='~monero'><p>desc</p></AccordianCard>)
  expect(html).toContain('<h2 class="accordion-header">')
  expect(html).not.toContain('<h1')
})

test('TerritoryDetails renders an H1 header by default and forwards headerAs', () => {
  const sub = { name: 'monero', desc: 'desc' }
  expect(renderToStaticMarkup(<TerritoryDetails sub={sub}><p>body</p></TerritoryDetails>)).toContain('<h1 class="accordion-header">')
  const compact = renderToStaticMarkup(<TerritoryDetails sub={sub} headerAs='h2'><p>body</p></TerritoryDetails>)
  expect(compact).toContain('<h2 class="accordion-header">')
  expect(compact).not.toContain('<h1')
})

test('PayInContext keeps its compact turf card at an H2', () => {
  const payIn = { payInType: 'TERRITORY_BILLING', payerPrivates: { sub: { name: 'monero', desc: 'desc' } } }
  const html = renderToStaticMarkup(<PayInContext payIn={payIn} />)
  expect(html).toContain('<h2 class="accordion-header">')
  expect(html).not.toContain('<h1')
})

// --- visual preservation pins ---
// Every H1 here is a new element on a page styled by Bootstrap's reboot and by
// the rebrand theme (styles/retro-theme.scss gives every h1 a display font,
// weight 600 and a heading color). These pins keep the new H1s rendering
// exactly like the elements they replaced; the measured before/after
// comparison in a browser is recorded in the Task 6 report.

const TITLE_H1 = '<h1 class="d-inline m-0" style="font-size:inherit;font-weight:inherit;line-height:inherit;font-family:inherit;color:inherit">'

test('the title H1 inherits the title link typography instead of heading styles', () => {
  expect(renderToStaticMarkup(<Item item={postItem} full />)).toContain(TITLE_H1)
  expect(renderToStaticMarkup(<ItemJob item={jobItem} full />)).toContain(TITLE_H1)
})

test('inside the H1 the post title link is a block, as it was as a flex item of its row', () => {
  expect(renderToStaticMarkup(<Item item={postItem} full />))
    .toContain(`${TITLE_H1}<a href="/items/1" class="title text-reset me-2 d-block">Post title</a></h1>`)
})

test('feed title links keep their exact markup', () => {
  expect(renderToStaticMarkup(<Item item={postItem} />)).toContain('<a href="/items/1" class="title text-reset me-2">Post title</a>')
  expect(renderToStaticMarkup(<ItemJob item={jobItem} />)).toContain('<a href="/items/2" class="title text-reset me-2">Job title</a>')
})

test('the profile name H1 keeps the username class and inline nym typography', () => {
  const html = renderToStaticMarkup(<NymView user={{ name: 'alice' }} isMe={false} setEditting={() => {}} />)
  expect(html).toContain('<h1 class="username" style="font-family:inherit;font-weight:bold;color:inherit">@alice</h1>')
})

function usernameRule (selector) {
  const declarations = {}
  const file = path.join(process.cwd(), 'components/user-header.module.css')
  postcss.parse(fs.readFileSync(file, 'utf8')).walkRules(rule => {
    if (!rule.selectors.includes(selector)) return
    rule.walkDecls(decl => { declarations[decl.prop] = decl.value })
  })
  return declarations
}

test('the profile name H1 keeps the nym typography instead of heading styles', () => {
  // reboot gives every h1 a bottom margin; the nym's own rule must cancel it
  expect(usernameRule('.username')).toMatchObject({
    'font-weight': 'bold', 'font-size': '150%', 'line-height': '1.25rem', margin: '0'
  })
  // the H1's font-family, weight and color are pinned inline on the <h1>
  // (previous test), so neither reboot (weight 500) nor the theme's
  // `.stealth-rebrand h1` rule — in any stylesheet order — can override them
})

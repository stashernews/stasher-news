/* eslint-env jest */
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import Seo, { SeoSearch } from '@/components/seo'
import {
  SITE_HOME_TITLE,
  SITE_DESCRIPTION,
  SITE_URL,
  TRANSPARENCY_TITLE,
  TRANSPARENCY_DESCRIPTION
} from '@/lib/seo'

let lastSeo
jest.mock('next-seo', () => ({
  NextSeo: props => {
    lastSeo = props
    return null
  }
}))

let mockRouter = { asPath: '/', query: {}, pathname: '/' }
jest.mock('next/router', () => ({ useRouter: () => mockRouter }))

let mockBranding = null
jest.mock('../../components/territory-branding', () => ({ useBranding: () => mockBranding }))

const schemasFrom = html => [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)]
  .map(match => JSON.parse(match[1]))

const baseItem = {
  id: 123,
  title: 'Post title',
  text: 'Body',
  excerpt: 'Teaser',
  createdAt: '2026-12-01T10:00:00.000Z',
  updatedAt: '2026-12-02T10:00:00.000Z',
  addendumUpdatedAt: null,
  user: { name: 'alice' },
  ncomments: 2,
  boost: 0,
  piconeros: '0',
  status: 'ACTIVE',
  feeStatus: 'FEE_NOT_REQUIRED',
  bountyPiconeros: 0n,
  bountyStatus: 'UNFUNDED',
  deletedAt: null,
  bio: false,
  isJob: false,
  parentId: null
}

beforeEach(() => {
  lastSeo = null
  mockRouter = { asPath: '/', query: {}, pathname: '/' }
  mockBranding = null
})

test('homepage emits approved title, description, canonical and WebSite JSON-LD', () => {
  const html = renderToStaticMarkup(<Seo />)
  expect(lastSeo.title).toBe(SITE_HOME_TITLE)
  expect(lastSeo.description).toBe(SITE_DESCRIPTION)
  expect(lastSeo.canonical).toBe(`${SITE_URL}/`)
  expect(lastSeo.openGraph.url).toBe(lastSeo.canonical)
  expect(lastSeo.title).not.toContain('\u{1F434}')
  const schemas = schemasFrom(html)
  expect(schemas).toHaveLength(1)
  expect(schemas[0]['@type']).toBe('WebSite')
  expect(schemas[0].potentialAction.target.urlTemplate).toBe(`${SITE_URL}/search?q={search_term_string}`)
})

test('post pages emit canonical, OG URL, DiscussionForumPosting and safe JSON-LD', () => {
  mockRouter = { asPath: '/items/123?view=answers', query: {}, pathname: '/items/[id]' }
  const item = { ...baseItem, title: 'Post </script><script>alert(1)</script>' }
  const html = renderToStaticMarkup(<Seo item={item} />)
  expect(lastSeo.title).toBe('Post </script><script>alert(1)</script> \\ Stasher News')
  expect(lastSeo.canonical).toBe(`${SITE_URL}/items/123`)
  expect(lastSeo.openGraph.url).toBe(lastSeo.canonical)
  expect((html.match(/<script/g) || []).length).toBe(1)
  const schemas = schemasFrom(html)
  expect(schemas.map(s => s['@type'])).toEqual(['DiscussionForumPosting'])
  expect(schemas[0].headline).toBe(item.title)
})

test('page title and description props override defaults', () => {
  mockRouter = { asPath: '/transparency?x=1', query: {}, pathname: '/transparency' }
  renderToStaticMarkup(
    <Seo title={TRANSPARENCY_TITLE} description={TRANSPARENCY_DESCRIPTION} />
  )
  expect(lastSeo.title).toBe('Rewards Wallet Transparency \\ Stasher News')
  expect(lastSeo.description).toBe(TRANSPARENCY_DESCRIPTION)
  expect(lastSeo.canonical).toBe(`${SITE_URL}/transparency`)
})

test('custom-domain branding controls title, description, canonical and schema origin', () => {
  mockBranding = {
    title: 'Monero Turf',
    tagline: 'Private Monero talk',
    origin: 'https://turf.example',
    subName: 'monero'
  }
  const html = renderToStaticMarkup(<Seo />)
  expect(lastSeo.title).toBe('Monero Turf')
  expect(lastSeo.description).toBe('Private Monero talk')
  expect(lastSeo.canonical).toBe('https://turf.example/')
  expect(lastSeo.openGraph.url).toBe('https://turf.example/')
  expect(schemasFrom(html)[0].url).toBe('https://turf.example/')
  // isPartOf is a DiscussionForumPosting field, so check it on a post render
  mockRouter = { asPath: '/items/123', query: {}, pathname: '/items/[id]' }
  const postSchemas = schemasFrom(renderToStaticMarkup(<Seo item={baseItem} />))
  expect(postSchemas.map(s => s['@type'])).toEqual(['DiscussionForumPosting'])
  expect(postSchemas[0].url).toBe('https://turf.example/items/123')
  expect(postSchemas[0].isPartOf.url).toBe('https://turf.example/')
})

test('SeoSearch uses the title template and canonicalizes away query parameters', () => {
  mockRouter = { asPath: '/search?q=monero&sort=new', query: { q: 'monero' }, pathname: '/search' }
  renderToStaticMarkup(<SeoSearch sub={null} />)
  expect(lastSeo.title).toBe('monero \\ Stasher News')
  expect(lastSeo.description).toBe('Stasher News search: monero')
  expect(lastSeo.canonical).toBe(`${SITE_URL}/search`)
  expect(lastSeo.openGraph.url).toBe(lastSeo.canonical)
})

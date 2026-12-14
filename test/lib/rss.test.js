/* eslint-env jest */
import rss, { generateRssFeed } from '@/lib/rss'
import { SITE_TAGLINE } from '@/lib/seo'

let mockBranding
// `@/` aliases resolve in import statements (rewritten at transform time) but
// not in jest.mock() strings, so mock specifiers here are relative paths.
// The stub client answers the items query with an empty feed: these tests pin
// the channel copy, not the query results.
jest.mock('../../api/ssrApollo', () => ({
  __esModule: true,
  default: async () => ({ query: async () => ({ data: { items: { items: [] } } }) })
}))
jest.mock('../../lib/domains', () => ({ getDomainBranding: async () => mockBranding }))

// saxes is a strict, conforming XML processor, already installed as jsdom's
// dependency: a feed it rejects is a feed subscribers cannot read. saxes 6
// (what jsdom 30 ships) exports the class, not the old `parser()` factory.
const { SaxesParser } = require('saxes')

const parse = (xml) => new Promise((resolve, reject) => {
  const p = new SaxesParser()
  p.on('error', reject)
  p.write(xml).close()
  resolve()
})

const item = (overrides) => ({
  id: 1, title: 'a post', createdAt: new Date('2026-11-30T00:00:00Z'), subNames: [], user: { name: 'alice' }, ...overrides
})
const feed = (items) => generateRssFeed(items, {
  site: { url: 'https://stasher.news', title: 'stasher news', subtitle: 'digital cash content curation', domainSubName: null }
})

test.each(['\u0001', '\u0008', '\u000B', '\u000C', '\u001F', '\uFFFE', '\uFFFF'])('a title holding U+%s cannot make the feed unreadable', async (control) => {
  const xml = feed([item({ title: `hello${control}world` })])
  await expect(parse(xml)).resolves.toBeUndefined()
  expect(xml).not.toContain(control)
})

test('a lone surrogate is replaced, not copied', async () => {
  const xml = feed([item({ title: 'hello\uD800world' })])
  await expect(parse(xml)).resolves.toBeUndefined()
  expect(xml).toContain('hello\uFFFDworld')
})

test('a job title with a control character in company or location is safe too', async () => {
  await expect(parse(feed([item({ isJob: true, company: 'Ac\u000Bme', location: 'ber\u0001lin' })]))).resolves.toBeUndefined()
})

test('markup is still escaped and an astral character survives', async () => {
  const xml = feed([item({ title: 'a <b> & "c" \u{1F600}' })])
  await expect(parse(xml)).resolves.toBeUndefined()
  expect(xml).toContain('a &lt;b&gt; &amp; &quot;c&quot; \u{1F600}')
})

test('the author name is escaped too', async () => {
  const xml = feed([item({ user: { name: 'a <b> & "c"' } })])
  await expect(parse(xml)).resolves.toBeUndefined()
  expect(xml).toContain('<atom:name>a &lt;b&gt; &amp; &quot;c&quot;</atom:name>')
})

// channel copy: the default subtitle is SITE_TAGLINE and custom-domain
// branding still overrides it. With an empty items list the channel's
// <description> is the only one in the document, so it can be matched out
// and compared exactly.
const branding = { title: 'Monero Turf', tagline: 'Private Monero talk', subName: 'monero' }

const channelDescription = (xml) => xml.match(/<description>([\s\S]*?)<\/description>/)[1]

const callRss = async (req) => {
  let xml = ''
  const res = { setHeader () {}, write (c) { xml += c }, end () {} }
  await rss('query { items { items { id } } }')({ req, res, query: {} })
  return xml
}

beforeEach(() => { mockBranding = null })

test('the main-site channel description is SITE_TAGLINE', async () => {
  const xml = await callRss({ headers: { host: 'stasher.news' } })

  expect(channelDescription(xml)).toBe(SITE_TAGLINE)
})

test('custom-domain branding tagline still overrides the channel description', async () => {
  mockBranding = branding
  const xml = await callRss({ headers: { host: 'turf.example', 'x-forwarded-proto': 'https' } })

  expect(channelDescription(xml)).toBe(branding.tagline)
  expect(channelDescription(xml)).not.toBe(SITE_TAGLINE)
})

/* eslint-env jest */
import { generateRssFeed } from '@/lib/rss'

jest.mock('../../api/ssrApollo', () => ({ __esModule: true, default: () => ({}) }))
jest.mock('../../lib/domains', () => ({ getDomainBranding: async () => null }))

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

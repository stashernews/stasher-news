/* eslint-env jest */
import fs from 'node:fs'
import path from 'node:path'
import { SITE_URL } from '@/lib/seo'
import { FUNDED_BOUNTY_STATUSES } from '@/lib/item-visibility'
import { NEVER_SEEN_FEE_PAY_IN_TYPES } from '@/lib/territoryVisibility'
import {
  SITEMAP_CACHE_TTL_MS,
  SITEMAP_STATIC_PATHS,
  buildSitemapEntries,
  renderSitemapXml,
  getSitemapXml,
  resetSitemapCache
} from '@/lib/sitemap'

const makeModels = ({ subs = [], posts = [] } = {}) => ({
  sub: { findMany: jest.fn(async () => subs) },
  item: { findMany: jest.fn(async () => posts) }
})

beforeEach(() => resetSitemapCache())

test('robots.txt is served with crawl rules and a sitemap reference', () => {
  const text = fs.readFileSync(path.join(process.cwd(), 'public/robots.txt'), 'utf8')
  expect(text).toContain('User-agent: *')
  expect(text).toContain('Allow: /')
  for (const p of ['/api/', '/admin', '/settings', '/notifications', '/login', '/signup', '/gate']) {
    expect(text).toContain(`Disallow: ${p}`)
  }
  expect(text).toContain('Sitemap: https://stasher.news/sitemap.xml')
})

test('static paths include key pages in order', () => {
  expect(SITEMAP_STATIC_PATHS).toEqual([
    '/', '/rewards', '/transparency', '/rewards/creators',
    '/faq', '/guide', '/privacy', '/tos', '/copyright', '/changes'
  ])
})

test('sitemap entries include public static pages, turfs and posts while skipping alias ids and empty titles', async () => {
  const models = makeModels({
    subs: [
      { name: 'monero', updatedAt: '2026-12-01T00:00:00.000Z' },
      { name: 'a&b', updatedAt: '2026-12-02T00:00:00.000Z' }
    ],
    posts: [
      { id: 10, title: 'A post', updatedAt: '2026-12-03T00:00:00.000Z', addendumUpdatedAt: null },
      { id: 349, title: 'FAQ', updatedAt: '2026-12-03T00:00:00.000Z', addendumUpdatedAt: null },
      { id: 11, title: '  ', updatedAt: '2026-12-03T00:00:00.000Z', addendumUpdatedAt: null }
    ]
  })
  const entries = await buildSitemapEntries(models, { siteUrl: 'https://stasher.news' })
  expect(entries.slice(0, SITEMAP_STATIC_PATHS.length).map(e => e.loc)).toEqual(
    SITEMAP_STATIC_PATHS.map(p => `https://stasher.news${p}`)
  )
  expect(entries).toContainEqual({ loc: 'https://stasher.news/~monero', lastmod: '2026-12-01T00:00:00.000Z' })
  expect(entries).toContainEqual({ loc: 'https://stasher.news/~a&b', lastmod: '2026-12-02T00:00:00.000Z' })
  expect(entries).toContainEqual({ loc: 'https://stasher.news/items/10', lastmod: '2026-12-03T00:00:00.000Z' })
  expect(entries.filter(e => e.loc === 'https://stasher.news/faq')).toHaveLength(1)
  expect(entries.some(e => e.loc.includes('/items/349'))).toBe(false)
  expect(entries.some(e => e.loc.includes('/items/11'))).toBe(false)
})

test('renderSitemapXml escapes values and emits valid lastmod entries', () => {
  const xml = renderSitemapXml([
    { loc: 'https://stasher.news/~a&b' },
    { loc: 'https://stasher.news/items/10', lastmod: '2026-12-03T00:00:00.000Z' }
  ])
  expect(xml).toContain('<?xml version="1.0" encoding="UTF-8"?>')
  expect(xml).toContain('<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">')
  expect(xml).toContain('<loc>https://stasher.news/~a&amp;b</loc>')
  expect(xml).toContain('<lastmod>2026-12-03T00:00:00.000Z</lastmod>')
})

test('getSitemapXml caches for one hour and shares concurrent loads', async () => {
  const models = makeModels({ posts: [{ id: 10, title: 'A', updatedAt: '2026-12-03T00:00:00.000Z' }] })
  const [a, b] = await Promise.all([
    getSitemapXml({ models, now: 0 }),
    getSitemapXml({ models, now: 0 })
  ])
  expect(a).toBe(b)
  expect(models.item.findMany).toHaveBeenCalledTimes(1)

  await getSitemapXml({ models, now: SITEMAP_CACHE_TTL_MS - 1 })
  expect(models.item.findMany).toHaveBeenCalledTimes(1)

  await getSitemapXml({ models, now: SITEMAP_CACHE_TTL_MS })
  expect(models.item.findMany).toHaveBeenCalledTimes(2)
})

test('issues exactly the public-visibility queries: filters, minimal columns and a stable order', async () => {
  const models = makeModels()
  await buildSitemapEntries(models)
  expect(models.sub.findMany).toHaveBeenCalledWith({
    where: {
      status: { not: 'STOPPED' },
      nsfw: false,
      NOT: { name: { startsWith: '_p4downvote_' } },
      OR: [
        { billingStatus: { not: 'PENDING_FEE' } },
        { billingPayInId: null },
        { billingPayIn: { is: { payInType: { notIn: NEVER_SEEN_FEE_PAY_IN_TYPES } } } }
      ]
    },
    // whole-table reads, so only the columns the sitemap needs
    select: { name: true, updatedAt: true },
    orderBy: { name: 'asc' }
  })
  expect(models.item.findMany).toHaveBeenCalledWith({
    where: {
      parentId: null,
      bio: false,
      deletedAt: null,
      status: { not: 'STOPPED' },
      feeStatus: { not: 'PENDING_FEE' },
      title: { not: null },
      AND: [{ OR: [{ bountyPiconeros: 0n }, { bountyStatus: { in: FUNDED_BOUNTY_STATUSES } }] }]
    },
    select: { id: true, title: true, updatedAt: true, addendumUpdatedAt: true },
    orderBy: { id: 'asc' }
  })
})

test('entries carry lastmod only for a valid date, preferring an addendum date', async () => {
  const models = makeModels({
    subs: [{ name: 'monero', updatedAt: 'not a date' }],
    posts: [
      { id: 10, title: 'A', updatedAt: new Date('2026-12-03T00:00:00.000Z'), addendumUpdatedAt: '2026-12-04T00:00:00.000Z' },
      { id: 12, title: 'B', updatedAt: null, addendumUpdatedAt: null }
    ]
  })
  const entries = await buildSitemapEntries(models, { siteUrl: 'https://stasher.news' })
  expect(entries).toContainEqual({ loc: 'https://stasher.news/~monero' })
  expect(entries).toContainEqual({ loc: 'https://stasher.news/items/10', lastmod: '2026-12-04T00:00:00.000Z' })
  expect(entries).toContainEqual({ loc: 'https://stasher.news/items/12' })
})

test('entry URLs strip a trailing slash from siteUrl', async () => {
  const models = makeModels({ subs: [{ name: 'monero', updatedAt: null }] })
  const entries = await buildSitemapEntries(models, { siteUrl: 'https://stasher.news/' })
  expect(entries.map(e => e.loc)).toContain('https://stasher.news/~monero')
  expect(entries.every(e => e.loc.startsWith('https://stasher.news/'))).toBe(true)
})

test('a failed build reaches every concurrent caller and is retried on the next request', async () => {
  const models = makeModels()
  models.item.findMany.mockRejectedValueOnce(new Error('database unavailable'))

  const settled = await Promise.allSettled([
    getSitemapXml({ models, now: 0 }),
    getSitemapXml({ models, now: 0 })
  ])
  expect(settled.map(r => r.status)).toEqual(['rejected', 'rejected'])
  expect(settled[0].reason.message).toBe('database unavailable')
  expect(models.item.findMany).toHaveBeenCalledTimes(1)

  const xml = await getSitemapXml({ models, now: 0 })
  expect(xml).toContain('<urlset')
  expect(models.item.findMany).toHaveBeenCalledTimes(2)
})

test('the served XML is a complete sitemap document: declaration, urlset and closed url entries', async () => {
  const models = makeModels({
    subs: [{ name: 'a&b', updatedAt: '2026-12-02T00:00:00.000Z' }],
    posts: [{ id: 10, title: 'A', updatedAt: '2026-12-03T00:00:00.000Z' }]
  })
  const xml = await getSitemapXml({ models, now: 0 })
  const staticUrls = SITEMAP_STATIC_PATHS.map(p => `  <url>\n    <loc>${SITE_URL}${p}</loc>\n  </url>`)
  expect(xml).toBe([
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
    ...staticUrls,
    `  <url>\n    <loc>${SITE_URL}/~a&amp;b</loc>\n    <lastmod>2026-12-02T00:00:00.000Z</lastmod>\n  </url>`,
    `  <url>\n    <loc>${SITE_URL}/items/10</loc>\n    <lastmod>2026-12-03T00:00:00.000Z</lastmod>\n  </url>`,
    '</urlset>',
    ''
  ].join('\n'))
})

test('renderSitemapXml writes lastmod as an ISO string and omits an invalid one', () => {
  const xml = renderSitemapXml([
    { loc: 'https://stasher.news/~a', lastmod: new Date('2026-12-03T00:00:00.000Z') },
    { loc: 'https://stasher.news/~b', lastmod: 'not a date' }
  ])
  expect(xml).toContain('<loc>https://stasher.news/~a</loc>\n    <lastmod>2026-12-03T00:00:00.000Z</lastmod>')
  expect(xml).toContain('<loc>https://stasher.news/~b</loc>\n  </url>')
})

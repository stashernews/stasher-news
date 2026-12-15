import { SITE_URL, ITEM_ALIAS_PATHS, canonicalItemPath } from '@/lib/seo'
import { FUNDED_BOUNTY_STATUSES } from '@/lib/item-visibility'
import { NEVER_SEEN_FEE_PAY_IN_TYPES } from '@/lib/territoryVisibility'

// Live sitemap.xml. The Prisma models are injected into every call, so this
// module never touches a database at import or build time: the query runs only
// when the /sitemap.xml route handles a request. URLs follow the canonical
// rules in lib/seo.js so the sitemap agrees with the page canonicals.

export const SITEMAP_CACHE_TTL_MS = 60 * 60 * 1000

// Key pages, listed before turfs and posts. The documentation aliases are
// static entries here, so their item ids are skipped in the post results.
export const SITEMAP_STATIC_PATHS = Object.freeze([
  '/', '/rewards', '/transparency', '/rewards/creators',
  '/faq', '/guide', '/privacy', '/tos', '/copyright', '/changes'
])

// Match anonymous activeSubs: exclude archived turfs, NSFW turfs, downvote
// ledgers, and turfs whose creation fee is still pending. Renewal and update
// fees in grace stay visible.
const TURF_WHERE = {
  status: { not: 'STOPPED' },
  nsfw: false,
  NOT: { name: { startsWith: '_p4downvote_' } },
  OR: [
    { billingStatus: { not: 'PENDING_FEE' } },
    { billingPayInId: null },
    { billingPayIn: { is: { payInType: { notIn: NEVER_SEEN_FEE_PAY_IN_TYPES } } } }
  ]
}

// Public top-level posts: not comments, bios, deleted, stopped, waiting for
// their fee, or unfunded bounties. Blank titles cannot be expressed as a
// Prisma filter, so they are skipped after the query.
const POST_WHERE = {
  parentId: null,
  bio: false,
  deletedAt: null,
  status: { not: 'STOPPED' },
  feeStatus: { not: 'PENDING_FEE' },
  title: { not: null },
  AND: [{ OR: [{ bountyPiconeros: 0n }, { bountyStatus: { in: FUNDED_BOUNTY_STATUSES } }] }]
}

// ISO string for a date-ish value, undefined for falsy or invalid input.
function isoDate (value) {
  if (!value) return undefined
  const date = new Date(value)
  if (isNaN(date.getTime())) return undefined
  return date.toISOString()
}

// { loc, lastmod }, with lastmod only when a valid date exists.
function entry (loc, lastmod) {
  const date = isoDate(lastmod)
  return date === undefined ? { loc } : { loc, lastmod: date }
}

export async function buildSitemapEntries (models, { siteUrl = SITE_URL } = {}) {
  const base = siteUrl.replace(/\/+$/, '')

  const [subs, posts] = await Promise.all([
    models.sub.findMany({
      where: TURF_WHERE,
      select: { name: true, updatedAt: true },
      orderBy: { name: 'asc' }
    }),
    models.item.findMany({
      where: POST_WHERE,
      select: { id: true, title: true, updatedAt: true, addendumUpdatedAt: true },
      orderBy: { id: 'asc' }
    })
  ])

  return [
    ...SITEMAP_STATIC_PATHS.map(path => ({ loc: `${base}${path}` })),
    ...subs.map(sub => entry(`${base}/~${sub.name}`, sub.updatedAt)),
    ...posts
      .filter(post => post.title?.trim() && !ITEM_ALIAS_PATHS[String(post.id)])
      .map(post => entry(`${base}${canonicalItemPath(post.id)}`, post.addendumUpdatedAt || post.updatedAt))
  ]
}

// Escapes the five characters XML needs escaped inside text content.
function escapeXml (value) {
  return String(value).replace(/[<>&'"]/g, c => {
    switch (c) {
      case '<': return '&lt;'
      case '>': return '&gt;'
      case '&': return '&amp;'
      case '\'': return '&apos;'
      case '"': return '&quot;'
    }
  })
}

export function renderSitemapXml (entries) {
  const urls = entries.map(({ loc, lastmod }) => {
    const lines = ['  <url>', `    <loc>${escapeXml(loc)}</loc>`]
    // entries normally carry ISO strings already; a Date or junk still yields
    // a valid W3C date or none, never a protocol-invalid lastmod
    const date = isoDate(lastmod)
    if (date !== undefined) lines.push(`    <lastmod>${escapeXml(date)}</lastmod>`)
    lines.push('  </url>')
    return lines.join('\n')
  })

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
    ...urls,
    '</urlset>',
    ''
  ].join('\n')
}

// One build per hour per server process: the rendered XML and the in-flight
// build shared by requests that arrive while it is running.
let cacheEntry = null
let inFlight = null

export async function getSitemapXml ({ models, now = Date.now() } = {}) {
  if (cacheEntry && now < cacheEntry.expiresAt) {
    return cacheEntry.xml
  }
  if (inFlight) {
    return inFlight
  }

  const build = (async () => {
    const xml = renderSitemapXml(await buildSitemapEntries(models))
    cacheEntry = { xml, expiresAt: now + SITEMAP_CACHE_TTL_MS }
    return xml
  })()
  inFlight = build

  try {
    return await build
  } finally {
    // only the caller that started this build clears it, never a newer one
    if (inFlight === build) inFlight = null
  }
}

export function resetSitemapCache () {
  cacheEntry = null
  inFlight = null
}

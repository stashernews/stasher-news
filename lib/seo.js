import removeMd from 'remove-markdown'
import { numWithUnits, piconerosToMXmr } from '@/lib/format'
import { FUNDED_BOUNTY_STATUSES } from '@/lib/item-visibility'

// Central source of truth for SEO copy, title templates, canonical URLs, and
// metadata resolution. Authored copy contains no em dashes (U+2014);
// user-generated item titles and text pass through unchanged.
// See lib/rebrand-copy.js for the same rule elsewhere in the app.

export const SITE_NAME = 'Stasher News'
export const SITE_URL = (process.env.NEXT_PUBLIC_URL || 'https://stasher.news').replace(/\/+$/, '')
export const SITE_TAGLINE = 'Put your Monero where your mouth is.'
export const SITE_TAGLINE_TITLE = 'Put your Monero where your mouth is'
export const SITE_DESCRIPTION = 'Put your Monero where your mouth is. A peer-to-peer, privacy-focused forum for ideas. Post, tip, and back what matters with Monero.'
export const SITE_HOME_TITLE = 'Stasher News \\ Put your Monero where your mouth is'
export const REWARDS_TITLE = 'Rewards'
export const REWARDS_DESCRIPTION = 'How Stasher News rewards work: weekly Monero payouts to curators, funded by tips, posting fees, and turf fees. See the next distribution and budget.'
export const TRANSPARENCY_TITLE = 'Rewards Wallet Transparency'
export const TRANSPARENCY_DESCRIPTION = 'Stasher News rewards wallet transparency: the public Monero address, view key, income mix, and every payout with its on-chain transaction.'
export const CREATOR_REWARDS_TITLE = 'Creator Rewards Archive'
export const CREATOR_REWARDS_DESCRIPTION = 'Posts whose authors were awarded a Stasher News creator reward, newest week first. Learn how creator rewards work.'

// Rewritten documentation item ids whose alias path is canonical. Sitemap,
// canonicals, and structured data all point at the alias, never /items/<id>.
export const ITEM_ALIAS_PATHS = Object.freeze({
  349: '/faq',
  81862: '/guide',
  338369: '/privacy',
  338393: '/tos',
  338453: '/copyright',
  78763: '/changes'
})

// /items/<id> -> alias path, derived from ITEM_ALIAS_PATHS.
const ALIAS_PATH_BY_ITEM_PATH = Object.fromEntries(
  Object.entries(ITEM_ALIAS_PATHS).map(([id, alias]) => [`/items/${id}`, alias])
)

// Inner pages: `${pageTitle} \ ${siteName}`. A falsy page title (the homepage)
// falls back to the site name alone.
export function formatPageTitle (pageTitle, siteName = SITE_NAME) {
  if (!pageTitle) return siteName
  return `${pageTitle} \\ ${siteName}`
}

// Canonical path: strip the query and hash, ensure a leading slash, remove
// trailing slashes except for the root, then rewrite documentation aliases.
export function getCanonicalPath (asPath = '/') {
  let path = String(asPath || '/').split('?')[0].split('#')[0]
  if (!path.startsWith('/')) path = `/${path}`
  if (path.length > 1) path = path.replace(/\/+$/, '') || '/'
  return ALIAS_PATH_BY_ITEM_PATH[path] || path
}

// The canonical path for an item: its alias when it is a rewritten
// documentation page, otherwise /items/<id>. The own-property check keeps
// ids like 'constructor' or '__proto__' from resolving through
// Object.prototype.
export function canonicalItemPath (id) {
  const key = String(id)
  return Object.hasOwn(ITEM_ALIAS_PATHS, key) ? ITEM_ALIAS_PATHS[key] : `/items/${id}`
}

// Join the origin with the canonical path (query and hash stripped).
export function buildCanonicalUrl (asPath, origin = SITE_URL) {
  return `${origin.replace(/\/+$/, '')}${getCanonicalPath(asPath)}`
}

// Resolves the site-name/default-description/origin triple: on a custom domain
// those come from the territory branding, otherwise the SN defaults.
export function resolveSiteSeo (branding = null) {
  return {
    siteName: branding?.title || SITE_NAME,
    defaultDescription: branding?.tagline || SITE_DESCRIPTION,
    origin: (branding?.origin || SITE_URL).replace(/\/+$/, '')
  }
}

// item description: the item text stripped of markdown and collapsed to one
// line, or the tip summary when there is no text; then the comment/boost
// suffix with the closing bracket (moved over from components/seo.js).
function itemDescription (item) {
  let desc
  // at least for now subs (ie the only one is jobs) will always have text
  if (item.text) {
    desc = removeMd(item.text)
    if (desc) {
      desc = desc.replace(/\s+/g, ' ')
    }
  } else {
    desc = `@${item.user.name} stashed ${piconerosToMXmr(BigInt(item.piconeros))} ${item.url ? `posting ${item.url}` : 'with this discussion'}`
  }
  if (item.ncomments) {
    desc += ` [${numWithUnits(item.ncomments, { unitSingular: 'comment', unitPlural: 'comments' })}`
    if (item.boost) {
      desc += `, ${item.boost} boost`
    }
    desc += ']'
  } else if (item.boost) {
    desc += ` [${item.boost} boost]`
  }
  return desc
}

// user summary description (moved over from components/seo.js).
function userDescription (user) {
  return `@${user.name} has [${user.optional?.stacked ? `${piconerosToMXmr(BigInt(user.optional.stacked))} stashed,` : ''}${numWithUnits(user.nitems, { unitSingular: 'item', unitPlural: 'items' })}]`
}

// Resolves { title, description, canonical, origin, siteName, path } for a
// page. Priority: explicit page overrides, then item/profile titles and
// item/user descriptions, then the homepage defaults, then the path fallback.
export function resolveSeo ({ asPath = '/', branding = null, item = null, user = null, title: pageTitle, description, sub } = {}) {
  const { siteName, defaultDescription, origin } = resolveSiteSeo(branding)
  const path = getCanonicalPath(asPath)
  const snStr = `${siteName}${!branding && sub ? ` ~${sub}` : ''}`

  let title
  let desc

  if (pageTitle) {
    title = formatPageTitle(pageTitle, siteName)
  } else if (item) {
    if (item.title) {
      title = formatPageTitle(item.title, snStr)
    } else if (item.root?.title) {
      title = `reply on: ${item.root.title} \\ ${snStr}`
    }
  } else if (user) {
    title = formatPageTitle(`@${user.name}`, siteName)
  }

  if (!title) {
    // brand-first homepage title on the main site, the branding title alone
    // on a custom domain, and the path-derived page title elsewhere
    title = path === '/' ? (branding ? siteName : SITE_HOME_TITLE) : formatPageTitle(path.slice(1), siteName)
  }

  if (description) {
    desc = description
  } else if (item) {
    desc = itemDescription(item)
  } else if (user) {
    desc = userDescription(user)
  } else {
    desc = defaultDescription
  }

  return { title, description: desc, canonical: `${origin}${path}`, origin, siteName, path }
}

// JSON-LD serialization: escape characters that can break out of a
// <script> tag or act as JavaScript line terminators inside the literal.
// JSON.stringify returns undefined for undefined input, so fall back to
// the literal null (valid JSON-LD, no payload).
export function serializeJsonLd (data) {
  return (JSON.stringify(data) ?? 'null')
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029')
}

// A post qualifies for DiscussionForumPosting structured data only when it is
// a top-level, public, non-deleted discussion with a title. Funded bounties
// (or no bounty) pass; a bounty left unfunded does not.
function isPublicPost (item) {
  if (!item || item.parentId || item.bio || item.isJob) return false
  if (!item.title || item.deletedAt) return false
  if (item.status === 'STOPPED') return false
  if (item.feeStatus === 'PENDING_FEE') return false
  if (Number(item.bountyPiconeros || 0) > 0 && !FUNDED_BOUNTY_STATUSES.includes(item.bountyStatus)) return false
  return true
}

// ISO string for a date-ish value, undefined for falsy or invalid input.
function isoDate (value) {
  if (!value) return undefined
  const date = new Date(value)
  if (isNaN(date.getTime())) return undefined
  return date.toISOString()
}

export function buildWebSiteSchema ({ origin = SITE_URL, siteName = SITE_NAME } = {}) {
  const base = origin.replace(/\/+$/, '')
  return {
    '@context': 'https://schema.org',
    '@type': 'WebSite',
    name: siteName,
    url: `${base}/`,
    potentialAction: {
      '@type': 'SearchAction',
      target: {
        '@type': 'EntryPoint',
        urlTemplate: `${base}/search?q={search_term_string}`
      },
      'query-input': 'required name=search_term_string'
    }
  }
}

export function buildDiscussionForumPostingSchema ({ item, origin = SITE_URL, siteName = SITE_NAME } = {}) {
  if (!isPublicPost(item)) return null
  const base = origin.replace(/\/+$/, '')
  const url = `${base}${canonicalItemPath(item.id)}`
  const datePublished = isoDate(item.createdAt)
  const dateModified = isoDate(item.addendumUpdatedAt || item.updatedAt || item.createdAt)
  const author = { '@type': 'Person', name: item.user?.name || 'Anonymous' }
  if (item.user?.name) author.url = `${base}/${item.user.name}`

  const schema = {
    '@context': 'https://schema.org',
    '@type': 'DiscussionForumPosting',
    headline: item.title,
    url,
    mainEntityOfPage: url,
    ...(datePublished !== undefined && { datePublished }),
    ...(dateModified !== undefined && { dateModified }),
    author,
    isPartOf: {
      '@type': 'WebSite',
      name: siteName,
      url: `${base}/`
    }
  }
  if (item.excerpt) schema.text = item.excerpt
  if (Number.isFinite(item.ncomments)) {
    schema.interactionStatistic = {
      '@type': 'InteractionCounter',
      interactionType: { '@type': 'CommentAction' },
      userInteractionCount: item.ncomments
    }
  }
  return schema
}

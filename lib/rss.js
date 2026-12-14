import getSSRApolloClient from '@/api/ssrApollo'
import { getDomainBranding } from '@/lib/domains'
import { getRequestOrigin } from '@/lib/safe-url'
import { SITE_TAGLINE } from '@/lib/seo'

const SITE_URL = 'https://stasher.news'
const SITE_TITLE = 'stasher news'
const SITE_SUBTITLE = SITE_TAGLINE

// XML 1.0 cannot represent most C0 controls, the noncharacters U+FFFE and
// U+FFFF or a lone surrogate, and a strict parser rejects the whole document
// over one of them. Drop them before escaping.
// eslint-disable-next-line no-control-regex
const NOT_XML_CHAR = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g

function escapeXml (unsafe) {
  return String(unsafe ?? '').toWellFormed().replace(NOT_XML_CHAR, '').replace(/[<>&'"]/g, function (c) {
    switch (c) {
      case '<': return '&lt;'
      case '>': return '&gt;'
      case '&': return '&amp;'
      case '\'': return '&apos;'
      case '"': return '&quot;'
    }
  })
}

const generateRssItem = (item, { url, domainSubName }) => {
  const guid = `${url}/items/${item.id}`
  const link = item.url || guid
  let title = item.title
  if (item.isJob) {
    title = item.title + ' \\ ' + item.company + ' \\ ' + `${item.location || ''}${item.location && item.remote ? ' or ' : ''}${item.remote ? 'Remote' : ''}`
  }

  // a custom domain only hosts its bound sub. cross-posted subs live on the main site,
  // so their <category> links must point back there to stay valid.
  const category = item.subNames?.map(subName => {
    if (subName === domainSubName) {
      return `<category domain="${escapeXml(url)}">${subName}</category>`
    }
    return `<category domain="${escapeXml(SITE_URL)}/~${subName}">${subName}</category>`
  }).join('') ?? ''

  return `
    <item>
      <guid>${guid}</guid>
      <title>${escapeXml(title)}</title>
      <link>${escapeXml(link)}</link>
      <comments>${guid}</comments>
      <description><![CDATA[<a href="${guid}">Comments</a>]]></description>
      <pubDate>${new Date(item.createdAt).toUTCString()}</pubDate>
      ${category}
      <atom:author><atom:name>${escapeXml(item.user?.name)}</atom:name></atom:author>
    </item>
  `
}

export function generateRssFeed (items, { sub = null, site }) {
  const itemsList = items.map(item => generateRssItem(item, { url: site.url, domainSubName: site.domainSubName }))
  const link = `${site.url}${sub ? `/~${encodeURIComponent(sub)}` : ''}`

  return `<?xml version="1.0" encoding="UTF-8" ?>
    <rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">
      <channel>
        <title>${escapeXml(site.title)}${sub ? ` ~${escapeXml(sub)}` : ''}</title>
        <link>${escapeXml(link)}</link>
        <description>${escapeXml(site.subtitle)}</description>
        <language>en</language>
        <lastBuildDate>${new Date().toUTCString()}</lastBuildDate>
        <atom:link href="${escapeXml(site.url)}/rss" rel="self" type="application/rss+xml" />
        ${itemsList.join('')}
      </channel>
    </rss>
  `
}

export default function getGetRssServerSideProps (query, variables = null) {
  return async function ({ req, res, query: params }) {
    const emptyProps = { props: {} } // to avoid server side warnings
    const client = await getSSRApolloClient({ req, res })
    const { error, data: { items: { items } } } = await client.query({
      query, variables: { ...params, ...variables }
    })

    if (!items || error) return emptyProps

    const host = req?.headers?.host
    let branding = null
    if (host) {
      try {
        branding = await getDomainBranding(host)
      } catch (error) {
        console.error('[rss] error getting custom domain branding', error)
        branding = null
      }
    }

    const site = {
      url: (branding && getRequestOrigin(req)) ?? SITE_URL,
      title: branding?.title ?? SITE_TITLE,
      subtitle: branding?.tagline ?? SITE_SUBTITLE,
      domainSubName: branding?.subName ?? null
    }

    res.setHeader('Content-Type', 'text/xml; charset=utf-8')
    res.write(generateRssFeed(items, { sub: !branding ? params?.sub : null, site }))
    res.end()

    return emptyProps
  }
}

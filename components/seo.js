import { NextSeo } from 'next-seo'
import { useRouter } from 'next/router'
import { useBranding } from './territory-branding'
import {
  buildCanonicalUrl,
  buildDiscussionForumPostingSchema,
  buildWebSiteSchema,
  formatPageTitle,
  resolveSeo,
  resolveSiteSeo,
  serializeJsonLd
} from '@/lib/seo'

// Site-level SEO values for the active request: on a custom domain they come
// from the territory's branding, on stasher news they fall back to the SN
// defaults (see resolveSiteSeo in lib/seo.js).
function useSiteSeo () {
  const branding = useBranding()

  // territory branding doesn't carry a twitter handle, so suppress @site on custom domains
  const twitter = branding
    ? { cardType: 'summary_large_image' }
    : { site: 'stashernews', cardType: 'summary_large_image' }

  return { branding, twitter, ...resolveSiteSeo(branding) }
}

// capture service takes a path and navigates to it on the main domain (stasher.news)
// to support custom domains, we need to prepend the subname to the path
function capturePath ({ path, branding }) {
  if (!branding?.subName) return path

  if (path === '/') return `/~${branding.subName}`
  return `/~${branding.subName}${path}`
}

const OG_IMAGE_WIDTH = 1200
const OG_IMAGE_HEIGHT = 630
const OG_IMAGE_TYPE = 'image/png'

function captureImageMeta (url, alt) {
  return {
    image: {
      url,
      width: OG_IMAGE_WIDTH,
      height: OG_IMAGE_HEIGHT,
      type: OG_IMAGE_TYPE,
      alt
    },
    twitterMetas: [
      { name: 'twitter:image', content: url },
      { name: 'twitter:image:alt', content: alt }
    ]
  }
}

export function SeoSearch ({ sub }) {
  const router = useRouter()
  const { branding, siteName, origin, twitter } = useSiteSeo()
  const imagePath = capturePath({ path: router.asPath, branding })

  const subStr = !branding && sub ? ` ~${sub}` : ''
  const query = router.query.q || ''
  const title = formatPageTitle(query || 'search', `${siteName}${subStr}`)
  const desc = `${siteName} search: ${query}`
  // search variants (sort, filters) all collapse to /search
  const canonical = buildCanonicalUrl(router.asPath, origin)
  const { image, twitterMetas } = captureImageMeta('https://capture.stasher.news' + imagePath, title)

  return (
    <NextSeo
      title={title}
      description={desc}
      canonical={canonical}
      openGraph={{
        title,
        description: desc,
        url: canonical,
        images: [image],
        site_name: siteName
      }}
      twitter={twitter}
      additionalMetaTags={twitterMetas}
    />
  )
}

// maps the resolved page metadata (resolveSeo in lib/seo.js) onto NextSeo and
// renders the page's structured data inline, so it is present in the server
// HTML: WebSite + SearchAction on the homepage, DiscussionForumPosting on
// public top-level posts (the builder returns null for anything else).
export default function Seo ({ sub, item, user, title, description }) {
  const router = useRouter()
  const { branding, twitter } = useSiteSeo()

  // the capture image keeps using the raw path without its query, as before;
  // the canonical URL comes from resolveSeo, which also maps the documentation
  // aliases to their own paths
  const pathNoQuery = router.asPath.split('?')[0]
  const imagePath = capturePath({ path: pathNoQuery, branding })

  const { title: fullTitle, description: desc, canonical, origin, siteName, path } = resolveSeo({
    asPath: router.asPath, branding, item, user, title, description, sub
  })

  const schemas = []
  if (path === '/') {
    schemas.push(buildWebSiteSchema({ origin, siteName }))
  }
  const postSchema = buildDiscussionForumPostingSchema({ item, origin, siteName })
  if (postSchema) {
    schemas.push(postSchema)
  }

  const { image, twitterMetas } = captureImageMeta('https://capture.stasher.news' + imagePath, fullTitle)

  return (
    <>
      <NextSeo
        title={fullTitle}
        description={desc}
        canonical={canonical}
        openGraph={{
          title: fullTitle,
          description: desc,
          url: canonical,
          images: [image],
          site_name: siteName
        }}
        twitter={twitter}
        additionalMetaTags={twitterMetas}
      />
      {schemas.map(schema => (
        <script
          key={schema['@type']}
          type='application/ld+json'
          dangerouslySetInnerHTML={{ __html: serializeJsonLd(schema) }}
        />
      ))}
    </>
  )
}

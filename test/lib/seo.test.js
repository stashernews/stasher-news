/* eslint-env jest */
import {
  SITE_NAME,
  SITE_URL,
  SITE_TAGLINE,
  SITE_DESCRIPTION,
  SITE_HOME_TITLE,
  REWARDS_TITLE,
  REWARDS_DESCRIPTION,
  TRANSPARENCY_TITLE,
  TRANSPARENCY_DESCRIPTION,
  CREATOR_REWARDS_TITLE,
  CREATOR_REWARDS_DESCRIPTION,
  ITEM_ALIAS_PATHS,
  formatPageTitle,
  getCanonicalPath,
  canonicalItemPath,
  buildCanonicalUrl,
  resolveSeo,
  serializeJsonLd,
  buildWebSiteSchema,
  buildDiscussionForumPostingSchema
} from '@/lib/seo'

const EM_DASH = '\u2014'

test('authored SEO copy contains no em dash', () => {
  for (const value of [
    SITE_TAGLINE,
    SITE_DESCRIPTION,
    SITE_HOME_TITLE,
    REWARDS_TITLE,
    REWARDS_DESCRIPTION,
    TRANSPARENCY_TITLE,
    TRANSPARENCY_DESCRIPTION,
    CREATOR_REWARDS_TITLE,
    CREATOR_REWARDS_DESCRIPTION
  ]) {
    expect(value).not.toContain(EM_DASH)
  }
})

test('inner page titles use the backslash template', () => {
  expect(formatPageTitle(TRANSPARENCY_TITLE)).toBe('Rewards Wallet Transparency \\ Stasher News')
  expect(formatPageTitle('Rewards')).toBe('Rewards \\ Stasher News')
  expect(formatPageTitle(null)).toBe(SITE_NAME)
})

test('the default tagline uses neutral money wording', () => {
  expect(SITE_TAGLINE).toBe('Put your money where your mouth is.')
  expect(SITE_DESCRIPTION).toBe('Put your money where your mouth is. A peer-to-peer, privacy-focused forum for ideas. Post, tip, and back what matters with Monero.')
})

test('homepage title starts with the brand and describes the forum', () => {
  expect(SITE_HOME_TITLE).toBe('Stasher News | A Privacy-Focused, Monero-Powered Forum')
})

test('canonical paths strip query, hash and trailing slash', () => {
  expect(getCanonicalPath('/items/123?view=answers#comment')).toBe('/items/123')
  expect(getCanonicalPath('/transparency/')).toBe('/transparency')
  expect(getCanonicalPath('/')).toBe('/')
})

test('canonical paths map rewritten documentation aliases', () => {
  expect(getCanonicalPath('/items/349?x=1')).toBe('/faq')
  expect(canonicalItemPath(349)).toBe('/faq')
  expect(canonicalItemPath('123')).toBe('/items/123')
  expect(ITEM_ALIAS_PATHS[81862]).toBe('/guide')
})

test('canonicalItemPath resolves inherited property names to plain item paths', () => {
  expect(canonicalItemPath('constructor')).toBe('/items/constructor')
  expect(canonicalItemPath('toString')).toBe('/items/toString')
  expect(canonicalItemPath('__proto__')).toBe('/items/__proto__')
})

test('buildCanonicalUrl joins the origin and canonical path', () => {
  expect(buildCanonicalUrl('/items/123?x=1', 'https://stasher.news/')).toBe('https://stasher.news/items/123')
  expect(buildCanonicalUrl('/items/349?x=1', 'https://stasher.news')).toBe('https://stasher.news/faq')
})

test('homepage defaults use the site title and description', () => {
  const seo = resolveSeo({ asPath: '/' })
  expect(seo.title).toBe(SITE_HOME_TITLE)
  expect(seo.description).toBe(SITE_DESCRIPTION)
  expect(seo.canonical).toBe(`${SITE_URL}/`)
})

test('explicit page overrides win and use the canonical path', () => {
  const seo = resolveSeo({
    asPath: '/transparency?view=full',
    title: TRANSPARENCY_TITLE,
    description: TRANSPARENCY_DESCRIPTION
  })
  expect(seo.title).toBe('Rewards Wallet Transparency \\ Stasher News')
  expect(seo.description).toBe(TRANSPARENCY_DESCRIPTION)
  expect(seo.canonical).toBe(`${SITE_URL}/transparency`)
})

test('item pages keep item title and description with the sub suffix', () => {
  const seo = resolveSeo({
    asPath: '/items/123?view=answers',
    sub: 'monero',
    item: {
      id: 123,
      title: 'Hello',
      text: '**Body** text',
      user: { name: 'alice' },
      piconeros: '0',
      url: null,
      ncomments: 2,
      boost: 0
    }
  })
  expect(seo.title).toBe('Hello \\ Stasher News ~monero')
  expect(seo.description).toBe('Body text [2 comments]')
  expect(seo.canonical).toBe(`${SITE_URL}/items/123`)
})

test('alias item pages canonicalize the title page to the alias path', () => {
  const seo = resolveSeo({
    asPath: '/items/349',
    item: {
      id: 349,
      title: 'FAQ',
      text: 'Answers',
      user: { name: 'stasher' },
      piconeros: '0',
      ncomments: 0,
      boost: 0
    }
  })
  expect(seo.title).toBe('FAQ \\ Stasher News')
  expect(seo.canonical).toBe(`${SITE_URL}/faq`)
})

test('profile pages use @name titles and keep the summary description', () => {
  const seo = resolveSeo({
    asPath: '/alice',
    user: { name: 'alice', optional: { stacked: null }, nitems: 3 }
  })
  expect(seo.title).toBe('@alice \\ Stasher News')
  expect(seo.description).toBe('@alice has [3 items]')
})

test('custom domains use branding title, tagline and origin', () => {
  const branding = {
    title: 'Monero Turf',
    tagline: 'Private Monero talk',
    origin: 'https://turf.example/',
    subName: 'monero'
  }
  const home = resolveSeo({ asPath: '/?utm=1', branding })
  expect(home.title).toBe('Monero Turf')
  expect(home.description).toBe('Private Monero talk')
  expect(home.canonical).toBe('https://turf.example/')

  const post = resolveSeo({
    asPath: '/items/5?view=1',
    branding,
    item: {
      id: 5,
      title: 'Post',
      text: '',
      url: null,
      user: { name: 'bob' },
      piconeros: '1000',
      ncomments: 0,
      boost: 0
    }
  })
  expect(post.title).toBe('Post \\ Monero Turf')
  expect(post.canonical).toBe('https://turf.example/items/5')
})

test('user-generated em dashes pass through unchanged', () => {
  const seo = resolveSeo({
    asPath: '/items/1',
    item: {
      id: 1,
      title: `A ${EM_DASH} B`,
      text: `Body ${EM_DASH} text`,
      user: { name: 'alice' },
      piconeros: '0',
      url: null,
      ncomments: 0,
      boost: 0
    }
  })
  expect(seo.title).toBe(`A ${EM_DASH} B \\ Stasher News`)
  expect(seo.description).toBe(`Body ${EM_DASH} text`)
})

const basePost = {
  id: 42,
  title: 'Monero discussion',
  excerpt: 'Public teaser',
  text: 'Hidden full text that must not appear',
  createdAt: '2026-12-01T10:00:00.000Z',
  updatedAt: '2026-12-02T10:00:00.000Z',
  addendumUpdatedAt: null,
  user: { name: 'alice' },
  ncomments: 7,
  status: 'ACTIVE',
  feeStatus: 'FEE_NOT_REQUIRED',
  bountyPiconeros: 0n,
  bountyStatus: 'UNFUNDED',
  deletedAt: null,
  bio: false,
  isJob: false,
  parentId: null
}

test('serializeJsonLd escapes script-breaking characters and round trips', () => {
  const input = { headline: 'x</script><script>alert(1)</script>\u2028\u2029' }
  const serialized = serializeJsonLd(input)
  expect(serialized).not.toContain('</script')
  expect(serialized).toContain('\\u003c/script')
  expect(serialized).toContain('\\u2028')
  expect(serialized).toContain('\\u2029')
  expect(JSON.parse(serialized)).toEqual(input)
})

test('serializeJsonLd serializes undefined as the literal null', () => {
  expect(serializeJsonLd(undefined)).toBe('null')
})

test('WebSite schema advertises the search endpoint', () => {
  expect(buildWebSiteSchema({ origin: 'https://stasher.news', siteName: 'Stasher News' })).toEqual({
    '@context': 'https://schema.org',
    '@type': 'WebSite',
    name: 'Stasher News',
    url: 'https://stasher.news/',
    potentialAction: {
      '@type': 'SearchAction',
      target: {
        '@type': 'EntryPoint',
        urlTemplate: 'https://stasher.news/search?q={search_term_string}'
      },
      'query-input': 'required name=search_term_string'
    }
  })
})

test('DiscussionForumPosting schema uses canonical URL, dates, excerpt and comment count', () => {
  const schema = buildDiscussionForumPostingSchema({
    item: basePost,
    origin: 'https://stasher.news',
    siteName: 'Stasher News'
  })
  expect(schema).toEqual({
    '@context': 'https://schema.org',
    '@type': 'DiscussionForumPosting',
    headline: 'Monero discussion',
    url: 'https://stasher.news/items/42',
    mainEntityOfPage: 'https://stasher.news/items/42',
    datePublished: '2026-12-01T10:00:00.000Z',
    dateModified: '2026-12-02T10:00:00.000Z',
    author: {
      '@type': 'Person',
      name: 'alice',
      url: 'https://stasher.news/alice'
    },
    isPartOf: {
      '@type': 'WebSite',
      name: 'Stasher News',
      url: 'https://stasher.news/'
    },
    text: 'Public teaser',
    interactionStatistic: {
      '@type': 'InteractionCounter',
      interactionType: { '@type': 'CommentAction' },
      userInteractionCount: 7
    }
  })
  expect(JSON.stringify(schema)).not.toContain('Hidden full text')
})

test('DiscussionForumPosting schema points alias item ids at the alias path', () => {
  const schema = buildDiscussionForumPostingSchema({
    item: { ...basePost, id: 349, title: 'FAQ', excerpt: null },
    origin: 'https://stasher.news'
  })
  expect(schema.url).toBe('https://stasher.news/faq')
  expect(schema.mainEntityOfPage).toBe('https://stasher.news/faq')
  expect(schema).not.toHaveProperty('text')
})

test('DiscussionForumPosting schema omits non-public and non-post items', () => {
  const excluded = [
    ['comment', { parentId: 1 }],
    ['bio', { bio: true }],
    ['job', { isJob: true }],
    ['missing title', { title: null }],
    ['deleted', { deletedAt: new Date() }],
    ['stopped', { status: 'STOPPED' }],
    ['pending fee', { feeStatus: 'PENDING_FEE' }],
    ['unfunded bounty', { bountyPiconeros: 1000n, bountyStatus: 'UNFUNDED' }]
  ]
  for (const [, patch] of excluded) {
    expect(buildDiscussionForumPostingSchema({
      item: { ...basePost, ...patch },
      origin: 'https://stasher.news'
    })).toBeNull()
  }
  expect(buildDiscussionForumPostingSchema({
    item: { ...basePost, bountyPiconeros: 1000n, bountyStatus: 'FUNDED' },
    origin: 'https://stasher.news'
  })).not.toBeNull()
})

/* eslint-env jest */

import { parseInternalLinks, isMisleadingLink, parseEmbedUrl, preferAbsoluteTextUrl, parseQuoteUrl, sameOriginHref } from './url.js'

const internalLinkCases = [
  ['https://stasher.news/items/123', '#123'],
  ['https://stasher.news/items/123/related', '#123/related'],
  // invalid links should not be parsed so user can spot error
  ['https://stasher.news/items/123foobar', undefined],
  // Invalid origin should not be parsed so no malicious links
  ['https://example.com/items/123', undefined],
  // parse referral links
  ['https://stasher.news/items/123/r/ekzyis', '#123'],
  // use comment id if available
  ['https://stasher.news/items/123?commentId=456', '#456'],
  // comment id + referral link
  ['https://stasher.news/items/123/r/ekzyis?commentId=456', '#456'],
  // multiple params
  ['https://stasher.news/items/123?commentId=456&parentId=789', '#456']
]

describe('internal links', () => {
  test.each(internalLinkCases)(
    'parses %p as %p',
    (href, expected) => {
      process.env.NEXT_PUBLIC_URL = 'https://stasher.news'
      const { linkText: actual } = parseInternalLinks(href)
      expect(actual).toBe(expected)
    }
  )
})

const quoteUrlCases = [
  ['https://stasher.news/items/123', 123],
  ['https://stasher.news/items/123/r/ekzyis', 123],
  ['https://stasher.news/items/123?commentId=456', 456],
  ['https://stasher.news/items/123/r/ekzyis?commentId=456#x', 456],
  // item sub-pages are links, not quotes
  ['https://stasher.news/items/123/related', null],
  ['https://stasher.news/items/123/quotes', null],
  ['https://stasher.news/items/123?commentId=abc', null],
  ['https://stasher.news/~monero', null],
  ['https://example.com/items/123', null],
  ['not a url', null]
]

describe('quote urls', () => {
  test.each(quoteUrlCases)('parses %p as %p', (href, expected) => {
    process.env.NEXT_PUBLIC_URL = 'https://stasher.news'
    expect(parseQuoteUrl(href)).toBe(expected)
  })

  test('does not accept arbitrary onion hosts', () => {
    process.env.NEXT_PUBLIC_URL = 'https://stasher.news'
    const href = 'http://mirror.onion/items/123'
    expect(parseQuoteUrl(href)).toBe(null)
  })

  test('draws our own links as paths and leaves others alone', () => {
    process.env.NEXT_PUBLIC_URL = 'https://stasher.news'
    expect(sameOriginHref('https://stasher.news/items/123?commentId=456')).toBe('/items/123?commentId=456')
    expect(sameOriginHref('https://example.com/items/123')).toBe('https://example.com/items/123')
    expect(sameOriginHref('https://stasher.news//example.com/x')).toBe('https://stasher.news//example.com/x')
  })

  test('recognizes the configured onion origin and renders its item links on the current origin', () => {
    process.env.NEXT_PUBLIC_URL = 'https://stasher.news'
    const onionHost = `${'a'.repeat(56)}.onion`
    const href = `http://${onionHost}/items/123?commentId=456#comment`
    expect(parseQuoteUrl(href, { onionHost })).toBe(456)
    expect(parseInternalLinks(href, { onionHost }).commentId).toBe('456')
    expect(sameOriginHref(href, { onionHost })).toBe('/items/123?commentId=456#comment')
    expect(sameOriginHref(href, { onionHost: `${'b'.repeat(56)}.onion` })).toBe(href)
  })
})

const misleadingLinkCases = [
  // if text is the same as the link, it's not misleading
  ['https://stasher.news/items/1234', 'https://stasher.news/items/1234', false],
  // same origin is not misleading
  ['https://stasher.news/items/1235', 'https://stasher.news/items/1234', false],
  ['www.google.com', 'https://www.google.com', false],
  ['stasher.news', 'https://stasher.news', false],
  // if text is obviously not a link, it's not misleading
  ['innocent text', 'https://stasher.news/items/1234', false],
  ['innocenttext', 'https://stasher.news/items/1234', false],
  // if text might be a link to a different origin, it's misleading
  ['innocent.text', 'https://stasher.news/items/1234', true],
  ['https://google.com', 'https://bing.com', true],
  ['www.google.com', 'https://bing.com', true],
  ['s-tacker.news', 'https://snacker.news', true],
  // don't catch edge cases with spaces
  ['11.1 percent', 'https://example.com', false],
  ['for 11.1 percent', 'https://example.com', false],
  ['v11.1', 'https://example.com', false],
  // don't catch numeric-only, except for IP addresses
  ['11.1', 'https://example.com', false],
  ['11.1.0', 'https://example.com', false],
  ['11.1.0.0', 'https://example.com', true]
]

describe('misleading links', () => {
  test.each(misleadingLinkCases)(
    'identifies [%p](%p) as misleading: %p',
    (text, href, expected) => {
      const actual = isMisleadingLink(text, href)
      expect(actual).toBe(expected)
    }
  )
})

const nostrEmbedUrlCases = [
  ['https://njump.me/nprofile1qqsfy7f8d0lms08wxw2xu4jvxcq2x2zqy6dgypksrh05p3jr9w4qhjc2xjd74', true],
  ['https://yakihonne.com/note/nevent1qgsfy7f8d0lms08wxw2xu4jvxcq2x2zqy6dgypksrh05p3jr9w4qhjcppemhxue69uhkummn9ekx7mp0qy2hwumn8ghj7un9d3shjtnyv9kh2uewd9hj7qpqa56frq6ljgdeh85rntn50yv3c9u5ffkd26nzs698h9xuljtezljs98kq07', true],
  ['https://npub1nsyte9neefm3jle7dg5gw6mhchxyk75a6f5dng70l4l3a2mx0nashqv2jk.nsite.lol/', false],
  ['https://njump.me/nevent1qgsfy7f8d0lms08wxw2xu4jvxcq2x2zqy6dgypksrh05p3jr9w4qhjcppemhxue69uhkummn9ekx7mp0qy2hwumn8ghj7un9d3shjtnyv9kh2uewd9hj7qpqa56frq6ljgdeh85rntn50yv3c9u5ffkd26nzs698h9xuljtezljs98kq07', true],
  ['https://primal.net/p/npub1jfujw6llhq7wuvu5detycdsq5v5yqf56sgrdq8wlgrryx2a2p09svwm0gx', true]
]

describe('embed nostr links', () => {
  test.each(nostrEmbedUrlCases)(
    'identifies %p as embed: %p',
    (url, expectedEmbed) => {
      const actual = parseEmbedUrl(url)
      if (expectedEmbed) {
        expect(actual).toMatchObject({ provider: 'nostr' })
      } else {
        expect(actual).toBeNull()
      }
    }
  )
})

const embedHostCases = [
  // real providers still match (subdomains included)
  ['https://rumble.com/embed/vabcde', 'rumble'],
  ['https://www.rumble.com/embed/abc.html', 'rumble'],
  ['https://wavlake.com/track/c0aaeff8-5a26-49cf-8dad-2b6909e4aed1', 'wavlake'],
  ['https://open.spotify.com/track/abc123', 'spotify'],
  ['https://www.youtube.com/watch?v=abc123', 'youtube'],
  ['https://youtu.be/abc123', 'youtube'],
  ['https://peertube.tv/w/abc', 'peertube'],
  ['https://bitcointv.com/w/abc', 'peertube'],
  // unsupported video providers remain plain links
  ['https://odysee.com/@OdyseeHelp:b/embed:4', null],
  ['https://www.odysee.com/$/embed/@OdyseeHelp:b/embed:4', null],
  ['https://www.twitch.tv/twitchdev', null],
  ['https://twitch.tv/videos/123456789', null],
  ['https://www.twitch.tv/twitchdev/clip/SomeClip-abc123', null],
  ['https://clips.twitch.tv/SomeClip-abc123', null],
  // suffix-spoof attempts must NOT match (audit B-5)
  ['https://evilrumble.com/embed/login', null],
  ['https://xpeertube.tv/w/abc', null],
  ['https://evilbitcointv.com/w/abc', null],
  ['https://rumble.com.evil.com/embed/x', null],
  ['https://evilwavlake.com/track/x', null],
  ['https://evilspotify.com/track/x', null],
  ['https://evilyoutube.com/watch?v=x', null],
  ['https://evilyoutu.be/abc', null]
]

const preferAbsoluteTextUrlCases = [
  // root-relative hrefs whose anchor text is the full URL: x.com's DOM pastes
  // these (production: items 338968, 339643, 339760 resolved against our origin
  // and 404'd) — the visible URL is the intended target
  ['/xmragora/status/2102472504287842710', 'https://x.com/xmragora/status/2102472504287842710', 'https://x.com/xmragora/status/2102472504287842710'],
  // same-origin absolute text heals internal relatives too (and is more explicit)
  ['/uploads/5', 'https://stasher.news/uploads/5', 'https://stasher.news/uploads/5'],
  // bare-relative (no leading slash) hrefs are page-relative garbage
  ['xmragora/status/1', 'https://x.com/xmragora/status/1', 'https://x.com/xmragora/status/1'],
  // absolute hrefs are never rewritten (even if the text differs)
  ['https://x.com/h/status/1?s=20', 'https://x.com/h/status/1', 'https://x.com/h/status/1?s=20'],
  // in-page anchors are deliberate, not corruption
  ['#section', 'https://x.com/h/status/1', '#section'],
  // empty href is the link editor's "unset" state
  ['', 'https://x.com/h/status/1', ''],
  // text that is not a URL leaves the href alone (legit internal links)
  ['/uploads/5', 'my upload', '/uploads/5'],
  ['/items/123', '#123', '/items/123'],
  // text with spaces is never a URL
  ['/h/status/1', 'see https://x.com/h/status/1 here', '/h/status/1'],
  // non-http(s) text URLs don't qualify
  ['/path', 'mailto:someone@example.com', '/path']
]

describe('preferAbsoluteTextUrl', () => {
  test.each(preferAbsoluteTextUrlCases)(
    'href %p with text %p resolves to %p',
    (href, text, expected) => {
      expect(preferAbsoluteTextUrl(href, text)).toBe(expected)
    }
  )
})

describe('embed host matching', () => {
  test.each(embedHostCases)('parses %p as %p', (href, provider) => {
    const actual = parseEmbedUrl(href)
    if (provider === null) {
      expect(actual).toBeNull()
    } else {
      expect(actual?.provider).toBe(provider)
    }
  })
})

// Media asset URLs (PUBLIC_MEDIA_URL/<id>) must classify as EXTERNAL in
// getLinkAttributes so they render target=_blank and open in a new tab.
//
// Prod serves uploads same-origin (NEXT_PUBLIC_MEDIA_URL=https://stasher.news/
// uploads behind Caddy). With "display media" off, the Lexical ItemContext
// extension replaces media nodes with links via $replaceNodeWithLink ->
// getLinkAttributes, which previously returned target='' for those same-origin
// URLs. Lexical's NextLinkPlugin then client-routed /uploads/<id>, which
// matches the /[name]/[type] user page route and crashed UserItems on a null
// user (issue #14).
//
// NEXT_PUBLIC_URL is pinned to the prod origin here: same-origin classification
// is the whole point (with the dev localhost origin the URLs are cross-origin
// and external regardless).
//
// env-before-import: lib/url.js (via lib/constants) captures PUBLIC_MEDIA_URL
// at module init, so these tests set env then re-import dynamically.

const getLinkAttributesOriginalEnv = {
  NEXT_PUBLIC_URL: process.env.NEXT_PUBLIC_URL,
  NEXT_PUBLIC_MEDIA_URL: process.env.NEXT_PUBLIC_MEDIA_URL,
  NEXT_PUBLIC_MEDIA_DOMAIN: process.env.NEXT_PUBLIC_MEDIA_DOMAIN
}

afterAll(() => {
  for (const [key, value] of Object.entries(getLinkAttributesOriginalEnv)) {
    if (value === undefined) {
      delete process.env[key]
    } else {
      process.env[key] = value
    }
  }
})

async function importUrlWithEnv (env) {
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) {
      delete process.env[key]
    } else {
      process.env[key] = value
    }
  }
  jest.resetModules()
  return import('./url.js')
}

const prodOriginEnv = {
  NEXT_PUBLIC_URL: 'https://stasher.news',
  NEXT_PUBLIC_MEDIA_URL: 'https://stasher.news/uploads'
}

describe('getLinkAttributes media classification', () => {
  test('self-hosted upload URLs render as external links (new tab)', async () => {
    const { getLinkAttributes } = await importUrlWithEnv(prodOriginEnv)

    expect(getLinkAttributes('https://stasher.news/uploads/302')).toEqual({
      target: '_blank',
      rel: 'noopener nofollow noreferrer'
    })
  })

  test('media domain fallback (MEDIA_URL unset) is external too', async () => {
    const { getLinkAttributes } = await importUrlWithEnv({
      NEXT_PUBLIC_URL: 'https://stasher.news',
      NEXT_PUBLIC_MEDIA_URL: undefined,
      NEXT_PUBLIC_MEDIA_DOMAIN: 'stasher.news'
    })

    expect(getLinkAttributes('https://stasher.news/302').target).toBe('_blank')
  })

  test('same-origin app URLs stay internal', async () => {
    const { getLinkAttributes } = await importUrlWithEnv(prodOriginEnv)

    expect(getLinkAttributes('https://stasher.news/items/1')).toEqual({
      target: '',
      rel: ''
    })
    expect(getLinkAttributes('/items/1')).toEqual({
      target: '',
      rel: ''
    })
  })

  test('explicit target option still wins over the media classification', async () => {
    const { getLinkAttributes } = await importUrlWithEnv(prodOriginEnv)

    expect(getLinkAttributes('https://stasher.news/uploads/302', { target: '_self' }).target).toBe('_self')
  })

  test('external URLs are unaffected', async () => {
    const { getLinkAttributes } = await importUrlWithEnv(prodOriginEnv)

    expect(getLinkAttributes('https://example.com/img.png').target).toBe('_blank')
  })
})

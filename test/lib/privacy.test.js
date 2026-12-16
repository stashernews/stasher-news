/* eslint-env jest */
import { parseHTML } from 'linkedom'
import { privacyUrls, privacyEmbed, privacyLinkElement, rewritePrivacyLinks } from '@/lib/privacy'

const NITTER = 'https://nitter.example'
const INVIDIOUS = 'https://invidious.example'
let savedNitter
let savedInvidious

beforeEach(() => {
  savedNitter = process.env.NEXT_PUBLIC_NITTER_URL
  savedInvidious = process.env.NEXT_PUBLIC_INVIDIOUS_URL_ALT
  process.env.NEXT_PUBLIC_NITTER_URL = NITTER
  process.env.NEXT_PUBLIC_INVIDIOUS_URL_ALT = INVIDIOUS
})

afterEach(() => {
  if (savedNitter === undefined) delete process.env.NEXT_PUBLIC_NITTER_URL
  else process.env.NEXT_PUBLIC_NITTER_URL = savedNitter
  if (savedInvidious === undefined) delete process.env.NEXT_PUBLIC_INVIDIOUS_URL_ALT
  else process.env.NEXT_PUBLIC_INVIDIOUS_URL_ALT = savedInvidious
})

describe('privacyUrls', () => {
  test('youtube links keep the original and offer the invidious instance directory', () => {
    expect(privacyUrls('https://www.youtube.com/watch?v=IzebrFHtUuA&si=abc&t=30&list=PL1')).toEqual({
      provider: 'youtube',
      frontend: `${INVIDIOUS}/watch?v=IzebrFHtUuA&local=true&t=30&list=PL1`,
      original: 'https://www.youtube.com/watch?v=IzebrFHtUuA&t=30&list=PL1'
    })
    expect(privacyUrls('https://youtu.be/IzebrFHtUuA?t=30')).toEqual({
      provider: 'youtube',
      frontend: `${INVIDIOUS}/watch?v=IzebrFHtUuA&local=true&t=30`,
      original: 'https://youtu.be/IzebrFHtUuA?t=30'
    })
  })

  test('x status links keep the original and offer nitter as secondary', () => {
    expect(privacyUrls('https://x.com/alice/status/123?s=20')).toEqual({
      provider: 'x',
      frontend: `${NITTER}/alice/status/123`,
      original: 'https://x.com/alice/status/123?s=20'
    })
    expect(privacyUrls('https://twitter.com/alice/status/123')).toEqual({
      provider: 'x',
      frontend: `${NITTER}/alice/status/123`,
      original: 'https://twitter.com/alice/status/123'
    })
  })

  test('unset or invalid privacy frontend configuration disables rewriting', () => {
    delete process.env.NEXT_PUBLIC_INVIDIOUS_URL_ALT
    expect(privacyUrls('https://www.youtube.com/watch?v=IzebrFHtUuA')).toBeNull()
    expect(privacyUrls('https://x.com/alice/status/123')).not.toBeNull()
    process.env.NEXT_PUBLIC_INVIDIOUS_URL_ALT = 'http://insecure.example'
    expect(privacyUrls('https://www.youtube.com/watch?v=IzebrFHtUuA')).toBeNull()

    delete process.env.NEXT_PUBLIC_NITTER_URL
    expect(privacyUrls('https://x.com/alice/status/123')).toBeNull()
    process.env.NEXT_PUBLIC_NITTER_URL = 'http://insecure.example'
    expect(privacyUrls('https://x.com/alice/status/123')).toBeNull()
  })
})

describe('privacyEmbed', () => {
  test('builds the nocookie source, youtube original, and invidious directory link', () => {
    const playback = privacyEmbed('IzebrFHtUuA', '90', 'https://www.youtube.com/watch?v=IzebrFHtUuA&si=abc')
    expect(playback.src).toBe('https://www.youtube-nocookie.com/embed/IzebrFHtUuA?autoplay=1&start=90')
    expect(playback.original).toBe('https://www.youtube.com/watch?v=IzebrFHtUuA&t=90')
    expect(playback.privateUrl).toBe(`${INVIDIOUS}/watch?v=IzebrFHtUuA&local=true&t=90`)
  })

  test('omits the directory link when invidious is not configured', () => {
    delete process.env.NEXT_PUBLIC_INVIDIOUS_URL_ALT
    const playback = privacyEmbed('IzebrFHtUuA', null, 'https://www.youtube.com/watch?v=IzebrFHtUuA')
    expect(playback.privateUrl).toBeNull()
  })
})

describe('privacy link rendering', () => {
  test('x anchors keep their original href as the primary link and add a private link', () => {
    const { document } = parseHTML('<!doctype html><html><body></body></html>')
    const anchor = document.createElement('a')
    anchor.setAttribute('href', 'https://x.com/alice/status/123')
    anchor.textContent = 'https://x.com/alice/status/123'
    const rendered = privacyLinkElement(anchor, anchor.getAttribute('href'))
    expect(rendered.className).toBe('sn-private-link')
    const links = rendered.querySelectorAll('a')
    expect(links).toHaveLength(2)
    expect(links[0].getAttribute('href')).toBe('https://x.com/alice/status/123')
    expect(links[0].textContent).toBe('https://x.com/alice/status/123')
    expect(links[1].className).toBe('sn-private-frontend')
    expect(links[1].getAttribute('href')).toBe(`${NITTER}/alice/status/123`)
    expect(links[1].textContent).toBe('private ↗')
  })

  test('youtube anchors keep their original href and add the open-privately directory link', () => {
    const { document } = parseHTML('<!doctype html><html><body></body></html>')
    const anchor = document.createElement('a')
    anchor.setAttribute('href', 'https://www.youtube.com/watch?v=IzebrFHtUuA&si=abc')
    anchor.textContent = 'https://www.youtube.com/watch?v=IzebrFHtUuA&si=abc'
    const rendered = privacyLinkElement(anchor, anchor.getAttribute('href'))
    expect(rendered.className).toBe('sn-private-link')
    const links = rendered.querySelectorAll('a')
    expect(links).toHaveLength(2)
    expect(links[0].getAttribute('href')).toBe('https://www.youtube.com/watch?v=IzebrFHtUuA')
    expect(links[0].textContent).toBe('https://www.youtube.com/watch?v=IzebrFHtUuA&si=abc')
    expect(links[1].getAttribute('href')).toBe(`${INVIDIOUS}/watch?v=IzebrFHtUuA&local=true`)
    expect(links[1].textContent).toBe('open privately ↗')
  })

  test('youtube anchors are left untouched without an invidious directory', () => {
    delete process.env.NEXT_PUBLIC_INVIDIOUS_URL_ALT
    const { document } = parseHTML('<!doctype html><html><body></body></html>')
    const anchor = document.createElement('a')
    anchor.setAttribute('href', 'https://www.youtube.com/watch?v=IzebrFHtUuA')
    expect(privacyLinkElement(anchor, anchor.getAttribute('href'))).toBe(anchor)
  })

  test('rewritePrivacyLinks wraps youtube and x anchors and leaves other links alone', () => {
    const { document } = parseHTML('<!doctype html><html><body><div><a href="https://www.youtube.com/watch?v=IzebrFHtUuA">yt</a><a href="https://x.com/alice/status/123">x</a><a href="https://example.com/page">other</a></div></body></html>')
    const container = document.querySelector('div')
    rewritePrivacyLinks(container)
    const wrappers = container.querySelectorAll('.sn-private-link')
    expect(wrappers).toHaveLength(2)
    const youtube = [...wrappers].find(w => w.querySelector('a').getAttribute('href').includes('youtube.com'))
    expect(youtube.querySelectorAll('a')[0].getAttribute('href')).toBe('https://www.youtube.com/watch?v=IzebrFHtUuA')
    expect(youtube.querySelector('.sn-private-frontend').getAttribute('href')).toBe(`${INVIDIOUS}/watch?v=IzebrFHtUuA&local=true`)
    expect(youtube.querySelector('.sn-private-frontend').textContent).toBe('open privately ↗')
    const x = [...wrappers].find(w => w.querySelector('a').getAttribute('href').includes('x.com'))
    expect(x.querySelectorAll('a')[0].getAttribute('href')).toBe('https://x.com/alice/status/123')
    expect(x.querySelector('.sn-private-frontend').getAttribute('href')).toBe(`${NITTER}/alice/status/123`)
    expect(container.querySelector('a[href="https://example.com/page"]').closest('.sn-private-link')).toBeNull()
  })
})

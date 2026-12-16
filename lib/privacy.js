import { parseYoutubeStart, removeYoutubeTracking } from './url'

const VIDEO_ID = /^[A-Za-z0-9_-]{1,64}$/
const matchHost = (host, base) => host === base || host.endsWith('.' + base)

// Invalid configuration disables rewriting; original stored URLs stay intact.
function instance (value) {
  try {
    const url = new URL(value)
    return url.protocol === 'https:' ? url.origin + url.pathname.replace(/\/+$/, '') : null
  } catch {
    return null
  }
}

function nitterInstance () {
  return instance(process.env.NEXT_PUBLIC_NITTER_URL)
}

function invidiousDirectory () {
  return instance(process.env.NEXT_PUBLIC_INVIDIOUS_URL_ALT)
}

function timestamp (value) {
  const seconds = parseYoutubeStart(String(value ?? ''))
  return /^\d+$/.test(seconds) && Number(seconds) > 0 ? seconds : null
}

function watchPath (id, start) {
  return `/watch?v=${id}&local=true${start ? '&t=' + start : ''}`
}

export function privacyUrls (href) {
  try {
    const url = new URL(href)
    if (!['https:', 'http:'].includes(url.protocol)) return null
    if (matchHost(url.hostname, 'youtube.com') || matchHost(url.hostname, 'youtu.be')) {
      const id = matchHost(url.hostname, 'youtu.be')
        ? url.pathname.split('/')[1]
        : /^\/watch\/?$/.test(url.pathname)
          ? url.searchParams.get('v')
          : url.pathname.match(/^\/(?:shorts|live)\/([^/]+)/)?.[1]
      if (!id || !VIDEO_ID.test(id)) return null
      const directory = invidiousDirectory()
      if (!directory) return null
      let path = watchPath(id, timestamp(url.searchParams.get('t') ?? url.searchParams.get('start')))
      for (const key of ['list', 'index', 'end']) {
        if (url.searchParams.has(key)) path += `&${key}=${encodeURIComponent(url.searchParams.get(key))}`
      }
      return {
        provider: 'youtube',
        frontend: directory + path,
        original: removeYoutubeTracking(href)
      }
    }
    if (matchHost(url.hostname, 'x.com') || matchHost(url.hostname, 'twitter.com')) {
      const status = url.pathname.match(/^\/([A-Za-z0-9_]{1,15})\/status(?:es)?\/(\d+)(?:\/|$)/)
      if (!status) return null
      const frontend = nitterInstance()
      if (!frontend) return null
      return {
        provider: 'x',
        frontend: frontend + `/${status[1]}/status/${status[2]}`,
        original: href
      }
    }
    return null
  } catch {
    return null
  }
}

export function privacyEmbed (id, start, href) {
  if (!id || !VIDEO_ID.test(id)) return null
  let source
  const seconds = timestamp(start)
  try {
    source = new URL(removeYoutubeTracking(href || 'https://www.youtube.com/watch?v=' + id + (seconds ? '&t=' + seconds : '')))
  } catch { return null }
  const startSeconds = timestamp(source.searchParams.get('t') ?? source.searchParams.get('start')) ?? seconds
  if (startSeconds && !source.searchParams.has('t') && !source.searchParams.has('start')) source.searchParams.set('t', startSeconds)
  const params = new URLSearchParams({ autoplay: '1' })
  if (startSeconds) params.set('start', startSeconds)
  for (const key of ['list', 'index', 'end']) {
    const value = source.searchParams.get(key)
    if (value != null) params.set(key, value)
  }
  return {
    src: `https://www.youtube-nocookie.com/embed/${id}?${params}`,
    original: source.href,
    privateUrl: privacyUrls(source.href)?.frontend ?? null
  }
}

// Display HTML only: Lexical's HTML clipboard export must retain original hrefs.
export function rewritePrivacyLinks (element) {
  for (const anchor of element.querySelectorAll('a[href]')) {
    if (anchor.closest('.sn-private-link')) continue
    const rendered = privacyLinkElement(anchor, anchor.getAttribute('href'))
    if (rendered !== anchor) anchor.replaceWith(rendered)
  }
}

export function privacyLinkElement (anchor, href) {
  const urls = privacyUrls(href)
  if (anchor.tagName !== 'A' || !urls) return anchor
  const wrapper = anchor.ownerDocument.createElement('span')
  wrapper.className = 'sn-private-link'
  const frontend = anchor.ownerDocument.createElement('a')
  frontend.className = 'sn-private-frontend'
  frontend.href = urls.frontend
  frontend.target = '_blank'
  frontend.rel = 'noopener noreferrer nofollow'
  frontend.textContent = urls.provider === 'youtube' ? 'open privately ↗' : 'private ↗'
  anchor.setAttribute('href', urls.original)
  // Leave the original anchor in place until its caller installs the wrapper.
  wrapper.append(anchor.cloneNode(true), ' ', frontend)
  return wrapper
}

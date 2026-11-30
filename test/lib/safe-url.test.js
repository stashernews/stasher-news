/* eslint-env jest */
import { isSafeRedirectPath } from '@/lib/safe-url'

// NEXT_PUBLIC_URL is read at call time: each case sets it and restores it.
const withSiteUrl = (url, run) => {
  const before = process.env.NEXT_PUBLIC_URL
  process.env.NEXT_PUBLIC_URL = url
  try {
    return run()
  } finally {
    if (before === undefined) delete process.env.NEXT_PUBLIC_URL
    else process.env.NEXT_PUBLIC_URL = before
  }
}

// The configured URL is compared as a parsed origin, so a trailing slash
// (which an origin never carries) must not change any answer.
describe.each([
  ['without a trailing slash', 'https://example.com'],
  ['with a trailing slash', 'https://example.com/']
])('isSafeRedirectPath with NEXT_PUBLIC_URL %s', (_, siteUrl) => {
  test('a root-relative path is safe', () => {
    expect(withSiteUrl(siteUrl, () => isSafeRedirectPath('/items/1'))).toBe(true)
  })

  test('a protocol-relative path is not safe', () => {
    expect(withSiteUrl(siteUrl, () => isSafeRedirectPath('//evil.com/x'))).toBe(false)
  })
})

describe('isSafeRedirectPath keeps its other rules', () => {
  test.each([
    ['an absolute URL to another origin', 'https://evil.example/items/1'],
    ['an absolute URL to the configured origin', 'https://example.com/items/1'],
    ['a path that does not start with a slash', 'items/1'],
    ['a backslash-prefixed path', '/\\evil.example'],
    ['an empty string', ''],
    ['a non-string', null]
  ])('refuses %s', (_, uri) => {
    expect(withSiteUrl('https://example.com/', () => isSafeRedirectPath(uri))).toBe(false)
  })
})

/* eslint-env jest */
import { NextRequest } from 'next/server'
import { proxy } from '@/proxy'

jest.mock('../../lib/auth', () => ({ secureCookie: name => name, cookieOptions: () => ({}) }))
jest.mock('../../lib/domains', () => ({
  getDomainMapping: async () => null,
  createDomainsDebugLogger: () => () => {}
}))
jest.mock('../../lib/invite-gate', () => ({ GATE_COOKIE: 'sn_gate', shouldGateRequest: async () => 'off' }))

test('/items/123/r/alice redirects to the item and attributes both referrers', async () => {
  const resp = await proxy(new NextRequest('https://stasher.news/items/123/r/alice'))
  expect(resp.status).toBe(307)
  expect(new URL(resp.headers.get('location')).pathname).toBe('/items/123')
  expect(resp.cookies.get('st_referrer')?.value).toBe('alice')
  expect(resp.cookies.get('st_referee_landing')?.value).toBe('item-123')
})

test('/r/bob redirects to the root and sets only the explicit referrer', async () => {
  const resp = await proxy(new NextRequest('https://stasher.news/r/bob'))
  expect(resp.status).toBe(307)
  expect(new URL(resp.headers.get('location')).pathname).toBe('/')
  expect(resp.cookies.get('st_referrer')?.value).toBe('bob')
  expect(resp.cookies.has('st_referee_landing')).toBe(false)
})

test('a content path without an /r/ segment passes through and attributes the content referrer', async () => {
  const resp = await proxy(new NextRequest('https://stasher.news/items/123'))
  expect(resp.headers.get('x-middleware-next')).toBe('1')
  expect(resp.cookies.get('st_referrer')?.value).toBe('item-123')
})

test('a client-supplied referrer header is dropped before it reaches the page', async () => {
  const resp = await proxy(new NextRequest('https://stasher.news/settings/subscriptions/stackers', {
    headers: { 'x-stacker-news-referrer': 'carol; item-5; territory-bitcoin' }
  }))
  expect(resp.headers.get('x-middleware-request-x-stacker-news-referrer')).toBeNull()
})

test('the referrer the middleware derives itself is still forwarded', async () => {
  const resp = await proxy(new NextRequest('https://stasher.news/items/123'))
  expect(resp.headers.get('x-middleware-request-x-stacker-news-referrer')).toBe('item-123')
})

test('a prefetch does not forward a client referrer header', async () => {
  const resp = await proxy(new NextRequest('https://stasher.news/items/123', {
    headers: { 'next-router-prefetch': '1', 'x-stacker-news-referrer': 'carol; item-5' }
  }))
  // the sanitized request (client referrer deleted) is what reaches the page:
  // its headers are recorded on the middleware response, the client referrer
  // is not among them
  expect(resp.headers.get('x-middleware-request-x-stacker-news-referrer')).toBeNull()
  expect(resp.headers.get('x-middleware-request-next-router-prefetch')).toBe('1')
})

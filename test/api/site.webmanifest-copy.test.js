/* eslint-env jest */
import handler from '@/pages/api/site.webmanifest'
import { SITE_DESCRIPTION } from '@/lib/seo'

let mockBranding
// `@/` aliases resolve in import statements (rewritten at transform time) but
// not in jest.mock() strings, so mock specifiers here are relative paths.
// lib/domains pulls in Prisma; every other handler dependency is hermetic.
jest.mock('../../lib/domains', () => ({ getDomainBranding: async () => mockBranding }))

const branding = { title: 'Monero Turf', tagline: 'Private Monero talk', subName: 'monero' }

const callManifest = async (req) => {
  const res = {
    headers: {},
    setHeader (k, v) { this.headers[k] = v },
    status (c) { this.code = c; return this },
    json (b) { this.body = b; return this },
    end () { this.ended = true }
  }
  await handler(req, res)
  return res
}

beforeEach(() => { mockBranding = null })

test('the main-site manifest description is SITE_DESCRIPTION', async () => {
  const res = await callManifest({ method: 'GET', headers: { host: 'stasher.news' } })

  expect(res.code).toBe(200)
  expect(res.body.description).toBe(SITE_DESCRIPTION)
})

test('custom-domain branding tagline still overrides the manifest description', async () => {
  mockBranding = branding
  const res = await callManifest({ method: 'GET', headers: { host: 'turf.example', 'x-forwarded-proto': 'https' } })

  expect(res.code).toBe(200)
  expect(res.body.description).toBe(branding.tagline)
  expect(res.body.name).toBe(branding.title)
})

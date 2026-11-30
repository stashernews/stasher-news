/* eslint-env jest */
import { domainBoundSession } from '../../lib/domain-session'
import { getDomainMapping } from '../../lib/domains'

jest.mock('../../lib/domains', () => ({ getDomainMapping: jest.fn() }))

const HOST = 'alpha.example'
const TOKEN = { id: 42, domainName: HOST, domainId: 2, tokenVersion: 3 }
const req = host => ({ headers: { host } })

beforeEach(() => getDomainMapping.mockReset())

test('a main-origin token is not domain-checked', async () => {
  const token = { id: 42 }
  await expect(domainBoundSession(token, req('stasher.news'))).resolves.toBe(token)
  expect(getDomainMapping).not.toHaveBeenCalled()
})

test('a domain token is refused on a different host', async () => {
  await expect(domainBoundSession(TOKEN, req('stasher.news'))).resolves.toBeNull()
  expect(getDomainMapping).not.toHaveBeenCalled()
})

test('a domain token is refused when the domain is no longer active', async () => {
  getDomainMapping.mockResolvedValue(null)
  await expect(domainBoundSession(TOKEN, req(HOST))).resolves.toBeNull()
})

test('a domain token is refused when the Domain row was replaced', async () => {
  getDomainMapping.mockResolvedValue({ id: 3, tokenVersion: 3 })
  await expect(domainBoundSession(TOKEN, req(HOST))).resolves.toBeNull()
})

test('a domain token is refused when its tokenVersion was revoked', async () => {
  getDomainMapping.mockResolvedValue({ id: 2, tokenVersion: 4 })
  await expect(domainBoundSession(TOKEN, req(HOST))).resolves.toBeNull()
})

test('an active domain token on its own host is accepted', async () => {
  getDomainMapping.mockResolvedValue({ id: 2, tokenVersion: 3 })
  await expect(domainBoundSession(TOKEN, req(HOST))).resolves.toBe(TOKEN)
})

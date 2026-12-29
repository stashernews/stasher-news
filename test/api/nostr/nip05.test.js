/* eslint-env jest */
import models from '@/api/models'
import handler from '@/pages/api/nostr/nip05'

jest.mock('../../../api/models', () => ({
  __esModule: true,
  default: {
    user: { findUnique: jest.fn() }
  }
}))

function mockRes () {
  const headers = {}
  let statusCode = 200
  let body
  return {
    headers,
    get statusCode () { return statusCode },
    get body () { return body },
    setHeader (k, v) { headers[k] = v },
    status (code) { statusCode = code; return this },
    json (data) { body = data; return this },
    end () { return this }
  }
}

beforeEach(() => {
  jest.clearAllMocks()
  process.env.NOSTR_AUTH = '1'
})

afterAll(() => {
  delete process.env.NOSTR_AUTH
})

describe('GET /.well-known/nostr.json (nip05 handler)', () => {
  it('returns 204 with CORS headers on OPTIONS', async () => {
    const res = mockRes()
    await handler({ method: 'OPTIONS', headers: {}, query: {} }, res)
    expect(res.statusCode).toBe(204)
    expect(res.headers['Access-Control-Allow-Origin']).toBe('*')
  })

  it('returns 404 when NOSTR_AUTH is disabled', async () => {
    delete process.env.NOSTR_AUTH
    const res = mockRes()
    await handler({ method: 'GET', headers: {}, query: { name: 'alice' } }, res)
    expect(res.statusCode).toBe(404)
    expect(res.body).toEqual({ names: {} })
  })

  it('returns empty names when name is missing or duplicated as an array', async () => {
    const r1 = mockRes()
    await handler({ method: 'GET', headers: {}, query: {} }, r1)
    expect(r1.statusCode).toBe(200)
    expect(r1.body).toEqual({ names: {} })

    const r2 = mockRes()
    await handler({ method: 'GET', headers: {}, query: { name: ['alice', 'bob'] } }, r2)
    expect(r2.statusCode).toBe(200)
    expect(r2.body).toEqual({ names: {} })

    const r3 = mockRes()
    await handler({ method: 'GET', headers: {}, query: { name: 'alice\u0000' } }, r3)
    expect(r3.statusCode).toBe(200)
    expect(r3.body).toEqual({ names: {} })
    expect(models.user.findUnique).not.toHaveBeenCalled()
  })

  it('returns lowercase pubkey and relays for a matched user', async () => {
    const pubkeyUpper = 'A'.repeat(64)
    models.user.findUnique.mockResolvedValue({
      name: 'Alice',
      nostrPubkey: pubkeyUpper,
      nostrRelays: [{ nostrRelayAddr: 'wss://nos.lol' }]
    })
    const res = mockRes()
    await handler({ method: 'GET', headers: {}, query: { name: 'alice' } }, res)
    expect(res.statusCode).toBe(200)
    expect(res.body).toEqual({
      names: { alice: 'a'.repeat(64) },
      relays: { ['a'.repeat(64)]: ['wss://nos.lol'] }
    })
  })
})

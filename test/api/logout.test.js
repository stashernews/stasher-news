/* eslint-env jest */
// Logout ends the signed-in account's session in the browser: that account's
// parked credential is expired and the account leaves the list, so restoring
// the pointer cannot bring it back. The session cookie becomes an anonymous
// token while other parked accounts remain, and is expired with everything
// else when the last account leaves.
jest.mock('next-auth/jwt', () => ({
  encode: jest.fn(),
  decode: jest.fn(),
  getToken: jest.fn()
}))

const path = require('path')
const ROOT = path.join(__dirname, '..', '..')

const b64Encode = obj => Buffer.from(JSON.stringify(obj)).toString('base64')
const b64Decode = s => JSON.parse(Buffer.from(s, 'base64'))

describe('logout', () => {
  // A parked credential 'jwt-<id>' decodes to account <id>. getToken answers
  // with whatever the request's effective session cookie holds.
  const run = async (buildCookies, method = 'POST') => {
    jest.resetModules()
    process.env.NEXTAUTH_SECRET = 'test-secret'
    const auth = require(`${ROOT}/lib/auth`)
    const { encode, decode, getToken } = require('next-auth/jwt')
    encode.mockImplementation(async ({ token }) => 'anon-' + JSON.stringify(token))
    decode.mockImplementation(async ({ token }) => ({ id: Number(token.replace('jwt-', '')), exp: Date.now() / 1000 + 3600 }))
    getToken.mockImplementation(async ({ req, cookieName }) => (req.cookies[cookieName]
      ? { id: Number(req.cookies[cookieName].replace('jwt-', '')) }
      : null))
    const handler = require(`${ROOT}/pages/api/logout`).default

    const headers = []
    const res = {
      appendHeader: (name, value) => headers.push([name, value]),
      setHeader: (name, value) => headers.push([name, value]),
      status: code => ({ end: () => code })
    }
    const status = await handler({ method, cookies: buildCookies(auth) }, res)
    const setCookies = headers.filter(([name]) => name === 'Set-Cookie').map(([, value]) => value)
    // the last header for a name is the one the browser ends up with
    const last = prefix => setCookies.filter(c => c.startsWith(prefix)).pop()
    const lastValue = prefix => setCookies.filter(c => c.startsWith(prefix) && !c.includes('Max-Age=0')).pop()
    // the value of the last cookie set for a name, as the browser would read it
    const lastValueOf = prefix => decodeURIComponent(last(prefix).slice(prefix.length).split(';')[0])
    return { auth, status, setCookies, last, lastValue, lastValueOf, encode }
  }

  test('ends the signed-in account and keeps the other parked accounts', async () => {
    const { auth, status, last, lastValue, lastValueOf, encode } = await run(auth => ({
      [auth.MULTI_AUTH_POINTER]: '42',
      [auth.MULTI_AUTH_LIST]: b64Encode([{ id: 7, name: 'parked' }, { id: 42, name: 'current' }]),
      [auth.MULTI_AUTH_JWT(7)]: 'jwt-7',
      [auth.MULTI_AUTH_JWT(42)]: 'jwt-42',
      [auth.SESSION_COOKIE]: 'jwt-42'
    }))
    expect(status).toBe(204)
    // the session cookie becomes an anonymous token, not an expiry
    const sessionCookie = last(`${auth.SESSION_COOKIE}=`)
    expect(sessionCookie).not.toContain('Max-Age=0')
    expect(lastValueOf(`${auth.SESSION_COOKIE}=`)).toBe('anon-{"anon":true}')
    expect(encode).toHaveBeenCalledWith({ token: { anon: true }, secret: 'test-secret' })
    expect(last(`${auth.MULTI_AUTH_JWT(42)}=`)).toContain('Max-Age=0')
    expect(last(`${auth.MULTI_AUTH_JWT(7)}=`)).not.toContain('Max-Age=0')
    expect(last(`${auth.MULTI_AUTH_POINTER}=`)).toContain(`=${auth.MULTI_AUTH_ANON};`)
    const list = lastValue(`${auth.MULTI_AUTH_LIST}=`)
    const value = decodeURIComponent(list.slice(auth.MULTI_AUTH_LIST.length + 1).split(';')[0])
    expect(b64Decode(value)).toEqual([{ id: 7, name: 'parked' }])
  })

  test('also removes the list and the pointer when the last account leaves', async () => {
    const { auth, status, last } = await run(auth => ({
      [auth.MULTI_AUTH_POINTER]: '42',
      [auth.MULTI_AUTH_LIST]: b64Encode([{ id: 42, name: 'current' }]),
      [auth.MULTI_AUTH_JWT(42)]: 'jwt-42',
      [auth.SESSION_COOKIE]: 'jwt-42'
    }))
    expect(status).toBe(204)
    for (const prefix of [`${auth.SESSION_COOKIE}=`, `${auth.MULTI_AUTH_JWT(42)}=`, `${auth.MULTI_AUTH_LIST}=`, `${auth.MULTI_AUTH_POINTER}=`]) {
      expect(last(prefix)).toContain('Max-Age=0')
    }
  })

  test('sets no cookie when nobody is signed in', async () => {
    const { status, setCookies } = await run(auth => ({ [auth.MULTI_AUTH_POINTER]: auth.MULTI_AUTH_ANON }))
    expect(status).toBe(204)
    expect(setCookies.filter(c => !c.includes('Max-Age=0'))).toEqual([])
  })

  test('refuses methods other than POST', async () => {
    const { status } = await run(() => ({}), 'GET')
    expect(status).toBe(405)
  })

  test('treats a corrupt list as empty and clears the session with it', async () => {
    const { auth, status, last } = await run(auth => ({
      [auth.MULTI_AUTH_POINTER]: '42',
      [auth.MULTI_AUTH_LIST]: '!!!not-base64-json!!!',
      [auth.MULTI_AUTH_JWT(42)]: 'jwt-42',
      [auth.SESSION_COOKIE]: 'jwt-42'
    }))
    expect(status).toBe(204)
    for (const prefix of [`${auth.SESSION_COOKIE}=`, `${auth.MULTI_AUTH_LIST}=`, `${auth.MULTI_AUTH_POINTER}=`]) {
      expect(last(prefix)).toContain('Max-Age=0')
    }
  })

  test('drops a list entry whose parked credential is missing', async () => {
    const { auth, status, last } = await run(auth => ({
      [auth.MULTI_AUTH_POINTER]: '42',
      [auth.MULTI_AUTH_LIST]: b64Encode([{ id: 7, name: 'no-credential' }, { id: 42, name: 'current' }]),
      [auth.MULTI_AUTH_JWT(42)]: 'jwt-42',
      [auth.SESSION_COOKIE]: 'jwt-42'
    }))
    expect(status).toBe(204)
    // 7 has no credential cookie, so it cannot survive: the list empties out
    for (const prefix of [`${auth.SESSION_COOKIE}=`, `${auth.MULTI_AUTH_LIST}=`, `${auth.MULTI_AUTH_POINTER}=`]) {
      expect(last(prefix)).toContain('Max-Age=0')
    }
  })
})

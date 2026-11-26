import * as cookie from 'cookie'
import { encode as encodeJWT, getToken } from 'next-auth/jwt'
import { multiAuthMiddleware, cookieOptions, MULTI_AUTH_ANON, MULTI_AUTH_JWT, MULTI_AUTH_LIST, MULTI_AUTH_POINTER, SESSION_COOKIE } from '@/lib/auth'

// Ends the signed-in account's session in this browser: that account's parked
// credential is expired and it leaves the list, so it cannot be resumed here
// without signing in again. Other parked accounts stay available. The session
// cookie becomes an anonymous token when accounts remain parked, because the
// session machinery requires one to be present and would otherwise reset every
// parked account on the next request; when none remain it is expired too.
export default async (req, res) => {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST')
    return res.status(405).end()
  }

  // resolve the account the way every session-resolving request does
  req = await multiAuthMiddleware(req, res)
  const token = await getToken({ req, cookieName: SESSION_COOKIE })
  if (!token?.id) {
    // nobody is signed in: nothing to end
    return res.status(204).end()
  }
  const userId = Number(token.id)

  const clear = httpOnly => cookieOptions({ req, maxAge: 0, httpOnly })
  // appended after the middleware's own headers, so these are the ones applied
  res.appendHeader('Set-Cookie', cookie.serialize(MULTI_AUTH_JWT(userId), '', clear(true)))

  let accounts
  try {
    accounts = req.cookies[MULTI_AUTH_LIST] ? b64Decode(req.cookies[MULTI_AUTH_LIST]) : []
  } catch (err) {
    // corrupt list cookie: treat as empty
    accounts = []
  }
  // keep the other accounts whose parked credential is still present
  accounts = Array.isArray(accounts)
    ? accounts.filter(entry => entry && Number(entry.id) !== userId && req.cookies[MULTI_AUTH_JWT(entry.id)])
    : []

  if (accounts.length === 0) {
    // last account: remove the list, the pointer and the session as well
    res.appendHeader('Set-Cookie', cookie.serialize(MULTI_AUTH_LIST, '', clear(false)))
    res.appendHeader('Set-Cookie', cookie.serialize(MULTI_AUTH_POINTER, '', clear(false)))
    res.appendHeader('Set-Cookie', cookie.serialize(SESSION_COOKIE, '', clear(true)))
    return res.status(204).end()
  }

  // the session machinery needs a session cookie: hand back an anonymous one
  // so the parked accounts above survive the next consistency check
  const anonOptions = cookieOptions({ req, httpOnly: true })
  res.appendHeader('Set-Cookie', cookie.serialize(SESSION_COOKIE, await encodeJWT({ token: { anon: true }, secret: process.env.NEXTAUTH_SECRET }), anonOptions))
  const jsOptions = { ...cookieOptions({ req }), httpOnly: false }
  res.appendHeader('Set-Cookie', cookie.serialize(MULTI_AUTH_LIST, b64Encode(accounts), jsOptions))
  res.appendHeader('Set-Cookie', cookie.serialize(MULTI_AUTH_POINTER, MULTI_AUTH_ANON, jsOptions))
  return res.status(204).end()
}

const b64Encode = obj => Buffer.from(JSON.stringify(obj)).toString('base64')
const b64Decode = s => JSON.parse(Buffer.from(s, 'base64'))

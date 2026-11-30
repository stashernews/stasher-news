import { getToken } from 'next-auth/jwt'
import { isAnonPlaceholderId } from '@/lib/anon-principal'
import { domainBoundSession } from '@/lib/domain-session'

// Resolve the acting session for a route that reads the JWT directly. This is
// deliberately stricter than getToken(): the anonymous placeholder is not an
// account, and a custom-domain token must still satisfy the jwt callback's
// host/ACTIVE/domainId/tokenVersion checks. Cookie-authenticated routes pass
// cookieOnly so an Authorization: Bearer token is never treated as a session.
export async function getValidatedSessionToken (req, { cookieOnly = false, ...options } = {}) {
  const token = await getToken({
    req: cookieOnly
      ? { cookies: req.cookies, headers: { cookie: req.headers?.cookie } }
      : req,
    ...options
  })
  if (!token || isAnonPlaceholderId(token.id)) return null
  try {
    return await domainBoundSession(token, req)
  } catch {
    return null
  }
}

import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import * as cookie from 'cookie'
import { secureCookie, cookieOptions } from '@/lib/auth'

const BIND_CONTEXT = 'email-auth-bind'

export const EMAIL_BIND_COOKIE = secureCookie('email-auth-bind')

function authSecret () {
  const secret = process.env.NEXTAUTH_SECRET ?? process.env.AUTH_SECRET
  if (!secret) throw new Error('NEXTAUTH_SECRET is required to bind email codes')
  return secret
}

// NextAuth stores sha256(token + secret) in verification_requests and hands
// that stored hash to the adapter. The bind cookie ties that hash to the
// browser that requested the code.
export function emailBindHash (token, secret = authSecret()) {
  return createHash('sha256').update(`${token}${secret}`).digest('hex')
}

export function emailBindValue (identifier, tokenHash, secret = authSecret()) {
  return createHmac('sha256', secret)
    .update(`${BIND_CONTEXT}:${identifier}:${tokenHash}`)
    .digest('base64url')
}

export function emailBindMatches (stored, identifier, tokenHash, secret = authSecret()) {
  if (typeof stored !== 'string' || stored.length === 0) return false
  const expected = Buffer.from(emailBindValue(identifier, tokenHash, secret))
  const actual = Buffer.from(stored)
  return actual.length === expected.length && timingSafeEqual(actual, expected)
}

export function setEmailBindCookie (res, req, identifier, tokenHash, maxAge, secret) {
  res.appendHeader('Set-Cookie', cookie.serialize(
    EMAIL_BIND_COOKIE,
    emailBindValue(identifier, tokenHash, secret),
    cookieOptions({ req, maxAge })
  ))
}

export function clearEmailBindCookie (res, req) {
  res.appendHeader('Set-Cookie', cookie.serialize(
    EMAIL_BIND_COOKIE,
    '',
    cookieOptions({ req, maxAge: 0 })
  ))
}

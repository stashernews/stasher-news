import prisma from '@/api/models'
import { emailBindHash, setEmailBindCookie } from '@/lib/email-bind'

// Dev-only companion to `sndev login`: sets the browser-bound email cookie the
// real send path uses before redirecting to the callback. Unavailable in
// production and requires an unexpired CLI-issued token on the local origin.
const NYM_PATTERN = /^[A-Za-z0-9_-]+$/
const TOKEN_PATTERN = /^[a-f0-9]{64}$/

function isLoopbackHost (host) {
  const value = String(host || '').toLowerCase()
  return value === 'localhost' || value.startsWith('localhost:') ||
    value === '127.0.0.1' || value.startsWith('127.0.0.1:') ||
    value === '[::1]' || value.startsWith('[::1]:')
}

export default async function handler (req, res) {
  if (process.env.NODE_ENV === 'production' || !isLoopbackHost(req.headers?.host)) {
    return res.status(404).end()
  }

  const nym = typeof req.query?.nym === 'string' ? req.query.nym : ''
  if (!NYM_PATTERN.test(nym)) {
    return res.status(400).json({ status: 'ERROR', reason: 'invalid nym' })
  }

  const secret = process.env.NEXTAUTH_SECRET
  if (!secret) {
    return res.status(500).json({ status: 'ERROR', reason: 'NEXTAUTH_SECRET is required' })
  }

  const email = `${nym}@sndev.team`
  const token = typeof req.query?.token === 'string' ? req.query.token : ''
  if (!TOKEN_PATTERN.test(token)) return res.status(404).end()
  const tokenHash = emailBindHash(token, secret)
  const issued = await prisma.verificationToken.findFirst({
    where: { identifier: email, token: tokenHash, expires: { gt: new Date() } },
    select: { id: true }
  })
  if (!issued) return res.status(404).end()

  setEmailBindCookie(res, req, email, tokenHash, 300, secret)
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('Referrer-Policy', 'no-referrer')
  return res.redirect(
    302,
    `/api/auth/callback/email?token=${token}&email=${encodeURIComponent(email)}`
  )
}

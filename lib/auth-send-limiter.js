import { rateLimit } from '@/lib/rate-limit'
import { limitSubject, subjectRateLimit } from '@/lib/limit-subject'

// Magic-code email send throttling (audit B-3). /api/auth/* is deliberately
// NOT invite-gated, so this is the only brake on an unauthenticated attacker
// exhausting the SMTP provider quota (breaking all email login site-wide) or
// mail-bombing arbitrary inboxes from our domain.
//
// Two buckets, both via the shared in-memory limiter:
//   - per-subject burst: catches scripted send floods from one source (per
//     client address on clearnet; the onion mirror gets a larger shared budget
//     because every Tor visitor arrives as one address).
//   - per-identifier cooldown: caps mail to one address; enforced SILENTLY by
//     the caller (resolve without sending — same anti-enumeration posture as
//     the existing signin-cookie/no-user silent drop) so it is not an oracle.
export const AUTH_EMAIL_IP_LIMIT = Number(process.env.AUTH_EMAIL_IP_LIMIT) || 3
export const AUTH_EMAIL_IP_LIMIT_ONION = Number(process.env.AUTH_EMAIL_IP_LIMIT_ONION) || AUTH_EMAIL_IP_LIMIT * 10
export const AUTH_EMAIL_IP_WINDOW_MS = Number(process.env.AUTH_EMAIL_IP_WINDOW_MS) || 15 * 60_000
export const AUTH_EMAIL_IDENTIFIER_LIMIT = Number(process.env.AUTH_EMAIL_IDENTIFIER_LIMIT) || 5
export const AUTH_EMAIL_IDENTIFIER_WINDOW_MS = Number(process.env.AUTH_EMAIL_IDENTIFIER_WINDOW_MS) || 60 * 60_000

export function checkEmailSendAllowance ({ identifier, headers, socketAddress }) {
  const ipRl = subjectRateLimit({
    name: 'auth-email-ip',
    subject: limitSubject({ headers, socketAddress }),
    limit: AUTH_EMAIL_IP_LIMIT,
    onionLimit: AUTH_EMAIL_IP_LIMIT_ONION,
    windowMs: AUTH_EMAIL_IP_WINDOW_MS
  })
  if (!ipRl.allowed) return 'ip'

  const key = String(identifier ?? '').trim().toLowerCase()
  const idRl = rateLimit({
    key: `auth-email-id:${key}`,
    limit: AUTH_EMAIL_IDENTIFIER_LIMIT,
    windowMs: AUTH_EMAIL_IDENTIFIER_WINDOW_MS
  })
  if (!idRl.allowed) return 'identifier'

  return null
}

// Recovery-phrase pubkey signup throttle. Phrase signup is the only
// account-creation path that costs an attacker nothing — email costs an
// inbox — so this is the bot-farm brake. Consumed by the NextAuth provider.
export const AUTH_PUBKEY_SIGNUP_LIMIT = Number(process.env.AUTH_PUBKEY_SIGNUP_LIMIT) || 5
export const AUTH_PUBKEY_SIGNUP_LIMIT_ONION = Number(process.env.AUTH_PUBKEY_SIGNUP_LIMIT_ONION) || AUTH_PUBKEY_SIGNUP_LIMIT * 10
export const AUTH_PUBKEY_SIGNUP_WINDOW_MS = Number(process.env.AUTH_PUBKEY_SIGNUP_WINDOW_MS) || 60 * 60_000

export function checkPubkeySignupAllowance ({ headers, socketAddress }) {
  return subjectRateLimit({
    name: 'auth-signup-ip',
    subject: limitSubject({ headers, socketAddress }),
    limit: AUTH_PUBKEY_SIGNUP_LIMIT,
    onionLimit: AUTH_PUBKEY_SIGNUP_LIMIT_ONION,
    windowMs: AUTH_PUBKEY_SIGNUP_WINDOW_MS
  }).allowed
}

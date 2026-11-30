import { rateLimit } from '@/lib/rate-limit'
import { logWarn } from '@/lib/logger'
import { clientIp } from '@/lib/client-ip'
import { isOnionOriginUrl } from '@/lib/safe-url'
import { USER_ID } from '@/lib/constants'

// True for a request whose Host is the configured onion-mirror address
// (ONION_HOST, set by the onion overlay; Caddy preserves the original Host).
// The Host is not unforgeable: the production mirror listener
// (docker/caddy/Caddyfile.prod, http://:8081) is host-agnostic, so a Tor
// client can present any Host. What holds is that a forged Host cannot buy a
// larger budget. A mirror visitor presenting a clearnet Host falls to the
// `address` subject, and because every Tor visitor reaches the app as
// 127.0.0.1 that is one shared bucket at the per-address limit, which is
// lower than the onion budget (each *_ONION default is 10 times its
// per-address limit). So the property the classification relies on is "the
// onion budget is never below the per-address limit"; an operator who
// overrides an *_ONION value below its per-address limit reopens the
// difference. The two buckets are independent, though: a Tor client that
// alternates between the onion Host and any other Host draws on both. Both
// are shared by all of Tor, so the anonymous capacity reachable from Tor is
// the onion budget plus the per-address budget.
// X-Forwarded-Host is client-settable and deliberately ignored.
export function isIngressOnion (headers = {}) {
  const host = typeof headers?.host === 'string' ? headers.host.trim().toLowerCase() : ''
  return host !== '' && isOnionOriginUrl(`http://${host}/`, process.env.ONION_HOST)
}

// What a per-address limit counts against:
//   address — a clearnet request: its client address (today's behaviour)
//   account — a signed-in mirror request: counted per account
//   onion   — any other mirror request: one budget shared by all of Tor,
//             because every Tor visitor reaches the app as 127.0.0.1
export function limitSubject ({ me, headers, socketAddress } = {}) {
  if (isIngressOnion(headers)) {
    // only a positive integer account id (that is not the anonymous
    // placeholder) keys an account; anything else shares the Tor-wide onion
    // bucket, so a non-numeric id can never produce a `user:NaN` key
    const n = Number(me?.id)
    if (Number.isInteger(n) && n > 0 && n !== USER_ID.anon) return { kind: 'account', key: `user:${n}` }
    return { kind: 'onion', key: 'onion' }
  }
  return { kind: 'address', key: clientIp(headers, socketAddress) }
}

const LOG_INTERVAL_MS = 60_000
const lastLogged = new Map()

// rateLimit keyed on a subject. An onion subject uses onionLimit. A refusal is
// logged with the limiter name and the subject kind, never the address, at
// most once per limiter and kind per minute.
export function subjectRateLimit ({ name, subject, limit, onionLimit = limit, windowMs }) {
  const onion = subject.kind === 'onion'
  const rl = rateLimit({ key: `${name}:${subject.key}`, limit: onion ? onionLimit : limit, windowMs })
  if (!rl.allowed) {
    const logKey = `${name}:${subject.kind}`
    const now = Date.now()
    if (!lastLogged.has(logKey) || now - lastLogged.get(logKey) >= LOG_INTERVAL_MS) {
      lastLogged.set(logKey, now)
      logWarn({ limiter: name, subject: subject.kind }, 'rate limit refused')
    }
  }
  return rl
}

export function __resetSubjectLogsForTests () {
  lastLogged.clear()
}

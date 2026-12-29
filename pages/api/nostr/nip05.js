import models from '@/api/models'
import { isAuthProviderEnabled } from '@/lib/authProviderEnv'
import { limitSubject, subjectRateLimit } from '@/lib/limit-subject'

function setNip05Headers (res) {
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS')
  res.setHeader('Cache-Control', 'no-cache, max-age=0, must-revalidate')
}

export default async function Nip05 (req, res) {
  setNip05Headers(res)

  if (req.method === 'OPTIONS') {
    return res.status(204).end()
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return res.status(405).json({ names: {} })
  }
  if (!isAuthProviderEnabled('nostr')) {
    return res.status(404).json({ names: {} })
  }

  const rl = subjectRateLimit({
    name: 'nip05',
    subject: limitSubject({ headers: req.headers, socketAddress: req.socket?.remoteAddress }),
    limit: 120,
    onionLimit: 600,
    windowMs: 60_000
  })
  if (!rl.allowed) {
    return res.status(429).json({ names: {} })
  }

  const rawName = req.query?.name
  if (typeof rawName !== 'string') {
    return res.status(200).json({ names: {} })
  }
  const name = rawName.trim()
  if (!/^[\w_]{1,64}$/.test(name)) {
    return res.status(200).json({ names: {} })
  }

  const user = await models.user.findUnique({
    where: { name },
    select: {
      name: true,
      nostrPubkey: true,
      nostrRelays: { select: { nostrRelayAddr: true } }
    }
  })

  if (!user || !user.nostrPubkey) {
    return res.status(200).json({ names: {} })
  }

  const pubkey = user.nostrPubkey.toLowerCase()
  const names = { [user.name.toLowerCase()]: pubkey }
  const relayList = (user.nostrRelays || []).map(r => r.nostrRelayAddr).filter(Boolean)
  const payload = relayList.length
    ? { names, relays: { [pubkey]: relayList } }
    : { names }

  return res.status(200).json(payload)
}

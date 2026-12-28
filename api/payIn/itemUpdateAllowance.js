import { rateLimit } from '@/lib/rate-limit'
import { GqlInputError } from '@/lib/error'

function parsePositiveInt (raw, fallback) {
  const n = Number(raw)
  return Number.isInteger(n) && n > 0 ? n : fallback
}

export const ITEM_UPDATE_LIMIT = parsePositiveInt(process.env.ITEM_UPDATE_LIMIT, 20)
export const ITEM_UPDATE_WINDOW_MS = parsePositiveInt(process.env.ITEM_UPDATE_WINDOW_MS, 10 * 60_000)
export const BIO_UPDATE_LIMIT = parsePositiveInt(process.env.BIO_UPDATE_LIMIT, 5)
export const BIO_UPDATE_WINDOW_MS = parsePositiveInt(process.env.BIO_UPDATE_WINDOW_MS, 10 * 60_000)

export function assertItemUpdateAllowance ({ userId, isBio = false }) {
  const rl = rateLimit({
    key: isBio ? `bio-update:${userId}` : `item-update:${userId}`,
    limit: isBio ? BIO_UPDATE_LIMIT : ITEM_UPDATE_LIMIT,
    windowMs: isBio ? BIO_UPDATE_WINDOW_MS : ITEM_UPDATE_WINDOW_MS
  })
  if (!rl.allowed) {
    throw new GqlInputError(isBio ? 'too many bio updates, try again shortly' : 'too many item edits, try again shortly')
  }
}

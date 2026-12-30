// Turf premium and discount grid helpers (pure, client- and server-safe).
//
// Turf owners adjust the site-wide posting/reply fee with a signed amount
// stored in Sub.postPremiumPiconeros / Sub.commentPremiumPiconeros: positive
// is a premium added on top, negative is a discount taken off the owner's
// share. The adjustment grid is 0.1 mXMR (1e8 piconeros); the discount limits
// are 0.3 mXMR for posts and 0.2 mXMR for replies.
//
// A discount never takes the fee to zero: the server and the client receipts
// both drop an adjustment that would bring the kind's site-wide fee to zero
// or below, charging the site-wide fee instead.

export const PREMIUM_STEP_PICONEROS = 100_000_000n
export const MAX_TURF_PREMIUM_PICONEROS = 10_000_000_000n
export const MAX_TURF_POST_DISCOUNT_PICONEROS = 300_000_000n
export const MAX_TURF_COMMENT_DISCOUNT_PICONEROS = 200_000_000n

export function maxTurfDiscountPiconeros (kind) {
  return kind === 'comment' ? MAX_TURF_COMMENT_DISCOUNT_PICONEROS : MAX_TURF_POST_DISCOUNT_PICONEROS
}

// Deepest allowed adjustment on the grid: the largest 0.1 mXMR step strictly
// below the site-wide fee, bounded by the kind's static limit. Zero when the
// fee leaves no room for a discount.
export function lowestPremiumPiconeros (floorPiconeros, kind) {
  const floor = BigInt(floorPiconeros ?? 0n)
  const belowFee = (floor - 1n) / PREMIUM_STEP_PICONEROS * PREMIUM_STEP_PICONEROS
  const limit = maxTurfDiscountPiconeros(kind)
  const deepest = belowFee < limit ? belowFee : limit
  return -deepest
}

export function discountTakesFeeToZero (premiumPiconeros, floorPiconeros) {
  return BigInt(floorPiconeros) + BigInt(premiumPiconeros) <= 0n
}

// The adjustment as it will actually be charged: optionally clamped to the
// operator's premium cap and the kind's discount limit, then dropped (0n) if a
// discount would take the site-wide fee to zero or below.
export function effectivePremiumPiconeros (premiumPiconeros, floorPiconeros, capPiconeros, kind) {
  if (premiumPiconeros == null) return 0n
  let premium = BigInt(premiumPiconeros)
  if (capPiconeros != null) {
    premium = clampPremiumPiconeros(premium, BigInt(capPiconeros), kind)
  }
  return premium < 0n && discountTakesFeeToZero(premium, floorPiconeros) ? 0n : premium
}

export function clampPremiumPiconeros (premiumPiconeros, capPiconeros, kind) {
  const value = BigInt(premiumPiconeros)
  const lowest = -maxTurfDiscountPiconeros(kind)
  if (value < lowest) return lowest
  if (value > capPiconeros) return capPiconeros
  return value
}

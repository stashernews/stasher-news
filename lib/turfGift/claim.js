// Redeeming a turf gift voucher: extend a turf the user owns by the gift
// period, or create a new turf whose first period is already paid.

import { datePivot } from '@/lib/time'
import { territoryFeePiconeros } from '@/api/monero/territoryFee'
import { createTerritory, subOccWhere } from '@/api/payIn/lib/territory'
import { scheduleTerritoryBilling } from '@/api/payIn/lib/scheduleTerritoryBilling'

export class ClaimError extends Error {}

const PERIOD = { MONTHLY: { months: 1 }, YEARLY: { years: 1 } }

// A turf can take an extension when the user owns it, it bills monthly or
// yearly, it isn't archived, and no renewal or plan-change payment is in
// progress on it.
export function extendRefusal (sub, userId) {
  if (!sub || sub.userId !== userId) return 'you don\'t own that turf'
  if (sub.billingType === 'ONCE') return 'lifetime turfs never renew, so there\'s nothing to extend'
  if (sub.status === 'STOPPED') return 'archived turfs can\'t be extended'
  if (sub.billingStatus !== 'PAID') return 'this turf has a payment in progress; finish it first, then claim'
  return null
}

// The gift is added after any time already paid for, never overlapping it.
export function extendedUntil (sub, billingType, now = new Date()) {
  const base = sub.billPaidUntil && sub.billPaidUntil > now ? sub.billPaidUntil : now
  return datePivot(new Date(base), PERIOD[billingType])
}

// The campaign row is share-locked first (campaign, then voucher, the order
// campaign changes use), so a cancel or close can't change the campaign while
// a claim is in progress.
export async function claimGift (models, { giftId, userId, choice, subName, turf }) {
  return models.$transaction(async tx => {
    await tx.$queryRaw`
      SELECT c.id FROM "TurfGiftCampaign" c JOIN "TurfGift" g ON g."campaignId" = c.id
      WHERE g.id = ${giftId}
      FOR SHARE OF c`
    const [gift] = await tx.$queryRaw`
      SELECT g.*, c.status AS "campaignStatus", c."claimableAt", c."expiresAt", c.choices::text[] AS choices
      FROM "TurfGift" g JOIN "TurfGiftCampaign" c ON c.id = g."campaignId"
      WHERE g.id = ${giftId}
      FOR UPDATE OF g`
    const now = new Date()
    if (!gift || gift.userId !== userId) throw new ClaimError('gift not found')
    if (gift.redeemedAt) throw new ClaimError('this gift has already been claimed')
    if (gift.revokedAt || gift.campaignStatus !== 'ISSUED') throw new ClaimError('this gift is no longer available')
    if (now < gift.claimableAt) throw new ClaimError('this gift can\'t be claimed yet')
    if (now > gift.expiresAt) throw new ClaimError('this gift has expired')
    if (!gift.choices.includes(choice)) throw new ClaimError('this gift can\'t be used that way')

    const config = await tx.platformFeeConfig.findUnique({ where: { id: 1 } })
    const waivedPiconeros = territoryFeePiconeros(gift.billingType, config)
    let sub

    if (choice === 'EXTEND') {
      if (gift.billingType === 'ONCE') throw new ClaimError('a lifetime gift can only start a new turf')
      const target = await tx.sub.findUnique({ where: { name: subName ?? '' } })
      const refusal = extendRefusal(target, userId)
      if (refusal) throw new ClaimError(refusal)
      sub = await tx.sub.update({
        where: subOccWhere(target),
        data: {
          billPaidUntil: extendedUntil(target, gift.billingType, now),
          ...(target.status === 'GRACE' && { status: 'ACTIVE', statusUpdatedAt: now })
        }
      })
      await scheduleTerritoryBilling(tx, sub)
    } else {
      sub = await createTerritory(tx, {
        data: turf,
        billingType: gift.billingType,
        userId,
        billingStatus: 'PAID'
      })
    }

    await tx.turfGift.update({
      where: { id: gift.id },
      data: { redeemedAt: now, choice, subName: sub.name, waivedPiconeros }
    })
    return sub
  })
}

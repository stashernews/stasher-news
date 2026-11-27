import { GqlAuthenticationError, GqlInputError } from '@/lib/error'
import { validateSchema, territorySchema } from '@/lib/validate'
import { canonicalizeItemText } from '@/lib/url'
import { territoryFeePiconeros } from '@/api/monero/territoryFee'
import { userGifts } from '@/lib/turfGift/gifts'
import { claimGift, ClaimError, extendRefusal, extendedUntil } from '@/lib/turfGift/claim'
import { uploadIdsFromText, assertUploadsWithinFreeSize, throwOnExpiredUploads } from './upload'
import { assertHasWallet, zeroPremiumsIfDormant } from './sub'

async function giftById (models, userId, id) {
  return (await userGifts(models, userId)).find(g => g.id === Number(id))
}

async function claim (models, me, { giftId, choice, subName, ...turf }) {
  const gift = await giftById(models, me.id, giftId)
  if (!gift || gift.state !== 'CLAIMABLE') throw new GqlInputError('this gift is no longer available')

  let data
  if (choice === 'NEW_TURF') {
    const { billingAutoRenew, ...fields } = turf
    // a gift founds a new turf, so an archived turf's name counts as taken
    await validateSchema(territorySchema, { ...fields, billingType: gift.billingType }, { models, me, sub: {}, gift: true })
    data = { ...fields, billingAutoRenew: !!billingAutoRenew && gift.billingType !== 'ONCE' }
    if (data.desc) data.desc = canonicalizeItemText(data.desc)
    const uploadIds = uploadIdsFromText(data.desc)
    await throwOnExpiredUploads(uploadIds, { tx: models })
    await assertUploadsWithinFreeSize(uploadIds, { models })
    await assertHasWallet(models, me.id, 'register your Monero wallet first — posting fees, boosts, and revenue in your turf flow to it')
    zeroPremiumsIfDormant(data)
  }

  try {
    await claimGift(models, { giftId: Number(giftId), userId: me.id, choice, subName, turf: data })
  } catch (error) {
    if (error instanceof ClaimError) throw new GqlInputError(error.message)
    if (error.code === 'P2002') throw new GqlInputError('name taken')
    // the turf changed between reading it and extending it
    if (error.code === 'P2025') throw new GqlInputError('this turf just changed, try again')
    throw error
  }
  return await giftById(models, me.id, giftId)
}

export default {
  Query: {
    turfGifts: async (parent, args, { me, models }) => {
      if (!me) return []
      return await userGifts(models, me.id)
    }
  },
  Mutation: {
    claimTurfGift: async (parent, args, { me, models }) => {
      if (!me) throw new GqlAuthenticationError()
      return await claim(models, me, args)
    }
  },
  TurfGift: {
    campaign: gift => ({
      name: gift.campaignName,
      message: gift.campaignMessage,
      claimableAt: gift.claimableAt,
      expiresAt: gift.expiresAt,
      choices: gift.choices
    }),
    periodFeePiconeros: async (gift, args, ctx) => {
      ctx.feeConfig ??= ctx.models.platformFeeConfig.findUnique({ where: { id: 1 } })
      return territoryFeePiconeros(gift.billingType, await ctx.feeConfig)
    },
    extendable: async (gift, args, ctx) => (await ownTurfs(gift, ctx)).extendable,
    unextendable: async (gift, args, ctx) => (await ownTurfs(gift, ctx)).unextendable
  }
}

// The user's turfs split by whether this gift can extend them now.
async function ownTurfs (gift, { me, models }) {
  if (gift.state !== 'CLAIMABLE' || !gift.choices.includes('EXTEND')) return { extendable: [], unextendable: [] }
  const subs = await models.sub.findMany({ where: { userId: me.id }, orderBy: { billPaidUntil: 'asc' } })
  const extendable = []
  const unextendable = []
  for (const sub of subs) {
    const reason = gift.billingType === 'ONCE'
      ? 'a lifetime gift can only start a new turf'
      : extendRefusal(sub, me.id)
    if (reason) unextendable.push({ name: sub.name, reason })
    else {
      extendable.push({
        name: sub.name,
        billingType: sub.billingType,
        billPaidUntil: sub.billPaidUntil,
        extendedUntil: extendedUntil(sub, gift.billingType)
      })
    }
  }
  return { extendable, unextendable }
}

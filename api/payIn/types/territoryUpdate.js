import { PAID_ACTION_PAYMENT_METHODS, TERRITORY_PERIOD_COST } from '@/lib/constants'
import { needsCadenceFee, nextBillingWithGrace } from '@/lib/territory'
import { moneroUriAmountPiconeros } from '@/lib/format'
import { GqlInputError } from '@/lib/error'
import { territoryFeePiconeros } from '@/api/monero/territoryFee'
import { createPlatformFeeLeg } from '@/api/monero/ownerFeeLeg'
import { beginTerritoryBillingProposal } from '../lib/territoryBillingState'
import { scheduleTerritoryBilling } from '../lib/scheduleTerritoryBilling'
import { subOccWhere } from '../lib/territory'
import { assertUploadsWithinFreeSize, throwOnExpiredUploads } from '@/api/resolvers/upload'

export const anonable = false

export const paymentMethods = [
  PAID_ACTION_PAYMENT_METHODS.FEE_CREDIT,
  PAID_ACTION_PAYMENT_METHODS.REWARD_SATS,
  PAID_ACTION_PAYMENT_METHODS.PESSIMISTIC
]

function guardPendingUpdate (oldSub, billingType) {
  if (oldSub.pendingBillingExpiresAt != null) {
    throw new GqlInputError('finish the pending turf payment first')
  }
  if (oldSub.billingType !== billingType && oldSub.billingStatus === 'PENDING_FEE') {
    throw new GqlInputError('finish the pending turf payment first')
  }
}

function guardGraceBoundary (oldSub, now) {
  if (oldSub.status === 'STOPPED' || !oldSub.billPaidUntil) return
  const graceEnd = nextBillingWithGrace(oldSub)
  if (graceEnd && new Date(now) >= graceEnd) {
    throw new GqlInputError('turf coverage has expired')
  }
}

export async function getInitial (models, { oldName, billingType, uploadIds = [] }, { me }) {
  // StasherNews: turf descriptions cannot carry >10MB media (there is no
  // upload-fee path for turfs) and stale/deleted upload ids must fail with the
  // actionable "expired" error rather than saving a dead URL. Both checks run
  // before any subaddress draw.
  await throwOnExpiredUploads(uploadIds, { tx: models })
  await assertUploadsWithinFreeSize(uploadIds, { models })

  const oldSub = await models.sub.findUnique({
    where: {
      name: oldName
    }
  })
  if (!oldSub || oldSub.status === 'STOPPED') throw new GqlInputError('sub not found')
  if (Number(oldSub.userId) !== Number(me?.id)) throw new GqlInputError('you do not own this sub')
  guardPendingUpdate(oldSub, billingType)

  const prospect = {
    payInType: 'TERRITORY_UPDATE',
    userId: me?.id,
    piconeros: 0n
  }

  // cadence switch to a longer/once plan: charge the FULL new fee on-chain at the
  // switch; the new period starts at the end of the current paid coverage so the
  // remaining days are never double-charged.
  const cadenceFee = needsCadenceFee(oldSub, billingType)
  if (cadenceFee) {
    guardGraceBoundary(oldSub, new Date())
    if (oldSub.billingStatus !== 'PAID') throw new GqlInputError('payment request is unavailable')
    const config = await models.platformFeeConfig.findUnique({ where: { id: 1 } })
    if (!config) throw new GqlInputError('fee config not initialized')
    const cadencePiconeros = territoryFeePiconeros(billingType, config)
    if (cadencePiconeros <= 0n) throw new GqlInputError('fee config not initialized')
    const leg = await createPlatformFeeLeg(models, undefined, {
      me,
      feeType: 'TERRITORY_UPDATE',
      amountPiconeros: cadencePiconeros,
      description: `StasherNews turf ${oldSub.name} switch to ${billingType}`,
      subName: oldSub.name
    })
    prospect.moneroUri = leg.moneroUri
    prospect.moneroPaymentId = leg.paymentId
  }

  return prospect
}

export async function onBegin (tx, payInId, { oldName, billingType, uploadIds, ...data }) {
  const payIn = await tx.payIn.findUnique({ where: { id: payInId } })
  const oldSub = await tx.sub.findUnique({
    where: {
      name: oldName
    }
  })
  if (!payIn || !oldSub || oldSub.status === 'STOPPED') throw new GqlInputError('sub not found')
  if (Number(oldSub.userId) !== Number(payIn.userId)) throw new GqlInputError('you do not own this sub')
  guardPendingUpdate(oldSub, billingType)

  const cadenceFee = needsCadenceFee(oldSub, billingType)
  let feeLeg = null
  if (payIn.moneroPaymentId) {
    feeLeg = await tx.subFeePidMap.findUnique({ where: { paymentId: payIn.moneroPaymentId } })
  }

  if (!cadenceFee) {
    if (feeLeg || payIn.moneroUri || payIn.moneroPaymentId) {
      throw new GqlInputError('payment request is unavailable')
    }
    // yearly -> monthly: billPaidUntil stays; monthly billing begins once the
    // paid year ends (the territoryBilling worker picks up the new billingType)
    data.billingCost = TERRITORY_PERIOD_COST(billingType) // vestigial SN sats field
    if (billingType === 'ONCE') {
      data.billPaidUntil = null
      data.billingAutoRenew = false
    }
    if (data.billPaidUntil === null || data.billPaidUntil >= new Date()) {
      data.status = 'ACTIVE'
    }
    const updatedSub = await tx.sub.update({
      data: {
        ...data,
        billingType,
        subPayIn: {
          create: [{ payInId }]
        }
      },
      // optimistic concurrency control
      // make sure none of the relevant fields have changed since we fetched the sub
      where: {
        ...subOccWhere(oldSub),
        name: oldName,
        userId: payIn.userId
      }
    })
    await scheduleTerritoryBilling(tx, updatedSub)
    return updatedSub
  }

  guardGraceBoundary(oldSub, payIn.createdAt)
  if (oldSub.billingStatus !== 'PAID') throw new GqlInputError('payment request is unavailable')
  const config = await tx.platformFeeConfig.findUnique({ where: { id: 1 } })
  if (!config) throw new GqlInputError('fee config not initialized')
  const tariff = territoryFeePiconeros(billingType, config)
  const quote = moneroUriAmountPiconeros(payIn.moneroUri)
  const sameSub = feeLeg?.subName && feeLeg.subName.toLowerCase() === oldSub.name.toLowerCase()
  if (tariff <= 0n || quote == null || quote <= 0n || quote !== tariff ||
    !feeLeg || feeLeg.feeType !== 'TERRITORY_UPDATE' || feeLeg.ownerUserId != null ||
    feeLeg.amountPiconeros !== tariff || !sameSub) {
    throw new GqlInputError('payment request is unavailable')
  }

  const { billingAutoRenew = null, ...nonBilling } = data
  const updatedSub = await tx.sub.update({
    data: nonBilling,
    // optimistic concurrency control
    // make sure none of the relevant fields have changed since we fetched the sub
    where: {
      ...subOccWhere(oldSub),
      name: oldName,
      userId: payIn.userId
    }
  })
  return await beginTerritoryBillingProposal(tx, updatedSub, payIn, {
    billingType,
    billingAutoRenew: billingType === 'ONCE' ? false : billingAutoRenew
  })
}

export async function describe (models, payInId) {
  const payIn = await models.payIn.findUnique({ where: { id: payInId }, include: { subPayIn: true, pessimisticEnv: true } })
  const subName = payIn.subPayIn?.subName || payIn.pessimisticEnv?.args?.name
  return `SN: update territory billing ${subName}`
}

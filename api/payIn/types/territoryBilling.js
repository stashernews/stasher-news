import { PAID_ACTION_PAYMENT_METHODS } from '@/lib/constants'
import { moneroUriAmountPiconeros } from '@/lib/format'
import { GqlInputError } from '@/lib/error'
import { nextBillingWithGrace } from '@/lib/territory'
import { territoryFeePiconeros } from '@/api/monero/territoryFee'
import { createPlatformFeeLeg } from '@/api/monero/ownerFeeLeg'
import { beginTerritoryBillingProposal } from '../lib/territoryBillingState'

// StasherNews territory billing/renewal. Same shape as territoryCreate
// but for an existing Sub at renewal: issues an integrated fee invoice, emits the
// fee URI, and stores a pending proposal until the rewardsWalletObserver observes
// the fee. The live plan and paid coverage stay untouched at issuance.

export const anonable = false

export const paymentMethods = [
  PAID_ACTION_PAYMENT_METHODS.FEE_CREDIT,
  PAID_ACTION_PAYMENT_METHODS.REWARD_SATS,
  PAID_ACTION_PAYMENT_METHODS.PESSIMISTIC
]

async function feeConfig (models) {
  const config = await models.platformFeeConfig.findUnique({ where: { id: 1 } })
  if (!config) throw new GqlInputError('fee config not initialized')
  return config
}

async function assertRenewalEligibility (sub, expectedBillingType) {
  if (!sub) throw new GqlInputError('sub not found')
  if (sub.billingType === 'ONCE') throw new GqlInputError('Cannot bill a ONCE territory')
  if (expectedBillingType != null && sub.billingType !== expectedBillingType) {
    throw new GqlInputError('payment request is unavailable')
  }
  const compatibility = sub.billingStatus === 'PENDING_FEE' && sub.billingPayInId == null
  if (sub.pendingBillingExpiresAt != null) throw new GqlInputError('finish the pending turf payment first')
  if (sub.billingStatus === 'PENDING_FEE' && !compatibility) {
    throw new GqlInputError('finish the pending turf payment first')
  }
  if (!compatibility) {
    if (sub.status === 'GRACE') {
      const graceEnd = nextBillingWithGrace(sub)
      if (!graceEnd || new Date() >= graceEnd) throw new GqlInputError('turf coverage has expired')
    } else if (sub.status !== 'STOPPED') {
      throw new GqlInputError('payment request is unavailable')
    }
  }
  return compatibility
}

export async function getInitial (models, { name, expectedBillingType }, { me }) {
  const sub = await models.sub.findUnique({ where: { name } })
  if (!sub || Number(sub.userId) !== Number(me?.id)) throw new GqlInputError('you do not own this sub')
  await assertRenewalEligibility(sub, expectedBillingType)
  const config = await feeConfig(models)
  const fee = territoryFeePiconeros(sub.billingType, config)
  if (fee <= 0n) throw new GqlInputError('fee config not initialized')
  // A NEW invoice (and pid) per renewal — never a reused per-turf pid.
  const leg = await createPlatformFeeLeg(models, undefined, {
    me,
    feeType: 'TERRITORY_BILLING',
    amountPiconeros: fee,
    description: `StasherNews territory ${name} renewal (${sub.billingType})`,
    subName: name
  })
  return {
    payInType: 'TERRITORY_BILLING',
    userId: me?.id,
    piconeros: 0n,
    moneroUri: leg.moneroUri,
    moneroPaymentId: leg.paymentId
  }
}

export async function onBegin (tx, payInId, { name, expectedBillingType }) {
  const payIn = await tx.payIn.findUnique({ where: { id: payInId } })
  const sub = await tx.sub.findUnique({ where: { name } })
  if (!payIn || !sub) throw new GqlInputError('payment request is unavailable')
  if (Number(sub.userId) !== Number(payIn.userId)) throw new GqlInputError('you do not own this sub')
  if (sub.billingType === 'ONCE') throw new GqlInputError('Cannot bill a ONCE territory')
  if (expectedBillingType != null && sub.billingType !== expectedBillingType) {
    throw new GqlInputError('payment request is unavailable')
  }

  const compatibility = sub.billingStatus === 'PENDING_FEE' && sub.billingPayInId == null
  if (sub.pendingBillingExpiresAt != null) throw new GqlInputError('finish the pending turf payment first')
  if (sub.billingStatus === 'PENDING_FEE' && !compatibility) {
    throw new GqlInputError('finish the pending turf payment first')
  }
  if (!compatibility) {
    if (sub.status === 'GRACE') {
      const graceEnd = nextBillingWithGrace(sub)
      if (!graceEnd || new Date(payIn.createdAt) >= graceEnd) throw new GqlInputError('turf coverage has expired')
    } else if (sub.status !== 'STOPPED') {
      throw new GqlInputError('payment request is unavailable')
    }
  }

  const config = await feeConfig(tx)
  const tariff = territoryFeePiconeros(sub.billingType, config)
  const quote = moneroUriAmountPiconeros(payIn.moneroUri)
  if (tariff <= 0n || quote == null || quote <= 0n || quote !== tariff) {
    throw new GqlInputError('payment request is unavailable')
  }
  if (payIn.moneroPaymentId) {
    const feeLeg = await tx.subFeePidMap.findUnique({ where: { paymentId: payIn.moneroPaymentId } })
    const sameSub = feeLeg?.subName && feeLeg.subName.toLowerCase() === sub.name.toLowerCase()
    if (!feeLeg || feeLeg.feeType !== 'TERRITORY_BILLING' || feeLeg.ownerUserId != null ||
      feeLeg.amountPiconeros !== tariff || !sameSub) {
      throw new GqlInputError('payment request is unavailable')
    }
  }

  return await beginTerritoryBillingProposal(tx, sub, payIn, {
    billingType: sub.billingType,
    billingAutoRenew: null
  })
}

export async function describe (models, payInId) {
  const payIn = await models.payIn.findUnique({ where: { id: payInId }, include: { subPayIn: true, pessimisticEnv: true } })
  const subName = payIn.subPayIn?.subName || payIn.pessimisticEnv?.args?.name
  return `SN: billing for territory ${subName}`
}

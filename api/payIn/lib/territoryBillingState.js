import { TERRITORY_PERIOD_COST } from '@/lib/constants'
import { alert } from '@/lib/alert'
import { moneroUriAmountPiconeros } from '@/lib/format'
import { logError } from '@/lib/logger'
import {
  nextBilling,
  nextBillingWithGrace,
  REQUEST_ANCHORED_FEE_TYPES,
  territoryBillingProposalDeadline
} from '@/lib/territory'
import { subOccWhere } from '@/api/payIn/lib/territory'
import { replaceTerritoryBillingJob, scheduleTerritoryBilling } from '@/api/payIn/lib/scheduleTerritoryBilling'

// Lock the Sub row before any pending billing state transition or queue
// decision. The lock is held by the caller's transaction until settlement,
// expiry or requeue commits.
export async function lockTerritoryBillingSub (tx, subName) {
  const locked = await tx.$queryRaw`
    SELECT name FROM "Sub" WHERE name = ${subName} FOR UPDATE`
  if (!locked.length) return null
  return await tx.sub.findUnique({
    where: { name: subName },
    include: { billingPayIn: true }
  })
}

export async function beginTerritoryBillingProposal (tx, sub, payIn, { billingType, billingAutoRenew }) {
  const compatibility = sub.billingStatus === 'PENDING_FEE' && sub.billingPayInId == null
  const proposalStatus = compatibility ? 'STOPPED' : sub.status
  const previousPayInId = compatibility
    ? null
    : (sub.billingStatus === 'PAID' ? (sub.billingPayInId ?? null) : null)
  const deadline = territoryBillingProposalDeadline({ ...sub, status: proposalStatus }, payIn.createdAt)
  const data = {
    billingStatus: 'PENDING_FEE',
    billingPayInId: payIn.id,
    pendingBillingType: billingType,
    pendingBillingAutoRenew: billingType === 'ONCE' ? false : billingAutoRenew,
    pendingBillingExpiresAt: deadline,
    pendingBillingPreviousPayInId: previousPayInId,
    ...(compatibility && { status: 'STOPPED', statusUpdatedAt: payIn.createdAt }),
    subPayIn: { create: [{ payInId: payIn.id }] }
  }
  const updated = await tx.sub.update({
    where: subOccWhere(sub),
    data
  })
  await scheduleTerritoryBilling(tx, updated)
  return updated
}

function refuseUnreadableQuote (payIn, reason) {
  logError('territoryBilling quote unreadable — settlement refused', {
    payInId: payIn?.id,
    reason
  })
  alert('critical', 'territory billing quote unreadable — settlement refused',
    `payIn ${payIn?.id} (${reason}); receipt recorded, gate not opened`,
    { dedupeKey: `territory-billing-quote-${payIn?.id}` })
}

export async function readTerritoryBillingCoverage (tx, payIn) {
  const uriQuote = payIn?.moneroUri ? moneroUriAmountPiconeros(payIn.moneroUri) : null
  const positiveQuote = uriQuote != null && uriQuote > 0n ? uriQuote : null
  let expected = positiveQuote
  if (expected === null) {
    refuseUnreadableQuote(payIn, 'unreadable stored quote')
  } else if (payIn.moneroPaymentId) {
    const intent = await tx.subFeePidMap.findUnique({ where: { paymentId: payIn.moneroPaymentId } })
    if (!intent || intent.feeType !== payIn.payInType || intent.amountPiconeros <= 0n || intent.amountPiconeros !== expected) {
      expected = null
      refuseUnreadableQuote(payIn, 'integrated quote/intent mismatch')
    }
  }

  let received = 0n
  if (payIn?.id != null) {
    const agg = await tx.feeObservation.aggregate({
      _sum: { piconeros: true },
      where: {
        payInId: payIn.id,
        feeType: payIn.payInType,
        walletReceipt: true,
        height: { not: null },
        state: { in: ['DETECTED', 'CONFIRMED'] },
        paymentId: payIn.moneroPaymentId ?? null
      }
    })
    received = agg._sum.piconeros ?? 0n
  }
  return { expected, received }
}

function deriveStatus (sub, billingType, now) {
  if (billingType === 'ONCE' || !sub.billPaidUntil) return 'ACTIVE'
  const paidUntil = new Date(sub.billPaidUntil)
  if (paidUntil > now) return 'ACTIVE'
  if (nextBillingWithGrace(sub) > now) return 'GRACE'
  return 'STOPPED'
}

export async function settleTerritoryBilling (tx, sub, payIn, now) {
  if (!sub || !payIn) return null
  if (sub.billingStatus !== 'PENDING_FEE' || sub.billingPayInId !== payIn.id) return null
  if (!REQUEST_ANCHORED_FEE_TYPES.includes(payIn.payInType)) return null

  const coverage = await readTerritoryBillingCoverage(tx, payIn)
  if (coverage.expected === null || coverage.received < coverage.expected) return null

  const nowDate = new Date(now)
  const deferred = sub.pendingBillingExpiresAt != null && sub.pendingBillingType != null
  const data = {
    billingStatus: 'PAID',
    pendingBillingType: null,
    pendingBillingAutoRenew: null,
    pendingBillingExpiresAt: null,
    pendingBillingPreviousPayInId: null
  }

  if (deferred) {
    const targetType = sub.pendingBillingType
    const requestedAt = new Date(payIn.createdAt)
    if (sub.status === 'STOPPED') {
      data.billedLastAt = requestedAt
      data.billPaidUntil = nextBilling(requestedAt, targetType)
      data.billingCost = TERRITORY_PERIOD_COST(targetType)
    } else if (targetType === sub.billingType) {
      const base = new Date(sub.billPaidUntil ?? requestedAt)
      data.billedLastAt = base
      data.billPaidUntil = nextBilling(base, targetType)
    } else {
      const oldPaid = sub.billPaidUntil ? new Date(sub.billPaidUntil) : requestedAt
      const base = oldPaid > requestedAt ? oldPaid : requestedAt
      data.billedLastAt = base
      data.billPaidUntil = targetType === 'ONCE' ? null : nextBilling(base, targetType)
      data.billingCost = TERRITORY_PERIOD_COST(targetType)
    }
    data.billingType = targetType
    data.billingAutoRenew = targetType === 'ONCE' ? false : (sub.pendingBillingAutoRenew ?? sub.billingAutoRenew)
  }

  const nextSub = { ...sub, ...data }
  const nextStatus = deriveStatus(nextSub, nextSub.billingType, nowDate)
  data.status = nextStatus
  if (nextStatus !== sub.status) data.statusUpdatedAt = nowDate

  const updated = await tx.sub.update({ where: { name: sub.name }, data })
  if (updated.billingType === 'ONCE' || updated.billPaidUntil == null || updated.status === 'STOPPED') {
    await replaceTerritoryBillingJob(tx, updated.name, null)
  } else if (updated.status === 'GRACE') {
    const graceEnd = nextBillingWithGrace(updated)
    await replaceTerritoryBillingJob(tx, updated.name, new Date(graceEnd.getTime() + 1))
  } else {
    await replaceTerritoryBillingJob(tx, updated.name, new Date(updated.billPaidUntil))
  }
  return updated
}

export async function applyObservedTerritoryBilling (models, payIn) {
  if (!payIn || payIn.id == null || !REQUEST_ANCHORED_FEE_TYPES.includes(payIn.payInType)) return false
  const initial = await models.sub.findUnique({
    where: { billingPayInId: payIn.id },
    select: { name: true }
  })
  if (!initial) return false
  return await models.$transaction(async tx => {
    const sub = await lockTerritoryBillingSub(tx, initial.name)
    if (!sub) return false
    if (sub.billingPayInId !== payIn.id || sub.billingStatus !== 'PENDING_FEE') return false
    if (sub.billingPayIn && sub.billingPayIn.payInType !== payIn.payInType) return false
    const settled = await settleTerritoryBilling(tx, sub, payIn, new Date())
    return !!settled
  }, { maxWait: 5000, timeout: 15000 })
}

let replayCursor = 0

export async function replayPendingTerritoryBilling (models, limit = 100) {
  const rows = await models.sub.findMany({
    where: {
      billingStatus: 'PENDING_FEE',
      ...(replayCursor > 0 && { id: { gt: replayCursor } }),
      billingPayIn: {
        is: {
          payInType: { in: REQUEST_ANCHORED_FEE_TYPES },
          feeObservations: {
            some: {
              walletReceipt: true,
              height: { not: null },
              state: { in: ['DETECTED', 'CONFIRMED'] }
            }
          }
        }
      }
    },
    orderBy: { id: 'asc' },
    take: limit,
    include: { billingPayIn: true }
  })
  replayCursor = rows.length < limit ? 0 : rows[rows.length - 1].id
  let settled = 0
  for (const row of rows) {
    if (!row.billingPayIn) continue
    try {
      if (await applyObservedTerritoryBilling(models, row.billingPayIn)) settled += 1
    } catch (err) {
      logError('territoryBilling replay failed', err)
      alert('critical', 'territory billing replay failed',
        `sub ${row.name}, payIn ${row.billingPayIn.id}: ${err?.message || err}`,
        { dedupeKey: `territory-billing-replay-${row.name}` })
    }
  }
  return settled
}

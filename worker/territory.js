import { TERRITORY_GRACE_DAYS } from '@/lib/constants'
import {
  nextBillingWithGrace,
  pendingTerritoryBillingDeadline,
  REQUEST_ANCHORED_FEE_TYPES
} from '@/lib/territory'
import { datePivot } from '@/lib/time'
import { notifyTerritoryStatusChange } from '@/lib/webPush'
import { lockTerritoryBillingSub, settleTerritoryBilling } from '@/api/payIn/lib/territoryBillingState'
import {
  alertMissingTerritoryInvoice,
  ensureTerritoryBillingJob,
  replaceTerritoryBillingJob
} from '@/api/payIn/lib/scheduleTerritoryBilling'

function isPendingProposal (sub, payIn) {
  if (sub.billingStatus !== 'PENDING_FEE') return false
  if (sub.pendingBillingExpiresAt) return true
  if (!payIn) return true
  return REQUEST_ANCHORED_FEE_TYPES.includes(payIn.payInType)
}

async function loadPayIn (tx, sub) {
  if (sub.billingPayIn) return sub.billingPayIn
  if (!sub.billingPayInId) return null
  return await tx.payIn.findUnique({ where: { id: sub.billingPayInId } })
}

async function expireLegacyPending (tx, sub, currentNow) {
  const changed = sub.status !== 'STOPPED'
  const updated = await tx.sub.update({
    where: { name: sub.name },
    data: {
      billingStatus: 'LAPSED',
      status: 'STOPPED',
      ...(changed && { statusUpdatedAt: currentNow })
    }
  })
  await replaceTerritoryBillingJob(tx, sub.name, null)
  return { sub: updated, notify: changed }
}

async function expireDeferredPending (tx, sub, currentNow) {
  const preserve = sub.status !== 'STOPPED' && (
    sub.billingType === 'ONCE' ||
    sub.billPaidUntil == null ||
    currentNow < new Date(sub.billPaidUntil) ||
    currentNow < nextBillingWithGrace(sub)
  )

  if (preserve) {
    let restoredStatus
    if (sub.billingType === 'ONCE' || sub.billPaidUntil == null) restoredStatus = 'ACTIVE'
    else if (currentNow < new Date(sub.billPaidUntil)) restoredStatus = 'ACTIVE'
    else restoredStatus = 'GRACE'

    let priorPayInId = sub.pendingBillingPreviousPayInId
    if (priorPayInId != null) {
      const prior = await tx.payIn.findUnique({ where: { id: priorPayInId }, select: { id: true } })
      if (!prior) priorPayInId = null
    }

    const data = {
      billingStatus: 'PAID',
      billingPayInId: priorPayInId,
      pendingBillingType: null,
      pendingBillingAutoRenew: null,
      pendingBillingExpiresAt: null,
      pendingBillingPreviousPayInId: null
    }
    if (restoredStatus !== sub.status) {
      data.status = restoredStatus
      data.statusUpdatedAt = currentNow
    }
    const updated = await tx.sub.update({ where: { name: sub.name }, data })

    if (updated.billingType === 'ONCE' || updated.billPaidUntil == null) {
      await replaceTerritoryBillingJob(tx, sub.name, null)
    } else if (restoredStatus === 'GRACE') {
      const graceEnd = nextBillingWithGrace(updated)
      await replaceTerritoryBillingJob(tx, sub.name, new Date(graceEnd.getTime() + 1))
    } else {
      await replaceTerritoryBillingJob(tx, sub.name, new Date(updated.billPaidUntil))
    }

    const notify = restoredStatus !== sub.status && (restoredStatus === 'STOPPED' || (restoredStatus === 'GRACE' && updated.billingAutoRenew))
    return { sub: updated, notify }
  }

  const changed = sub.status !== 'STOPPED'
  const updated = await tx.sub.update({
    where: { name: sub.name },
    data: {
      status: 'STOPPED',
      billingStatus: 'LAPSED',
      pendingBillingType: null,
      pendingBillingAutoRenew: null,
      pendingBillingExpiresAt: null,
      pendingBillingPreviousPayInId: null,
      ...(changed && { statusUpdatedAt: currentNow })
    }
  })
  await replaceTerritoryBillingJob(tx, sub.name, null)
  return { sub: updated, notify: changed }
}

async function handleDeferredPending (tx, sub, currentNow, jobId) {
  const deadline = new Date(sub.pendingBillingExpiresAt)
  if (currentNow >= deadline) return await expireDeferredPending(tx, sub, currentNow)

  if (sub.status !== 'STOPPED' && sub.billPaidUntil) {
    const paidUntil = new Date(sub.billPaidUntil)
    if (paidUntil > currentNow) {
      const runAt = paidUntil < deadline ? paidUntil : deadline
      await ensureTerritoryBillingJob(tx, sub.name, runAt, { jobId })
      return { notify: false }
    }
    const graceEnd = nextBillingWithGrace(sub)
    if (graceEnd >= currentNow) {
      let updated = sub
      let notify = false
      if (sub.status !== 'GRACE') {
        updated = await tx.sub.update({
          where: { name: sub.name },
          data: { status: 'GRACE', statusUpdatedAt: currentNow }
        })
        notify = updated.billingAutoRenew
      }
      const graceCheck = new Date(graceEnd.getTime() + 1)
      const nextCheck = deadline < graceCheck ? deadline : graceCheck
      await ensureTerritoryBillingJob(tx, sub.name, nextCheck, { jobId })
      return { sub: updated, notify }
    }
  }

  await ensureTerritoryBillingJob(tx, sub.name, deadline, { jobId })
  return { notify: false }
}

export async function territoryBilling ({ id: jobId, data: { subName }, models, now }) {
  const outcome = await models.$transaction(async tx => {
    const sub = await lockTerritoryBillingSub(tx, subName)
    if (!sub) return null
    const currentNow = now ? new Date(now) : new Date()
    const payIn = await loadPayIn(tx, sub)

    // A stopped row with no pending request-anchored proposal is terminal.
    if (sub.status === 'STOPPED' && !isPendingProposal(sub, payIn)) {
      await replaceTerritoryBillingJob(tx, subName, null)
      return { notify: false }
    }

    // Paid lifetime turfs never bill again and keep no successor.
    if (sub.billingType === 'ONCE' && sub.billingStatus !== 'PENDING_FEE') {
      await replaceTerritoryBillingJob(tx, subName, null)
      return { notify: false }
    }

    if (sub.billingStatus === 'PENDING_FEE') {
      if (payIn && REQUEST_ANCHORED_FEE_TYPES.includes(payIn.payInType)) {
        const settled = await settleTerritoryBilling(tx, sub, payIn, currentNow)
        if (settled) return { sub: settled, notify: false }
      }

      if (sub.pendingBillingExpiresAt) {
        return await handleDeferredPending(tx, sub, currentNow, jobId)
      }

      if (payIn && REQUEST_ANCHORED_FEE_TYPES.includes(payIn.payInType)) {
        const deadline = pendingTerritoryBillingDeadline(sub, payIn)
        if (deadline && currentNow >= deadline) {
          return await expireLegacyPending(tx, sub, currentNow)
        }
        const runAt = deadline ?? datePivot(currentNow, { days: 1 })
        await ensureTerritoryBillingJob(tx, subName, runAt, { jobId })
        return { notify: false }
      }

      if (payIn) {
        const anchor = sub.billPaidUntil ? new Date(sub.billPaidUntil) : new Date(payIn.createdAt)
        if (anchor && datePivot(anchor, { days: TERRITORY_GRACE_DAYS }) < currentNow) {
          return await expireLegacyPending(tx, sub, currentNow)
        }
        await ensureTerritoryBillingJob(tx, subName, datePivot(currentNow, { days: 1 }), { jobId })
        return { notify: false }
      }

      if (sub.billPaidUntil) {
        const deadline = new Date(sub.billPaidUntil)
        if (currentNow >= deadline) {
          return await expireLegacyPending(tx, sub, currentNow)
        }
        await ensureTerritoryBillingJob(tx, subName, deadline, { jobId })
        return { notify: false }
      }

      alertMissingTerritoryInvoice(subName)
      await ensureTerritoryBillingJob(tx, subName, datePivot(currentNow, { days: 1 }), { jobId })
      return { notify: false }
    }

    // Paid up: one check at the next paid boundary, no daily churn.
    if (sub.billPaidUntil && new Date(sub.billPaidUntil) > currentNow) {
      await ensureTerritoryBillingJob(tx, subName, new Date(sub.billPaidUntil), { jobId })
      return { notify: false }
    }

    if (sub.status !== 'STOPPED') {
      const graceEnd = nextBillingWithGrace(sub)
      const nextStatus = graceEnd >= currentNow ? 'GRACE' : 'STOPPED'
      if (nextStatus !== sub.status) {
        const updated = await tx.sub.update({
          where: { name: subName },
          data: { status: nextStatus, statusUpdatedAt: currentNow }
        })
        if (nextStatus === 'STOPPED') {
          await replaceTerritoryBillingJob(tx, subName, null)
        } else {
          await ensureTerritoryBillingJob(tx, subName, new Date(graceEnd.getTime() + 1), { jobId })
        }
        return { sub: updated, notify: nextStatus === 'STOPPED' || updated.billingAutoRenew }
      }
      if (nextStatus === 'GRACE') {
        await ensureTerritoryBillingJob(tx, subName, new Date(graceEnd.getTime() + 1), { jobId })
        return { notify: false }
      }
    }

    await replaceTerritoryBillingJob(tx, subName, null)
    return { notify: false }
  })

  if (outcome?.notify) {
    const sub = await models.sub.findUnique({ where: { name: subName }, include: { user: true } }) ?? outcome.sub
    await notifyTerritoryStatusChange({ sub })
  }
}

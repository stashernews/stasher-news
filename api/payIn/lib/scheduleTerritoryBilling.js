import { BOSS_RETRY, TERRITORY_GRACE_DAYS } from '@/lib/constants'
import { alert } from '@/lib/alert'
import { logError } from '@/lib/logger'
import { datePivot } from '@/lib/time'
import { pendingTerritoryBillingDeadline, REQUEST_ANCHORED_FEE_TYPES } from '@/lib/territory'

async function linkedPayIn (tx, sub) {
  if (sub.billingPayIn && sub.billingPayIn.id === sub.billingPayInId) return sub.billingPayIn
  if (!sub.billingPayInId) return null
  return await tx.payIn.findUnique({
    where: { id: sub.billingPayInId },
    select: { id: true, payInType: true, createdAt: true }
  })
}

export function alertMissingTerritoryInvoice (subName) {
  const message = `territoryBilling cannot resolve the invoice for sub ${subName}`
  logError('territoryBilling missing invoice', { subName })
  alert('warn', 'territoryBilling missing invoice', message, {
    dedupeKey: `territoryBilling-missing-invoice-${subName}`
  })
}

// When the sub's next billing check is due. Request-anchored legacy proposals
// use their bounded deadline; a deferred proposal uses its stored deadline (or
// the old paid boundary first for an active turf). CREATE/UNARCHIVE keep their
// never-seen timing, and unresolved legacy rows get a safe dated or daily check.
export async function nextCheckAt (tx, sub, now = new Date()) {
  if (!sub) return null

  if (sub.billingStatus === 'PENDING_FEE' && sub.pendingBillingExpiresAt) {
    const deadline = new Date(sub.pendingBillingExpiresAt)
    if (!Number.isNaN(deadline.getTime())) {
      if (sub.status === 'ACTIVE' && sub.billPaidUntil) {
        const paidUntil = new Date(sub.billPaidUntil)
        return paidUntil < deadline ? paidUntil : deadline
      }
      return deadline
    }
  }

  const payIn = await linkedPayIn(tx, sub)

  if (sub.status === 'STOPPED') {
    if (sub.billingStatus !== 'PENDING_FEE') return null
    if (payIn && !REQUEST_ANCHORED_FEE_TYPES.includes(payIn.payInType)) return null
    if (payIn) return pendingTerritoryBillingDeadline(sub, payIn)
    if (sub.billPaidUntil) return new Date(sub.billPaidUntil)
    alertMissingTerritoryInvoice(sub.name)
    return datePivot(new Date(now), { days: 1 })
  }

  if (sub.billingType === 'ONCE' && sub.billingStatus !== 'PENDING_FEE') return null

  if (sub.billingStatus === 'PENDING_FEE') {
    if (payIn && REQUEST_ANCHORED_FEE_TYPES.includes(payIn.payInType)) {
      return pendingTerritoryBillingDeadline(sub, payIn)
    }
    if (payIn) {
      if (sub.billPaidUntil) return new Date(sub.billPaidUntil)
      const createdAt = payIn.createdAt ? new Date(payIn.createdAt) : new Date(now)
      return datePivot(createdAt, { days: TERRITORY_GRACE_DAYS, minutes: 5 })
    }
    if (sub.billPaidUntil) return new Date(sub.billPaidUntil)
    alertMissingTerritoryInvoice(sub.name)
    return datePivot(new Date(now), { days: 1 })
  }

  if (sub.billPaidUntil) return new Date(sub.billPaidUntil)
  return null
}

function queueFailure (subName, e) {
  logError('territoryBilling queue update failed', e)
  alert('critical', 'territoryBilling queue update failed', `sub ${subName}: ${e.message}`, {
    dedupeKey: `territoryBilling-requeue-${subName}`
  })
  throw e
}

// Replace all waiting (created) jobs for this sub with one job at runAt, or
// remove them when runAt is null. Inserted inside the caller's transaction.
export async function replaceTerritoryBillingJob (tx, subName, runAt) {
  try {
    await tx.$executeRaw`
      DELETE FROM pgboss.job
      WHERE name = 'territoryBilling' AND state = 'created' AND data->>'subName' = ${subName}`
    if (!runAt) return
    const { retryLimit, retryDelay, retryBackoff } = BOSS_RETRY
    await tx.$executeRaw`
      INSERT INTO pgboss.job (id, name, data, startafter, keepuntil, priority, retrylimit, retrydelay, retrybackoff)
      VALUES (gen_random_uuid(), 'territoryBilling', jsonb_build_object('subName', ${subName}),
        ${runAt}::timestamptz, GREATEST(${runAt}::timestamptz, now()) + interval '14 days', 1000,
        ${retryLimit}, ${retryDelay}, ${retryBackoff})`
  } catch (e) {
    queueFailure(subName, e)
  }
}

// A worker requeue keeps one viable earlier created successor; otherwise it
// replaces all created work with one job at runAt.
export async function ensureTerritoryBillingJob (tx, subName, runAt, { jobId } = {}) {
  if (!runAt) return replaceTerritoryBillingJob(tx, subName, null)
  let viable
  try {
    viable = await tx.$queryRaw`
      SELECT id::text, startafter, keepuntil FROM pgboss.job
      WHERE name = 'territoryBilling' AND state = 'created'
        AND data->>'subName' = ${subName}
        AND id::text <> ${String(jobId ?? '')}
        AND keepuntil > startafter AND keepuntil > now()`
  } catch (e) {
    queueFailure(subName, e)
  }
  if (viable.length === 1 && new Date(viable[0].startafter) <= new Date(runAt)) return
  await replaceTerritoryBillingJob(tx, subName, runAt)
}

// Schedule the territoryBilling worker for the sub's next check. Inserted
// inside the territory payIn transaction so the schedule commits with the
// billing change. pg-boss v9 mints job ids client-side — supply
// gen_random_uuid() like the other raw INSERTs.
export async function scheduleTerritoryBilling (tx, sub, now = new Date()) {
  const runAt = await nextCheckAt(tx, sub, now)
  await replaceTerritoryBillingJob(tx, sub.name, runAt)
}

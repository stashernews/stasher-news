import { BOSS_RETRY, TERRITORY_GRACE_DAYS } from '@/lib/constants'
import { alert } from '@/lib/alert'
import { logError } from '@/lib/logger'
import { nextBillingWithGrace } from '@/lib/territory'
import { datePivot } from '@/lib/time'
import { notifyTerritoryStatusChange } from '@/lib/webPush'

// A run requeues the sub's next check unless another billing job is already
// waiting for it (scheduleTerritoryBilling adds one when a payment moves the
// paid-until date), so each sub keeps a single chain. A waiting job only
// counts if pg-boss keeps it past its start.
async function requeue (boss, models, subName, jobId, startAfter) {
  const [waiting] = await models.$queryRaw`
    SELECT 1 FROM pgboss.job
    WHERE name = 'territoryBilling' AND state = 'created' AND keepuntil > startafter
      AND data->>'subName' = ${subName} AND id::text <> ${String(jobId ?? '')}
    LIMIT 1`
  if (waiting) return
  try {
    await boss.send('territoryBilling', { subName }, { ...BOSS_RETRY, startAfter })
  } catch (e) {
    logError('territoryBilling requeue send failed', e)
    alert('critical', 'territoryBilling requeue failed', `sub ${subName}: ${e.message}`, { dedupeKey: `territoryBilling-requeue-${subName}` })
    throw e // rethrow so pg-boss retries THIS run and the chain survives
  }
}

// Applies a status change only if the billing state this run read is still
// current; a payment or gift that landed meanwhile wins, and the next check
// sees it. Returns the updated sub, or null when it changed underneath.
async function updateIfUnchanged (models, sub, data) {
  const { count } = await models.sub.updateMany({
    where: {
      name: sub.name,
      status: sub.status,
      billingStatus: sub.billingStatus,
      billingPayInId: sub.billingPayInId,
      billPaidUntil: sub.billPaidUntil
    },
    data
  })
  if (!count) return null
  return await models.sub.findUnique({ where: { name: sub.name }, include: { user: true } })
}

export async function territoryBilling ({ id: jobId, data: { subName }, boss, models }) {
  const sub = await models.sub.findUnique({
    where: {
      name: subName
    },
    include: {
      user: true,
      billingPayIn: true
    }
  })

  // ONCE turfs are never billed again, but an unpaid PENDING_FEE ONCE fee
  // (switch/unarchive) still lapses below.
  if (!sub) return
  if (sub.billingType === 'ONCE' && sub.billingStatus !== 'PENDING_FEE') return

  // Unpaid fee still pending: wait for the rewardsWalletObserver to observe it, but
  // lapse the turf once the grace window has fully passed.
  if (sub.billingStatus === 'PENDING_FEE') {
    const anchor = sub.billPaidUntil || sub.billingPayIn?.createdAt
    if (anchor && datePivot(new Date(anchor), { days: TERRITORY_GRACE_DAYS }) < new Date()) {
      const lapsed = await updateIfUnchanged(models, sub,
        { billingStatus: 'LAPSED', status: 'STOPPED', statusUpdatedAt: new Date() })
      if (lapsed) await notifyTerritoryStatusChange({ sub: lapsed })
    }
    await requeue(boss, models, subName, jobId, datePivot(new Date(), { days: 1 }))
    return
  }

  // Paid up: nothing to do until the next billing boundary — one-shot, no daily churn.
  if (sub.billPaidUntil && new Date(sub.billPaidUntil) > new Date()) {
    await requeue(boss, models, subName, jobId, new Date(sub.billPaidUntil))
    return
  }

  // Due: enter GRACE (or archive past grace) and remind the founder once on the
  // ACTIVE -> GRACE transition when they opted in to reminders.
  if (sub.status !== 'STOPPED') {
    const nextStatus = nextBillingWithGrace(sub) >= new Date() ? 'GRACE' : 'STOPPED'
    if (nextStatus !== sub.status) {
      const updated = await updateIfUnchanged(models, sub, { status: nextStatus, statusUpdatedAt: new Date() })
      if (updated && (nextStatus === 'STOPPED' || updated.billingAutoRenew)) {
        await notifyTerritoryStatusChange({ sub: updated })
      }
    }
  }

  await requeue(boss, models, subName, jobId, datePivot(new Date(), { days: 1 }))
}

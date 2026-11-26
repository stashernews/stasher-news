import { BOSS_RETRY, TERRITORY_GRACE_DAYS } from '@/lib/constants'
import { datePivot } from '@/lib/time'

// When the sub's next billing check is due: when its paid coverage ends, or,
// for an unpaid fee with no paid-until date (a switch to lifetime), when the
// grace window after the fee's payment request ends — the same anchor the
// worker lapses on, so rescheduling never moves it.
async function nextCheckAt (tx, { billPaidUntil, billingStatus, billingPayInId }) {
  if (billPaidUntil) return billPaidUntil
  if (billingStatus !== 'PENDING_FEE') return null
  const payIn = billingPayInId && await tx.payIn.findUnique({ where: { id: billingPayInId }, select: { createdAt: true } })
  return datePivot(payIn?.createdAt ?? new Date(), { days: TERRITORY_GRACE_DAYS, minutes: 5 })
}

// Schedule the territoryBilling worker for the sub's next check. Inserted
// inside the territory payIn transaction so the schedule commits with the
// billing change. pg-boss v9 mints job ids client-side — supply
// gen_random_uuid() like the other raw INSERTs.
//
// Each sub keeps one waiting billing job: this one replaces any waiting job
// for the sub. keepuntil follows pg-boss's own rule (start + 14 days); the
// column default (insert time + 14 days) would let pg-boss maintenance archive
// a job scheduled further out before it ever runs. Retries match BOSS_RETRY,
// as for jobs the worker sends.
export async function scheduleTerritoryBilling (tx, sub) {
  const runAt = await nextCheckAt(tx, sub)
  if (!runAt) return
  const { retryLimit, retryDelay, retryBackoff } = BOSS_RETRY
  await tx.$executeRaw`
    DELETE FROM pgboss.job
    WHERE name = 'territoryBilling' AND state = 'created' AND data->>'subName' = ${sub.name}`
  await tx.$executeRaw`
    INSERT INTO pgboss.job (id, name, data, startafter, keepuntil, priority, retrylimit, retrydelay, retrybackoff)
    VALUES (gen_random_uuid(), 'territoryBilling', jsonb_build_object('subName', ${sub.name}),
      ${runAt}::timestamptz, GREATEST(${runAt}::timestamptz, now()) + interval '14 days', 1000,
      ${retryLimit}, ${retryDelay}, ${retryBackoff})`
}

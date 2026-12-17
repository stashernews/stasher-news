import { TERRITORY_GRACE_DAYS } from './constants'
import { datePivot } from './time'

export const REQUEST_ANCHORED_FEE_TYPES = ['TERRITORY_BILLING', 'TERRITORY_UPDATE']

export function nextBilling (relativeTo, billingType) {
  if (!relativeTo || billingType === 'ONCE') return null

  const pivot = billingType === 'MONTHLY'
    ? { months: 1 }
    : { years: 1 }

  return datePivot(new Date(relativeTo), pivot)
}

export function nextBillingWithGrace (sub) {
  if (!sub) return null
  return datePivot(new Date(sub.billPaidUntil), { days: TERRITORY_GRACE_DAYS })
}

export function pendingTerritoryBillingDeadline (sub, payIn) {
  if (!sub || sub.billingStatus !== 'PENDING_FEE') return null
  if (sub.pendingBillingExpiresAt) return new Date(sub.pendingBillingExpiresAt)
  if (!payIn || !REQUEST_ANCHORED_FEE_TYPES.includes(payIn.payInType) || !payIn.createdAt) return null

  const anchors = [new Date(payIn.createdAt)]
  if (sub.billPaidUntil) anchors.push(new Date(sub.billPaidUntil))
  if (payIn.payInType === 'TERRITORY_BILLING' && sub.billedLastAt) anchors.push(new Date(sub.billedLastAt))

  const earliest = anchors.reduce((min, date) => date < min ? date : min)
  return datePivot(earliest, { days: TERRITORY_GRACE_DAYS })
}

export function territoryBillingProposalDeadline (sub, requestedAt) {
  const requestedDeadline = datePivot(new Date(requestedAt), { days: TERRITORY_GRACE_DAYS })
  if (!sub || sub.status === 'STOPPED' || !sub.billPaidUntil) return requestedDeadline
  const graceEnd = nextBillingWithGrace(sub)
  return requestedDeadline < graceEnd ? requestedDeadline : graceEnd
}

// A cadence switch is a paid action only when it moves to a longer/once plan
// (monthly→yearly, *→once). Downgrades (yearly→monthly) are free and simply
// take effect when the paid year ends. Lives in lib/ (pure) because the client
// territory form uses the same rule to tell a billing fee from an upload fee.
export function needsCadenceFee (oldSub, newBillingType) {
  if (!oldSub || oldSub.billingType === newBillingType) return false
  return newBillingType === 'YEARLY' || newBillingType === 'ONCE'
}

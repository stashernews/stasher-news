/* eslint-env jest */
import {
  needsCadenceFee,
  REQUEST_ANCHORED_FEE_TYPES,
  pendingTerritoryBillingDeadline
} from '@/lib/territory'

test('switching to a longer plan requires a fee', () => {
  expect(needsCadenceFee({ billingType: 'MONTHLY' }, 'YEARLY')).toBe(true)
  expect(needsCadenceFee({ billingType: 'MONTHLY' }, 'ONCE')).toBe(true)
  expect(needsCadenceFee({ billingType: 'YEARLY' }, 'ONCE')).toBe(true)
})

test('switching to a shorter plan or keeping the plan is free', () => {
  expect(needsCadenceFee({ billingType: 'YEARLY' }, 'MONTHLY')).toBe(false)
  expect(needsCadenceFee({ billingType: 'MONTHLY' }, 'MONTHLY')).toBe(false)
})

test('needsCadenceFee guards missing subs', () => {
  expect(needsCadenceFee(null, 'YEARLY')).toBe(false)
})

describe('existing turf invoice deadlines', () => {
  const D = new Date('2026-11-14T12:00:00.000Z')
  const R = new Date('2026-11-15T12:00:00.000Z')
  const RG = new Date('2026-11-19T12:00:00.000Z')
  const E = new Date('2026-11-20T12:00:00.000Z')
  const advanced = new Date('2026-12-14T12:00:00.000Z')

  test('request-anchored fee types are BILLING and UPDATE only', () => {
    expect(REQUEST_ANCHORED_FEE_TYPES).toEqual(['TERRITORY_BILLING', 'TERRITORY_UPDATE'])
  })

  test('legacy BILLING is capped by the earliest request, paid boundary and billed anchor', () => {
    expect(pendingTerritoryBillingDeadline(
      { billingStatus: 'PENDING_FEE', billPaidUntil: advanced, billedLastAt: D },
      { payInType: 'TERRITORY_BILLING', createdAt: R }
    )).toEqual(RG)
    expect(pendingTerritoryBillingDeadline(
      { billingStatus: 'PENDING_FEE', billPaidUntil: advanced, billedLastAt: R },
      { payInType: 'TERRITORY_BILLING', createdAt: R }
    )).toEqual(E)
  })

  test('legacy UPDATE is capped by the request and paid boundary', () => {
    expect(pendingTerritoryBillingDeadline(
      { billingStatus: 'PENDING_FEE', billPaidUntil: new Date('2027-11-24T12:00:00.000Z'), billedLastAt: D },
      { payInType: 'TERRITORY_UPDATE', createdAt: R }
    )).toEqual(E)
    expect(pendingTerritoryBillingDeadline(
      { billingStatus: 'PENDING_FEE', billPaidUntil: null, billedLastAt: D },
      { payInType: 'TERRITORY_UPDATE', createdAt: R }
    )).toEqual(E)
  })

  test('CREATE, UNARCHIVE and paid rows have no request-anchored deadline', () => {
    expect(pendingTerritoryBillingDeadline(
      { billingStatus: 'PENDING_FEE', billPaidUntil: advanced, billedLastAt: D },
      { payInType: 'TERRITORY_CREATE', createdAt: R }
    )).toBeNull()
    expect(pendingTerritoryBillingDeadline(
      { billingStatus: 'PENDING_FEE', billPaidUntil: null, billedLastAt: D },
      { payInType: 'TERRITORY_UNARCHIVE', createdAt: R }
    )).toBeNull()
    expect(pendingTerritoryBillingDeadline(
      { billingStatus: 'PAID', billPaidUntil: advanced, billedLastAt: D },
      { payInType: 'TERRITORY_BILLING', createdAt: R }
    )).toBeNull()
  })
})

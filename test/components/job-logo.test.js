/* eslint-env jest */
import { jobLogoPayload } from '@/components/job-logo'

test('an unchanged logo is omitted so a legacy id is never revalidated', () => {
  expect(jobLogoPayload(556, 556)).toEqual({})
  expect(jobLogoPayload(556, '556')).toEqual({})
  expect(jobLogoPayload(null, null)).toEqual({})
  expect(jobLogoPayload(undefined, undefined)).toEqual({})
})

test('a changed logo sends the new id', () => {
  expect(jobLogoPayload(556, 789)).toEqual({ logo: 789 })
  expect(jobLogoPayload(null, 789)).toEqual({ logo: 789 })
  expect(jobLogoPayload(undefined, '789')).toEqual({ logo: 789 })
})

test('a cleared logo sends null', () => {
  expect(jobLogoPayload(556, null)).toEqual({ logo: null })
})

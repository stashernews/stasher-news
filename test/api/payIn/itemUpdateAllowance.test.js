/* eslint-env jest */
import {
  assertItemUpdateAllowance,
  BIO_UPDATE_LIMIT,
  ITEM_UPDATE_LIMIT
} from '@/api/payIn/itemUpdateAllowance'
import { __resetForTests } from '@/lib/rate-limit'
import { GqlInputError } from '@/lib/error'

beforeEach(() => {
  __resetForTests()
})

test('allows up to ITEM_UPDATE_LIMIT regular edits per user then refuses', () => {
  for (let i = 0; i < ITEM_UPDATE_LIMIT; i++) {
    expect(() => assertItemUpdateAllowance({ userId: 10 })).not.toThrow()
  }
  expect(() => assertItemUpdateAllowance({ userId: 10 })).toThrow(GqlInputError)
  expect(() => assertItemUpdateAllowance({ userId: 11 })).not.toThrow()
})

test('allows up to BIO_UPDATE_LIMIT bio edits per user separately from regular edits', () => {
  for (let i = 0; i < BIO_UPDATE_LIMIT; i++) {
    expect(() => assertItemUpdateAllowance({ userId: 10, isBio: true })).not.toThrow()
  }
  expect(() => assertItemUpdateAllowance({ userId: 10, isBio: true })).toThrow(GqlInputError)
  expect(() => assertItemUpdateAllowance({ userId: 10, isBio: false })).not.toThrow()
})

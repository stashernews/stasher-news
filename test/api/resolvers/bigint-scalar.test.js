/* eslint-env jest */
import { Kind } from 'graphql'
import { bigint, BIGINT_MAX_DIGITS } from '@/api/resolvers/bigint'

const atLimit = '1'.repeat(BIGINT_MAX_DIGITS)
const overLimit = '1'.repeat(BIGINT_MAX_DIGITS + 1)

test('accepts values up to the digit limit', () => {
  expect(bigint.parseValue(atLimit)).toBe(BigInt(atLimit))
  expect(bigint.parseValue(1000n)).toBe(1000n)
  expect(bigint.parseLiteral({ kind: Kind.INT, value: atLimit })).toBe(BigInt(atLimit))
  expect(bigint.parseLiteral({ kind: Kind.STRING, value: '1000' })).toBe(1000n)
})

test('refuses a longer value before parsing it', () => {
  const message = `GraphQL BigInt Scalar parser expected at most ${BIGINT_MAX_DIGITS} digits`
  expect(() => bigint.parseValue(overLimit)).toThrow(message)
  expect(() => bigint.parseLiteral({ kind: Kind.INT, value: overLimit })).toThrow(message)
  expect(() => bigint.parseLiteral({ kind: Kind.STRING, value: overLimit })).toThrow(message)
})

test('still serializes small values as numbers and large ones as strings', () => {
  expect(bigint.serialize(1000n)).toBe(1000)
  expect(bigint.serialize(BigInt(atLimit))).toBe(atLimit)
})

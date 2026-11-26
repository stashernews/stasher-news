import { GraphQLScalarType } from 'graphql'

// amounts in piconeros are at most 20 digits; 30 leaves room for other uses
export const BIGINT_MAX_DIGITS = 30

// measure the input before parsing it: the cost of BigInt() grows with its length
function assertDigitCount (text) {
  if (text.length > BIGINT_MAX_DIGITS) {
    throw new Error(`GraphQL BigInt Scalar parser expected at most ${BIGINT_MAX_DIGITS} digits`)
  }
}

function isSafeInteger (val) {
  return val <= Number.MAX_SAFE_INTEGER && val >= Number.MIN_SAFE_INTEGER
}

function serializeBigInt (value) {
  if (isSafeInteger(value)) {
    return Number(value)
  }
  return value.toString()
}

export const bigint = new GraphQLScalarType({
  name: 'BigInt',
  description: 'BigInt custom scalar type',
  serialize (value) {
    if (typeof value === 'bigint' || typeof value === 'number') {
      return serializeBigInt(value)
    } else if (typeof value === 'string') {
      const bigint = BigInt(value)
      if (bigint.toString() === value) {
        return serializeBigInt(bigint)
      }
    }
    throw Error('GraphQL BigInt Scalar serializer expected a `bigint` object got `' + typeof value + '` ' + value)
  },
  parseValue (value) {
    const text = value.toString()
    assertDigitCount(text)
    const bigint = BigInt(text)
    if (bigint.toString() === text) {
      return bigint
    }
    throw new Error('GraphQL BigInt Scalar parser expected a `number` or `string` got `' + typeof value + '` ' + value)
  },
  parseLiteral (ast) {
    const text = String(ast.value)
    assertDigitCount(text)
    const bigint = BigInt(text)
    if (bigint.toString() === text) {
      return bigint
    }
    throw new Error('GraphQL BigInt Scalar parser expected a `number` or `string` got `' + typeof ast.value + '` ' + ast.value)
  }
})

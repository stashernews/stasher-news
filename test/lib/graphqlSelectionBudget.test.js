/* eslint-env jest */
import { GqlInputError } from '@/lib/error'
import { assertSelectionBudget } from '@/lib/graphqlSelectionBudget'

const fields = n => Array.from({ length: n }, (_, i) => `f${i}: __typename`).join(' ')
// `count` spreads of one fragment that has `perFragment` distinct fields
const spreads = (count, perFragment) =>
  `query { ${Array.from({ length: count }, () => '...F').join(' ')} } fragment F on Query { ${fields(perFragment)} }`

describe('assertSelectionBudget', () => {
  test('accepts an ordinary document', () => {
    expect(() => assertSelectionBudget('query ($id: ID!) { item(id: $id) { id title } }')).not.toThrow()
  })

  test('refuses a response name selected too often in one collection', () => {
    const tooMany = `query { ${Array.from({ length: 41 }, () => 'a: me { id }').join(' ')} }`
    expect(() => assertSelectionBudget(tooMany)).toThrow("'a' is selected more than 40 times in one field collection")
    const atLimit = `query { ${Array.from({ length: 40 }, () => 'a: me { id }').join(' ')} }`
    expect(() => assertSelectionBudget(atLimit)).not.toThrow()
  })

  test('counts inline fragments in the parent collection', () => {
    const hidden = `query { ${Array.from({ length: 100 }, () => '... on Query { a: __typename }').join(' ')} }`
    expect(() => assertSelectionBudget(hidden)).toThrow('selected more than 40 times')
  })

  test('counts fragment spreads in the parent collection', () => {
    const hidden = `query { ${'...F '.repeat(41)}} fragment F on Query { a: __typename }`
    expect(() => assertSelectionBudget(hidden)).toThrow("'a' is selected more than 40 times")
  })

  test('refuses more field nodes than the budget', () => {
    expect(() => assertSelectionBudget(`query { ${fields(601)} }`)).toThrow('query exceeds the budget of 600 fields')
    expect(() => assertSelectionBudget(`query { ${fields(600)} }`)).not.toThrow()
  })

  test('refuses more expanded selections than the budget', () => {
    expect(() => assertSelectionBudget(spreads(31, 126))).toThrow('query exceeds the budget of 3800 selections')
    expect(() => assertSelectionBudget(spreads(30, 126))).not.toThrow()
  })

  test('refuses a document with more tokens than the budget', () => {
    const big = `query { ${'a:__typename '.repeat(700)}}`
    expect(() => assertSelectionBudget(big)).toThrow('query is too large (more than 2000 tokens)')
  })

  test('answers with the input error code', () => {
    let caught
    try {
      assertSelectionBudget(`query { ${fields(601)} }`)
    } catch (err) {
      caught = err
    }
    expect(caught).toBeInstanceOf(GqlInputError)
    expect(caught.extensions).toEqual({ code: 'E_BAD_INPUT' })
  })

  test('leaves syntax errors, missing documents and fragment cycles to Apollo', () => {
    expect(() => assertSelectionBudget('query {')).not.toThrow()
    expect(() => assertSelectionBudget(undefined)).not.toThrow()
    expect(() => assertSelectionBudget({})).not.toThrow()
    const cycle = 'query { ...F } fragment F on Query { ...F me { id } }'
    expect(() => assertSelectionBudget(cycle)).not.toThrow()
  })

  test('refuses a field-free fragment chain before the walk grows unreasonable', () => {
    // a chain of fragments that selects no field is still counted against the work budget
    const links = Array.from({ length: 30 }, (_, i) => `fragment f${i} on Query { ...f${i + 1} ...f${i + 1} }`).join(' ')
    const chain = `query { ...f0 } ${links} fragment f30 on Query { ...undefinedFragment }`
    expect(() => assertSelectionBudget(chain)).toThrow('query exceeds the work budget of 10000 selections')
  })
})

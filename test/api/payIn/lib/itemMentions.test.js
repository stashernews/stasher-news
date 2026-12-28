/* eslint-env jest */
import { getMentions, getItemMentions, withQuotedItemId } from '@/api/payIn/lib/item'
import { MAX_ITEM_MENTIONS_PER_ITEM, MAX_MENTION_CANDIDATES, MAX_MENTIONS_PER_ITEM } from '@/lib/constants'

describe('getMentions', () => {
  test('caps lookup candidates at 50, preserves first-appearance order, and caps results at 25', async () => {
    const names = Array.from({ length: 80 }, (_, i) => `u${i}`)
    const findMany = jest.fn(async ({ where }) => {
      // simulate 10 missing names first, then 35 real matches returned in reverse DB order
      return where.name.in
        .slice(10, 45)
        .map((name, idx) => ({ id: 100 + idx, name }))
        .reverse()
    })
    const tx = { user: { findMany } }

    const mentions = await getMentions(tx, { names, userId: 1 })
    expect(findMany).toHaveBeenCalledTimes(1)
    expect(findMany.mock.calls[0][0].where.name.in).toHaveLength(MAX_MENTION_CANDIDATES)
    expect(mentions).toHaveLength(MAX_MENTIONS_PER_ITEM)
    expect(mentions[0]).toEqual({ userId: 100 })
    expect(mentions[MAX_MENTIONS_PER_ITEM - 1]).toEqual({ userId: 100 + MAX_MENTIONS_PER_ITEM - 1 })
  })

  test('deduplicates names case-insensitively before applying candidate cap and matches citext casing', async () => {
    const findMany = jest.fn(async () => [{ id: 2, name: 'ALICE' }, { id: 3, name: 'bob' }])
    const tx = { user: { findMany } }

    const mentions = await getMentions(tx, { names: ['Alice', 'alice', 'ALICE', 'Bob'], userId: 1 })
    expect(findMany.mock.calls[0][0].where.name.in).toEqual(['Alice', 'Bob'])
    expect(mentions).toEqual([{ userId: 2 }, { userId: 3 }])
  })

  test('ignores non-array, non-string, and non-positive limit inputs without querying DB', async () => {
    const findMany = jest.fn(async () => [])
    const tx = { user: { findMany } }
    expect(await getMentions(tx, { names: null, userId: 1 })).toEqual([])
    expect(await getMentions(tx, { names: 'alice', userId: 1 })).toEqual([])
    expect(await getMentions(tx, { names: ['alice'], userId: 1, limit: NaN })).toEqual([])
    expect(await getMentions(tx, { names: [null, 123, ''], userId: 1 })).toEqual([])
    expect(findMany).not.toHaveBeenCalled()
  })
})

describe('withQuotedItemId and getItemMentions', () => {
  test('withQuotedItemId places the quoted item first, removes duplicates, and guards invalid inputs', () => {
    expect(withQuotedItemId([10, 20, 30], 20)).toEqual([20, 10, 30])
    expect(withQuotedItemId([10, 20], 99)).toEqual([99, 10, 20])
    expect(withQuotedItemId([10, 20], null)).toEqual([10, 20])
    expect(withQuotedItemId(null, 42)).toEqual([42])
    expect(withQuotedItemId([10, 20], 'abc')).toEqual([10, 20])
  })

  test('getItemMentions keeps quoted item first, ignores invalid ids, and enforces candidate and result caps', async () => {
    const ids = [0, -5, 999999999999, ...Array.from({ length: 70 }, (_, i) => i + 1)]
    const withQuote = withQuotedItemId(ids, 999)
    const findMany = jest.fn(async ({ where }) =>
      where.id.in
        .filter(id => id !== 1 && id !== 2)
        .map(id => ({ id }))
        .reverse()
    )
    const tx = { item: { findMany } }

    const refs = await getItemMentions(tx, { itemIds: withQuote, userId: 1 })
    expect(findMany).toHaveBeenCalledTimes(1)
    const queried = findMany.mock.calls[0][0].where.id.in
    expect(queried).toHaveLength(MAX_MENTION_CANDIDATES)
    expect(queried[0]).toBe(999)
    expect(queried).not.toContain(0)
    expect(queried).not.toContain(-5)
    expect(queried).not.toContain(999999999999)
    expect(refs).toHaveLength(MAX_ITEM_MENTIONS_PER_ITEM)
    expect(refs[0]).toEqual({ refereeId: 999 })
  })
})

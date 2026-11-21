/* eslint-env jest */
import { DEFAULT_POSTS_PICONEROS_FILTER, DEFAULT_COMMENTS_PICONEROS_FILTER, HOMEPAGE_POSTS_PICONEROS_FILTER, ITEM_SORTS, ITEM_SORT_LABELS, SUB_SORTS, SUB_SORT_LABELS, USER_SORTS, USER_SORT_LABELS } from '@/lib/constants'

test('feed filters default to -0.025 XMR, logged-out floor aligned', () => {
  // -0.025 XMR = -25000000000 piconeros: one downvote can't bury a post, but
  // sustained downvoting (net investment below -0.025) hides it by default.
  expect(DEFAULT_POSTS_PICONEROS_FILTER).toBe(-25000000000)
  expect(DEFAULT_COMMENTS_PICONEROS_FILTER).toBe(-25000000000)
  // logged-out homepage lit/top floor + unconditional `related` floor; kept as
  // a separate knob so the front page can be re-tuned independently of DEFAULT_*
  expect(HOMEPAGE_POSTS_PICONEROS_FILTER).toBe(-25000000000)
})

test('sort labels stay unambiguous across every dropdown', () => {
  // dropdown option values that flow through sortLabelToKey without being
  // map keys (profile items 'new', search 'relevance')
  const adjacent = ['new', 'relevance']
  const maps = [
    [USER_SORTS, USER_SORT_LABELS],
    [ITEM_SORTS, ITEM_SORT_LABELS],
    [SUB_SORTS, SUB_SORT_LABELS]
  ]

  const keys = new Set([...maps.flatMap(([sorts]) => sorts), ...adjacent])
  const owner = new Map()

  for (const [sorts, labels] of maps) {
    for (const [key, label] of Object.entries(labels)) {
      // labels map to real keys of their own map
      expect(sorts).toContain(key)
      // a label must never equal any selectable key: sortLabelToKey would
      // silently rewrite that URL key to a different sort
      expect(keys.has(label)).toBe(false)
      // a label reused across maps must resolve to the same key in each
      expect(owner.get(label) ?? key).toBe(key)
      owner.set(label, key)
    }
  }
})

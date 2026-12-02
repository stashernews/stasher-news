// Apollo cache updates for official AMA threads.

import { gql } from '@apollo/client'

// When a host's reply is posted or arrives live, its question gets the
// "answered" tag and the AMA's answered count goes up the first time.
export function markAmaAnswered (cache, comment) {
  const [rootId, questionId] = comment.path?.split('.') ?? []
  if (!comment.amaHost || comment.feeStatus === 'PENDING_FEE' || !questionId || questionId === String(comment.id)) return
  let first = false
  cache.modify({
    id: `Item:${questionId}`,
    fields: {
      amaAnswered (answered) {
        if (answered !== false) return answered
        first = true
        return true
      }
    }
  })
  if (!first) return
  const amaId = cache.readFragment({ id: `Item:${rootId}`, fragment: gql`fragment AmaOfThread on Item { ama { id } }` })?.ama?.id
  if (amaId) cache.modify({ id: `Ama:${amaId}`, fields: { answered: n => n + 1 } })
}

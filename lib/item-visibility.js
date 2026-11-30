// Share the fee and bounty checks across item and tip resolvers. Replies
// under stopped jobs keep their existing visibility.
export const FUNDED_BOUNTY_STATUSES = ['FUNDED', 'EXPIRED', 'AWARDED', 'REFUNDED', 'ROLLED_OVER']
export const LIVE_ITEM_SQL = `(COALESCE("Item"."feeStatus", 'FEE_NOT_REQUIRED') <> 'PENDING_FEE'
  AND ("Item"."bountyPiconeros" = 0 OR "Item"."bountyStatus" IN ('FUNDED','EXPIRED','AWARDED','REFUNDED','ROLLED_OVER')))`

export const authorOrLive = me => me
  ? `("Item"."userId" = ${Number(me.id)} OR ${LIVE_ITEM_SQL})`
  : LIVE_ITEM_SQL

// Parent and root reads admit deleted items as sanitized tombstones, even
// when they never cleared the fee or bounty gate.
export const authorOrLiveOrDeleted = me => me
  ? `("Item"."userId" = ${Number(me.id)} OR "Item"."deletedAt" IS NOT NULL OR ${LIVE_ITEM_SQL})`
  : `("Item"."deletedAt" IS NOT NULL OR ${LIVE_ITEM_SQL})`

export const authorOrLiveWhere = (me) => ({
  OR: [
    ...(me ? [{ userId: Number(me.id) }] : []),
    {
      AND: [
        { feeStatus: { not: 'PENDING_FEE' } },
        { OR: [{ bountyPiconeros: 0n }, { bountyStatus: { in: FUNDED_BOUNTY_STATUSES } }] }
      ]
    }
  ]
})

export const authorOrLiveOrDeletedWhere = (me) => ({
  OR: [
    ...(me ? [{ userId: Number(me.id) }] : []),
    { deletedAt: { not: null } },
    {
      AND: [
        { feeStatus: { not: 'PENDING_FEE' } },
        { OR: [{ bountyPiconeros: 0n }, { bountyStatus: { in: FUNDED_BOUNTY_STATUSES } }] }
      ]
    }
  ]
})

// Legacy rows can retain content after deletion. Keep only the exact
// tombstone strings produced by author deletion and fee reversal.
const DELETED_TEXT_TOMBSTONES = new Set([
  '*deleted by author*',
  '*deleted — fee never confirmed*'
])
const DELETED_TITLE_TOMBSTONES = new Set([
  'deleted by author',
  'deleted — fee never confirmed'
])
const DELETED_TITLE_FALLBACK = 'deleted by author'
const DELETED_ITEM_PROJECTED_FIELDS = [
  'company',
  'location',
  'remote',
  'uploadId',
  'noteId',
  'url',
  'pollCost',
  'pollOptions',
  'imgproxyUrls',
  'xPreview',
  'addendumText',
  'addendumUpdatedAt'
]

export function deletedItemProjection (item, me) {
  if (!item || item.deletedAt == null) return item
  if (me && Number(item.userId) === Number(me.id)) return item
  const projection = { ...item }
  for (const field of DELETED_ITEM_PROJECTED_FIELDS) projection[field] = null
  projection.text = typeof item.text === 'string' && DELETED_TEXT_TOMBSTONES.has(item.text)
    ? item.text
    : null
  projection.title = typeof item.title === 'string' && DELETED_TITLE_TOMBSTONES.has(item.title)
    ? item.title
    : DELETED_TITLE_FALLBACK
  return projection
}

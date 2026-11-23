import DataLoader from 'dataloader'
import { Prisma } from '@prisma/client'

// A creator reward is the POST Earn row the distributor writes for each awarded
// winner of the weekly contributor pool. Curator earns are TIP_* only and SHADOW
// runs write no Earn rows; the mode and status checks keep a FAILED run or any
// non-pool POST earn from ever counting.
//
// A run scores posts created in an earlier window (normally the week before
// its own period), so a win is dated by its post's UTC publish week and a run
// by the scoring window it recorded, never by the distribution period.
const WINS = Prisma.sql`
  FROM "Earn" e
  JOIN "RewardDistribution" d ON d.id = e."distributionId"
  JOIN "Item" i ON i.id = e."typeId"
  WHERE e.type = 'POST'
    AND d."contributorPoolMode" = 'ACTIVE'
    AND d.status <> 'FAILED'`

const POST_WEEK = Prisma.sql`date_trunc('week', i.created_at)`

// Latest win per post, batched per request: { rank, weekStart } or null.
export function createCreatorRewardLoader (models) {
  return new DataLoader(async (itemIds) => {
    const rows = await models.$queryRaw`
      SELECT DISTINCT ON (e."typeId") e."typeId" AS "itemId", e.rank, ${POST_WEEK} AS "weekStart"
      ${WINS}
        AND e."typeId" = ANY(${itemIds}::int[])
      ORDER BY e."typeId", d."periodEnd" DESC`
    const byItem = new Map(rows.map(r => [r.itemId, { rank: r.rank, weekStart: r.weekStart }]))
    return itemIds.map(id => byItem.get(id) ?? null)
  })
}

export async function countCreatorRewards (models, userId) {
  const [{ count }] = await models.$queryRaw`
    SELECT count(*)::int AS count ${WINS} AND e."userId" = ${userId}`
  return count
}

// Wins newest run first, best rank first; one author's when userId is set.
// windowStart/windowEnd are the run's scoring window (posts created in
// [windowStart, windowEnd)).
export async function listCreatorRewards (models, { userId = null, offset = 0, limit }) {
  const byUser = userId == null ? Prisma.empty : Prisma.sql`AND e."userId" = ${userId}`
  return await models.$queryRaw`
    SELECT e."typeId" AS "itemId", e.rank, ${POST_WEEK} AS "weekStart", d."periodEnd" AS "awardedAt",
      COALESCE((d."contributorParams"->'window'->>0)::timestamptz, ${POST_WEEK}) AS "windowStart",
      COALESCE((d."contributorParams"->'window'->>1)::timestamptz, ${POST_WEEK} + interval '7 days') AS "windowEnd"
    ${WINS} ${byUser}
    ORDER BY d."periodEnd" DESC, e.rank ASC, e.id ASC
    OFFSET ${offset} LIMIT ${limit}`
}

// One query for a page of wins' posts, in the wins' order.
export async function attachCreatorRewardItems (wins, loadItems) {
  const items = await loadItems(wins.map(w => w.itemId))
  const byId = new Map(items.map(item => [Number(item.id), item]))
  return wins.map(w => ({ ...w, item: byId.get(w.itemId) ?? null }))
}

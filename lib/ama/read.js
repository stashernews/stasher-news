// Read side of official AMAs: what readers see on the turf page and thread.
// Drafts are never shown; a cancelled AMA's thread reads as a normal post.

import DataLoader from 'dataloader'
import { Prisma } from '@prisma/client'
import { AMA_TURF } from '@/lib/constants'
import { POST_CLOSES_AFTER_MIN, STARTING_NOTICE_MS } from './rules'

// When an issued AMA is over: its end, or for one still waiting for its post,
// the close of the posting window.
const OVER_AT = Prisma.sql`(CASE WHEN a."itemId" IS NULL
  THEN a."endsAt" + make_interval(mins => ${POST_CLOSES_AFTER_MIN}::INTEGER) ELSE a."endsAt" END)`

export const amaPublished = alias => `COALESCE(${alias}."feeStatus", 'FEE_NOT_REQUIRED') <> 'PENDING_FEE'`

// Question and answered counts for an AMA row, for queries aliased "a".
export const AMA_COUNT_COLUMNS = Prisma.sql`
  COALESCE(counts.questions, 0)::int AS questions,
  COALESCE(counts.answered, 0)::int AS answered`

export const AMA_COUNT_JOIN = Prisma.sql`
  LEFT JOIN LATERAL (
    SELECT count(*) AS questions,
      count(*) FILTER (WHERE EXISTS (
        SELECT 1 FROM "Item" r
        JOIN "AmaHost" rh ON rh."amaId" = a.id AND rh."userId" = r."userId"
        WHERE r.path <@ q.path AND r.id <> q.id AND r."deletedAt" IS NULL
          AND ${Prisma.raw(amaPublished('r'))})) AS answered
    FROM "Item" q
    WHERE a."itemId" IS NOT NULL AND q."parentId" = a."itemId" AND q."deletedAt" IS NULL
      AND ${Prisma.raw(amaPublished('q'))}
      AND NOT EXISTS (SELECT 1 FROM "AmaHost" qh WHERE qh."amaId" = a.id AND qh."userId" = q."userId")
  ) counts ON true`

// An AMA's hosts, its question count (top-level comments by non-hosts) and
// how many of those have a host's reply anywhere under them.
const AMA_ROWS = where => Prisma.sql`
  SELECT a.*,
    COALESCE((SELECT array_agg(h."userId" ORDER BY h.created_at) FROM "AmaHost" h WHERE h."amaId" = a.id), '{}') AS "hostIds",
    ${AMA_COUNT_COLUMNS}
  FROM "Ama" a
  ${AMA_COUNT_JOIN}
  WHERE ${where}`

// The same rows without the counts, for threads shown in feeds.
const AMA_LIGHT_ROWS = where => Prisma.sql`
  SELECT a.*,
    COALESCE((SELECT array_agg(h."userId" ORDER BY h.created_at) FROM "AmaHost" h WHERE h."amaId" = a.id), '{}') AS "hostIds"
  FROM "Ama" a
  WHERE ${where}`

export async function readAmas (models, when) {
  switch (when) {
    case 'LIVE':
      return models.$queryRaw`${AMA_ROWS(Prisma.sql`a.status = 'ISSUED' AND a."itemId" IS NOT NULL
        AND a."startsAt" <= now() AND a."endsAt" > now()`)} ORDER BY a."startsAt"`
    case 'UPCOMING':
      return models.$queryRaw`${AMA_ROWS(Prisma.sql`a.status = 'ISSUED' AND ${OVER_AT} > now()
        AND (a."itemId" IS NULL OR a."startsAt" > now())`)} ORDER BY a."startsAt", a.id`
    default:
      return []
  }
}

export async function readAma (models, id) {
  const [row] = await models.$queryRaw`${AMA_ROWS(Prisma.sql`a.id = ${Number(id)}::INTEGER`)}`
  return row ?? null
}

// Request-scoped loaders, kept per GraphQL context so a comment tree costs one
// query per thread.
const loaders = new WeakMap()
function loadersFor (ctx) {
  let l = loaders.get(ctx)
  if (!l) {
    const { models } = ctx
    l = {
      // the shown AMA of a thread (by the thread's item id), or null
      byThread: new DataLoader(async ids => {
        const rows = await models.$queryRaw`${AMA_LIGHT_ROWS(Prisma.sql`a."itemId" = ANY(${ids}::int[]) AND a.status = 'ISSUED'`)}`
        const byItem = new Map(rows.map(r => [r.itemId, r]))
        return ids.map(id => byItem.get(id) ?? null)
      }),
      // question and answered counts, by AMA id
      counts: new DataLoader(async ids => {
        const rows = await models.$queryRaw`${AMA_ROWS(Prisma.sql`a.id = ANY(${ids}::int[])`)}`
        const byId = new Map(rows.map(r => [r.id, r]))
        return ids.map(id => byId.get(id) ?? { questions: 0, answered: 0 })
      }),
      // ids of a thread's answered questions
      answered: new DataLoader(async ids => {
        const rows = await models.$queryRaw`
          SELECT q."parentId" AS "threadId", q.id
          FROM "Item" q
          JOIN "Ama" a ON a."itemId" = q."parentId" AND a.status = 'ISSUED'
          WHERE q."parentId" = ANY(${ids}::int[])
            AND NOT EXISTS (SELECT 1 FROM "AmaHost" qh WHERE qh."amaId" = a.id AND qh."userId" = q."userId")
            AND EXISTS (
              SELECT 1 FROM "Item" r
              JOIN "AmaHost" rh ON rh."amaId" = a.id AND rh."userId" = r."userId"
              WHERE r.path <@ q.path AND r.id <> q.id AND r."deletedAt" IS NULL
                AND ${Prisma.raw(amaPublished('r'))})`
        const byThread = new Map(ids.map(id => [id, new Set()]))
        for (const r of rows) byThread.get(r.threadId)?.add(r.id)
        return ids.map(id => byThread.get(id))
      })
    }
    loaders.set(ctx, l)
  }
  return l
}

const threadIdOf = item => Number(item.parentId == null ? item.id : (item.rootId ?? item.parentId))

// An AMA's question or answered count, loaded only when asked for.
export async function amaCount (ctx, ama, field) {
  if (typeof ama[field] === 'number') return ama[field]
  return (await loadersFor(ctx).counts.load(ama.id))[field]
}

export async function amaForThread (ctx, item) {
  return loadersFor(ctx).byThread.load(threadIdOf(item))
}

// The issued official AMA a post is the thread of, or null, read directly
// (inside a transaction, say) rather than through the request's loader. Only
// a post in the AMA turf can be one.
export async function issuedAmaOfThread (models, item) {
  if (item.parentId != null || !item.subNames?.includes(AMA_TURF)) return null
  return await models.ama.findFirst({ where: { itemId: Number(item.id), status: 'ISSUED' }, select: { endsAt: true } })
}

// Whether the item's author hosts the AMA its thread belongs to.
export async function isAmaHostItem (ctx, item) {
  const ama = await amaForThread(ctx, item)
  return !!ama && ama.hostIds.includes(Number(item.userId))
}

// Whether a question (a top-level comment by a non-host) has a host's reply.
// Null for anything that isn't a question.
export async function isAnsweredQuestion (ctx, item) {
  if (item.parentId == null || Number(item.rootId ?? item.parentId) !== Number(item.parentId)) return null
  const ama = await amaForThread(ctx, item)
  if (!ama || ama.hostIds.includes(Number(item.userId))) return null
  return (await loadersFor(ctx).answered.load(Number(item.parentId))).has(Number(item.id))
}

// SQL for the comments filter: top-level questions with no host reply under
// them as of the list's cursor time, so the list holds still while it's paged.
// Bound against the AMA's host ids.
export function unansweredClause (hostIdsParam, asOfParam) {
  return `"Item"."userId" <> ALL(${hostIdsParam}::int[])
    AND "Item"."deletedAt" IS NULL
    AND ${amaPublished('"Item"')}
    AND COALESCE("Item"."feePublishedAt", "Item".created_at) <= ${asOfParam}
    AND NOT EXISTS (
      SELECT 1 FROM "Item" h
      WHERE h.path <@ "Item".path AND h.id <> "Item".id
        AND h."userId" = ANY(${hostIdsParam}::int[])
        AND (h."deletedAt" IS NULL OR h."deletedAt" > ${asOfParam})
        AND ${amaPublished('h')}
        AND COALESCE(h."feePublishedAt", h.created_at) <= ${asOfParam})`
}

// Notification entries derived from the AMA rows. $1 is the user id and $2
// the notification cursor time. The invite shows from the later of the
// issue and the host's own invitation; the reminder and live entries show
// once the thread exists.
const STARTING_AT = `GREATEST(a."startsAt" - interval '${STARTING_NOTICE_MS / 60000} minutes', t.created_at, r.created_at)`
export const AMA_NOTICES_SQL = `
  (SELECT 'invite-' || a.id AS id, GREATEST(a."issuedAt", h.created_at) AS "sortTime",
    NULL::INTEGER AS "earnedPiconeros", 'AmaNotice' AS type
  FROM "AmaHost" h JOIN "Ama" a ON a.id = h."amaId"
  WHERE h."userId" = $1 AND a.status = 'ISSUED' AND a."issuedAt" IS NOT NULL
    AND GREATEST(a."issuedAt", h.created_at) < $2)
  UNION ALL
  (SELECT 'starting-' || a.id AS id, ${STARTING_AT} AS "sortTime",
    NULL::INTEGER AS "earnedPiconeros", 'AmaNotice' AS type
  FROM "AmaReminder" r JOIN "Ama" a ON a.id = r."amaId" JOIN "Item" t ON t.id = a."itemId"
  WHERE r."userId" = $1 AND a.status = 'ISSUED'
    AND NOT EXISTS (SELECT 1 FROM "AmaHost" h WHERE h."amaId" = a.id AND h."userId" = $1)
    AND ${STARTING_AT} < LEAST($2, a."startsAt")
    AND ${STARTING_AT} <= now())
  UNION ALL
  (SELECT 'live-' || a.id AS id, GREATEST(a."startsAt", t.created_at) AS "sortTime",
    NULL::INTEGER AS "earnedPiconeros", 'AmaNotice' AS type
  FROM "Ama" a JOIN "Item" t ON t.id = a."itemId"
  WHERE a.status = 'ISSUED'
    AND GREATEST(a."startsAt", t.created_at) < LEAST($2, a."endsAt")
    AND GREATEST(a."startsAt", t.created_at) <= now()
    AND NOT EXISTS (SELECT 1 FROM "AmaHost" h WHERE h."amaId" = a.id AND h."userId" = $1)
    AND (EXISTS (SELECT 1 FROM "AmaReminder" r WHERE r."amaId" = a.id AND r."userId" = $1)
      OR (a."notifyLive" AND EXISTS (
        SELECT 1 FROM "SubSubscription" s WHERE s."subName" = '${AMA_TURF}' AND s."userId" = $1
          AND s.created_at <= GREATEST(a."startsAt", t.created_at))
        AND NOT EXISTS (SELECT 1 FROM "Mute" m WHERE m."muterId" = $1 AND m."mutedId" = t."userId"))))`

export async function hasNewAmaNotice (models, userId, since) {
  const [row] = await models.$queryRawUnsafe(`
    SELECT EXISTS(
      SELECT 1 FROM (${AMA_NOTICES_SQL}) n WHERE n."sortTime" > $3) AS exists`, userId, new Date(), since)
  return row.exists
}

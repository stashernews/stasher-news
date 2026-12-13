import { timeUnitForRange, whenRange } from '@/lib/time'
import { Prisma } from '@prisma/client'

const ALL_SUB = 'all'

// Private overview: the same observation/range semantics, with whole-piconero
// results instead of the public growth charts' legacy millisat/JSON numbers.
export async function readAdminGrowth (models, now = new Date()) {
  const from = new Date(now.getTime() - 7 * 86400000)
  const [totals, tips] = await Promise.all([
    models.$queryRaw`
      SELECT
        (SELECT count(*)::int FROM users WHERE ${inRange(Prisma.sql`users.created_at`, from, now)}) AS registrations,
        (SELECT count(*)::int FROM "Item" WHERE NOT bio AND "parentId" IS NULL AND ${inRange(Prisma.sql`"Item".created_at`, from, now)}) AS posts,
        (SELECT count(*)::int FROM "Item" WHERE "parentId" IS NOT NULL AND ${inRange(Prisma.sql`"Item".created_at`, from, now)}) AS comments`,
    models.$queryRaw`
      WITH tips AS (
        SELECT t.piconeros, t."confirmedAt" AT TIME ZONE 'UTC' AS at
        FROM "ObservedTip" t
        JOIN "MoneroAccount" ma ON ma.id = t."recipientAccountId"
        WHERE t.state = 'CONFIRMED' AND ma."ownerUserId" IS NOT NULL
          AND ${inRange(Prisma.sql`t."confirmedAt"`, from, now)}
      )
      SELECT ${from}::timestamptz + n * INTERVAL '1 day' AS time,
        COALESCE(sum(tips.piconeros), 0)::bigint AS piconeros
      FROM generate_series(0, 6) n
      LEFT JOIN tips ON tips.at >= ${from}::timestamptz + n * INTERVAL '1 day'
        AND tips.at < ${from}::timestamptz + (n + 1) * INTERVAL '1 day'
      GROUP BY n ORDER BY n`
  ])
  return { ...totals[0], from: from.toISOString(), to: now.toISOString(), tips: tips.map(point => ({ time: point.time.toISOString(), piconeros: String(point.piconeros) })) }
}

// timeHelper builds the zero-filled generate_series buckets (kept from the
// Agg-table era). `series` buckets are timestamptz truncated at America/Chicago
// boundaries; every live aggregation below buckets observations the same way.
function timeHelper (when, from, to) {
  const [fromDate, toDate] = whenRange(when, from, to)
  const granularity = timeUnitForRange([fromDate, toDate]).toUpperCase()
  const step = Prisma.sql`${`1 ${granularity}`}::interval`
  const clamp = granularity === 'HOUR' ? Prisma.empty : Prisma.sql`- ${step}`
  const series = Prisma.sql`
    SELECT generate_series(date_trunc(${granularity}, ${fromDate}::timestamptz at time zone 'America/Chicago'),
      date_trunc(${granularity},
        ${toDate}::timestamptz at time zone 'America/Chicago' ${clamp}),
        ${step})::timestamp at time zone 'America/Chicago' as "timeBucket"`
  return { fromDate, toDate, granularity, step, series }
}

// Bucket expression for observation timestamps. confirmedAt/created_at are
// timestamp-without-time-zone columns holding UTC wall time (session TZ is
// UTC), so: naive -> UTC instant -> CT wall -> truncate -> CT instant. This
// matches series."timeBucket" exactly.
function bucket (granularity, column) {
  return Prisma.sql`date_trunc(${granularity}, ${column} AT TIME ZONE 'UTC' AT TIME ZONE 'America/Chicago') AT TIME ZONE 'America/Chicago'`
}

// Range + UTC-interpretation guards used everywhere below.
function inRange (column, fromDate, toDate) {
  return Prisma.sql`${column} AT TIME ZONE 'UTC' >= ${fromDate}::timestamptz AND ${column} AT TIME ZONE 'UTC' < ${toDate}::timestamptz`
}

const findSub = async (subName, { subLoader }) => {
  if (subName) {
    return subName === 'all' ? ALL_SUB : await subLoader.load(subName)
  }
  return null
}

// ---- observation scoping (per slice) ----

function tipScope (sub, me) {
  if (sub === ALL_SUB || (!sub && !me)) return Prisma.empty
  if (sub) {
    return Prisma.sql`AND t."postId" IN (SELECT "Item".id FROM "Item" WHERE "Item"."subName" = ${sub.name})`
  }
  return Prisma.sql`AND ma."ownerUserId" = ${me.id}`
}

function downvoteScope (sub, me) {
  if (sub === ALL_SUB || (!sub && !me)) return Prisma.empty
  if (sub) {
    return Prisma.sql`AND b."postId" IN (SELECT "Item".id FROM "Item" WHERE "Item"."subName" = ${sub.name})`
  }
  return Prisma.sql`AND b."downvoterId" = ${me.id}`
}

function feeScope (sub, me) {
  if (sub === ALL_SUB || (!sub && !me)) return Prisma.empty
  if (sub) {
    // A paid boost (feeType BOOST, postId, no subName) belongs to every
    // territory that carries the boosted item's root thread. If the root has
    // no ItemSub rows, fall back to its legacy subName.
    return Prisma.sql`AND CASE WHEN f."feeType" = 'BOOST' THEN EXISTS (
        SELECT 1
        FROM "Item" boosted
        JOIN "Item" root ON root.id = COALESCE(boosted."rootId", boosted.id)
        LEFT JOIN "ItemSub" membership ON membership."itemId" = root.id AND membership."subName" = ${sub.name}
        WHERE boosted.id = f."postId" AND (
          membership."itemId" IS NOT NULL OR (
            root."subName" = ${sub.name} AND NOT EXISTS (
              SELECT 1 FROM "ItemSub" WHERE "itemId" = root.id
            )
          )
        )
      ) ELSE f."subName" = ${sub.name}
        OR f."postId" IN (SELECT "Item".id FROM "Item" WHERE "Item"."subName" = ${sub.name})
      END`
  }
  return Prisma.sql`AND p."userId" = ${me.id}`
}

// Spend-category label for a PayIn-linked fee observation. DONATE and BOOST
// carry their own labels; the four territory fee types group as TERRITORY; any
// other fee type lands in OTHER so it can never inflate territory spend.
function feeSpendCategory () {
  return Prisma.sql`CASE
    WHEN f."feeType" = 'POSTING' THEN 'POSTING'
    WHEN f."feeType" = 'DONATE' THEN 'DONATE'
    WHEN f."feeType" = 'BOOST' THEN 'BOOST'
    WHEN f."feeType" IN ('TERRITORY_CREATE', 'TERRITORY_BILLING', 'TERRITORY_UNARCHIVE', 'TERRITORY_UPDATE') THEN 'TERRITORY'
    ELSE 'OTHER'
  END`
}

// Returns the slice's scope-able user (the viewer) for every resolver, or
// null when sub-scoped or global. Used uniformly by growthTotals + the time
// series resolvers so the scope helpers get one consistent shape.
function sliceUser (sub, me) {
  return sub === ALL_SUB || sub ? null : me
}

export default {
  Query: {
    growthTotals: async (parent, { when, to, from, sub: subName, mine }, ctx) => {
      const { me, models } = ctx
      const { fromDate, toDate } = timeHelper(when, from, to)
      const sub = await findSub(subName, ctx)
      const user = sliceUser(sub, mine ? me : null)

      const spendResult = await models.$queryRaw`
        SELECT
          COALESCE(SUM(x.piconeros), 0) / 1000 AS spending,
          COUNT(*)::int AS items
        FROM (
          SELECT b.piconeros
          FROM "ObservedDownvote" b
          WHERE b.state = 'CONFIRMED'
            AND ${inRange(Prisma.sql`b."confirmedAt"`, fromDate, toDate)}
            ${downvoteScope(sub, user)}
          UNION ALL
          SELECT f.piconeros
          FROM "FeeObservation" f
          JOIN "PayIn" p ON p.id = f."payInId"
          WHERE f.state = 'CONFIRMED'
            AND ${inRange(Prisma.sql`f."confirmedAt"`, fromDate, toDate)}
            ${feeScope(sub, user)}
        ) x`

      const stashResult = await models.$queryRaw`
        SELECT COALESCE(SUM(t.piconeros), 0) / 1000 AS stashing
        FROM "ObservedTip" t
        JOIN "MoneroAccount" ma ON ma.id = t."recipientAccountId"
        WHERE t.state = 'CONFIRMED'
          AND ma."ownerUserId" IS NOT NULL
          AND ${inRange(Prisma.sql`t."confirmedAt"`, fromDate, toDate)}
          ${tipScope(sub, user)}`

      let registrations = null
      if (sub === ALL_SUB && !mine) {
        const regResult = await models.$queryRaw`
          SELECT count(*)::int AS registrations
          FROM users
          WHERE ${inRange(Prisma.sql`users."created_at"`, fromDate, toDate)}`
        registrations = regResult[0]?.registrations || 0
      }

      return {
        spending: spendResult[0]?.spending || 0,
        items: spendResult[0]?.items || 0,
        stashing: stashResult[0]?.stashing || 0,
        registrations
      }
    },
    registrationGrowth: async (parent, { when, from, to }, { models }) => {
      const { granularity, series, fromDate, toDate } = timeHelper(when, from, to)

      return await models.$queryRaw`
        WITH series AS (
          ${series}
        ), registrations AS (
          SELECT ${bucket(granularity, Prisma.sql`u."created_at"`)} AS "timeBucket",
            count(*) AS count,
            count(*) FILTER (WHERE u."inviteId" IS NOT NULL) AS "invitedCount",
            count(*) FILTER (WHERE u."referrerId" IS NOT NULL) AS "referredCount"
          FROM users u
          WHERE ${inRange(Prisma.sql`u."created_at"`, fromDate, toDate)}
          GROUP BY 1
        )
        SELECT series."timeBucket" AS time, json_build_array(
          json_build_object('name', 'invited', 'value', COALESCE(sum(registrations."invitedCount"), 0)),
          json_build_object('name', 'referrals', 'value', COALESCE(sum(registrations."referredCount"), 0) - COALESCE(sum(registrations."invitedCount"), 0)),
          json_build_object('name', 'organic', 'value', COALESCE(sum(registrations.count), 0) - COALESCE(sum(registrations."referredCount"), 0))
        ) AS data
        FROM series
        LEFT JOIN registrations ON registrations."timeBucket" = series."timeBucket"
        GROUP BY series."timeBucket"
        ORDER BY series."timeBucket" ASC`
    },
    spenderGrowth: async (parent, { when, to, from, sub: subName, mine }, ctx) => {
      const { me, models } = ctx
      const { granularity, series, fromDate, toDate } = timeHelper(when, from, to)
      const sub = await findSub(subName, ctx)
      const user = sliceUser(sub, mine ? me : null)

      return await models.$queryRaw`
        WITH series AS (
          ${series}
        ), events AS (
          SELECT ${bucket(granularity, Prisma.sql`b."confirmedAt"`)} AS "timeBucket",
            'DOWNVOTE' AS category, b."downvoterId" AS "userId"
          FROM "ObservedDownvote" b
          WHERE b.state = 'CONFIRMED' AND b."downvoterId" IS NOT NULL
            AND ${inRange(Prisma.sql`b."confirmedAt"`, fromDate, toDate)}
            ${downvoteScope(sub, user)}
          UNION ALL
          SELECT ${bucket(granularity, Prisma.sql`f."confirmedAt"`)} AS "timeBucket",
            ${feeSpendCategory()} AS category, p."userId" AS "userId"
          FROM "FeeObservation" f
          JOIN "PayIn" p ON p.id = f."payInId"
          WHERE f.state = 'CONFIRMED'
            AND ${inRange(Prisma.sql`f."confirmedAt"`, fromDate, toDate)}
            ${feeScope(sub, user)}
        ), spenders AS (
          SELECT "timeBucket", category, count(DISTINCT "userId") AS value
          FROM events
          GROUP BY 1, 2
        ), totals AS (
          SELECT "timeBucket", count(DISTINCT "userId") AS value
          FROM events
          GROUP BY 1
        )
        SELECT series."timeBucket" AS time,
          (COALESCE(jsonb_agg(jsonb_build_object('name', spenders.category, 'value', spenders.value)) FILTER (WHERE spenders.category IS NOT NULL), '[]'::jsonb)
            || COALESCE((SELECT jsonb_build_array(jsonb_build_object('name', 'total', 'value', t.value)) FROM totals t WHERE t."timeBucket" = series."timeBucket"), '[]'::jsonb)) AS data
        FROM series
        LEFT JOIN spenders ON spenders."timeBucket" = series."timeBucket"
        GROUP BY series."timeBucket"
        ORDER BY series."timeBucket" ASC`
    },
    spendingGrowth: async (parent, { when, to, from, sub: subName, mine }, ctx) => {
      const { me, models } = ctx
      const { granularity, series, fromDate, toDate } = timeHelper(when, from, to)
      const sub = await findSub(subName, ctx)
      const user = sliceUser(sub, mine ? me : null)

      return await models.$queryRaw`
        WITH series AS (
          ${series}
        ), spends AS (
          SELECT ${bucket(granularity, Prisma.sql`b."confirmedAt"`)} AS "timeBucket",
            'DOWNVOTE' AS name, sum(b.piconeros) AS value
          FROM "ObservedDownvote" b
          WHERE b.state = 'CONFIRMED'
            AND ${inRange(Prisma.sql`b."confirmedAt"`, fromDate, toDate)}
            ${downvoteScope(sub, user)}
          GROUP BY 1
          UNION ALL
          SELECT ${bucket(granularity, Prisma.sql`f."confirmedAt"`)} AS "timeBucket",
            ${feeSpendCategory()} AS name,
            sum(f.piconeros) AS value
          FROM "FeeObservation" f
          JOIN "PayIn" p ON p.id = f."payInId"
          WHERE f.state = 'CONFIRMED'
            AND ${inRange(Prisma.sql`f."confirmedAt"`, fromDate, toDate)}
            ${feeScope(sub, user)}
          GROUP BY 1, 2
        )
        SELECT series."timeBucket" AS time,
          COALESCE(
            jsonb_agg(jsonb_build_object('name', spends.name, 'value', spends.value / 1000)) FILTER (WHERE spends.name IS NOT NULL),
            '[]'::jsonb
          ) AS data
        FROM series
        LEFT JOIN spends ON spends."timeBucket" = series."timeBucket"
        GROUP BY series."timeBucket"
        ORDER BY series."timeBucket" ASC`
    },
    itemGrowth: async (parent, { when, to, from, sub: subName, mine }, ctx) => {
      const { me, models } = ctx
      const { granularity, series, fromDate, toDate } = timeHelper(when, from, to)
      const sub = await findSub(subName, ctx)
      const user = sliceUser(sub, mine ? me : null)

      return await models.$queryRaw`
        WITH series AS (
          ${series}
        ), spends AS (
          SELECT ${bucket(granularity, Prisma.sql`b."confirmedAt"`)} AS "timeBucket",
            'DOWNVOTE' AS name, COUNT(*) AS value
          FROM "ObservedDownvote" b
          WHERE b.state = 'CONFIRMED'
            AND ${inRange(Prisma.sql`b."confirmedAt"`, fromDate, toDate)}
            ${downvoteScope(sub, user)}
          GROUP BY 1
          UNION ALL
          SELECT ${bucket(granularity, Prisma.sql`f."confirmedAt"`)} AS "timeBucket",
            ${feeSpendCategory()} AS name,
            COUNT(*) AS value
          FROM "FeeObservation" f
          JOIN "PayIn" p ON p.id = f."payInId"
          WHERE f.state = 'CONFIRMED'
            AND ${inRange(Prisma.sql`f."confirmedAt"`, fromDate, toDate)}
            ${feeScope(sub, user)}
          GROUP BY 1, 2
        )
        SELECT series."timeBucket" AS time,
          COALESCE(
            jsonb_agg(jsonb_build_object('name', spends.name, 'value', spends.value)) FILTER (WHERE spends.name IS NOT NULL),
            '[]'::jsonb
          ) AS data
        FROM series
        LEFT JOIN spends ON spends."timeBucket" = series."timeBucket"
        GROUP BY series."timeBucket"
        ORDER BY series."timeBucket" ASC`
    },
    stasherGrowth: async (parent, { when, to, from, sub: subName, mine }, ctx) => {
      const { me, models } = ctx
      const { granularity, series, fromDate, toDate } = timeHelper(when, from, to)
      const sub = await findSub(subName, ctx)
      const user = sliceUser(sub, mine ? me : null)

      return await models.$queryRaw`
        WITH series AS (
          ${series}
        ), stashers AS (
          SELECT ${bucket(granularity, Prisma.sql`t."confirmedAt"`)} AS "timeBucket",
            count(DISTINCT ma."ownerUserId") AS value
          FROM "ObservedTip" t
          JOIN "MoneroAccount" ma ON ma.id = t."recipientAccountId"
          WHERE t.state = 'CONFIRMED'
            AND ma."ownerUserId" IS NOT NULL
            AND ${inRange(Prisma.sql`t."confirmedAt"`, fromDate, toDate)}
            ${tipScope(sub, user)}
          GROUP BY 1
        )
        SELECT series."timeBucket" AS time,
          jsonb_build_array(
            jsonb_build_object('name', 'TIP', 'value', COALESCE(stashers.value, 0)),
            jsonb_build_object('name', 'total', 'value', COALESCE(stashers.value, 0))
          ) AS data
        FROM series
        LEFT JOIN stashers ON stashers."timeBucket" = series."timeBucket"
        ORDER BY series."timeBucket" ASC`
    },
    stashingGrowth: async (parent, { when, to, from, sub: subName, mine }, ctx) => {
      const { me, models } = ctx
      const { granularity, series, fromDate, toDate } = timeHelper(when, from, to)
      const sub = await findSub(subName, ctx)
      const user = sliceUser(sub, mine ? me : null)

      return await models.$queryRaw`
        WITH series AS (
          ${series}
        ), tips AS (
          SELECT ${bucket(granularity, Prisma.sql`t."confirmedAt"`)} AS "timeBucket",
            sum(t.piconeros) AS value
          FROM "ObservedTip" t
          JOIN "MoneroAccount" ma ON ma.id = t."recipientAccountId"
          WHERE t.state = 'CONFIRMED'
            AND ma."ownerUserId" IS NOT NULL
            AND ${inRange(Prisma.sql`t."confirmedAt"`, fromDate, toDate)}
            ${tipScope(sub, user)}
          GROUP BY 1
        )
        SELECT series."timeBucket" AS time,
          jsonb_build_array(
            jsonb_build_object('name', 'TIP', 'value', COALESCE(tips.value, 0) / 1000)
          ) AS data
        FROM series
        LEFT JOIN tips ON tips."timeBucket" = series."timeBucket"
        ORDER BY series."timeBucket" ASC`
    }
  }
}

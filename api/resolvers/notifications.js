import { decodeCursor, LIMIT, nextNoteCursorEncoded } from '@/lib/cursor'
import { sqlValueBinder } from '@/lib/sql-parameters'
import { getItem, filterClause, whereClause, muteClause, activeOrMine, payInJoinFilter } from './item'
import { pushSubscriptionSchema, validateSchema } from '@/lib/validate'
import { sendPushSubscriptionReply } from '@/lib/webPush'
import { getSub } from './sub'
import { GqlAuthenticationError, GqlInputError } from '@/lib/error'
import { getPayIn } from './payIn'
import { PAY_IN_NOTIFICATION_TYPES, WALLET_RETRY_BEFORE_MS, WALLET_MAX_RETRIES } from '@/lib/constants'
import { lexicalHTMLGenerator } from '@/lib/lexical/server/html'
import { cycleDay, flameUpTierForLevel, utcDay } from '@/lib/quests'
import { saveSubscription, deleteSubscription } from '@/api/pushSubscriptions'
import { GIFT_NOTICES_SQL, userGift } from '@/lib/turfGift/gifts'
import { AMA_NOTICES_SQL, readAma } from '@/lib/ama/read'
import { quoteUrl } from '@/lib/url'

const PAY_IN_NOTIFICATION_TYPES_SQL = PAY_IN_NOTIFICATION_TYPES.map(type => `'${type}'`).join(', ')

export default {
  Query: {
    notifications: async (parent, { cursor, inc }, ctx) => {
      const { me, models, userLoader } = ctx
      const decodedCursor = decodeCursor(cursor)
      if (!me) {
        throw new GqlAuthenticationError()
      }

      const meFull = await userLoader.load(me.id)
      if (!meFull) {
        // stale session (deleted user row): nothing to notify about
        return {
          lastChecked: null,
          cursor: null,
          notifications: []
        }
      }

      /*
        So that we can cursor over results, we union notifications together ...
        this requires we have the same number of columns in all results

        select "Item".id, NULL as earnedSats, "Item".created_at as created_at from
        "Item" JOIN "Item" p ON "Item"."parentId" = p.id AND p."userId" = 622 AND
        "Item"."userId" <> 622 UNION ALL select "Item".id, "Vote".sats as earnedSats,
        "Vote".created_at as created_at FROM "Item" LEFT JOIN "Vote" on
        "Vote"."itemId" = "Item".id AND "Vote"."userId" <> 622 AND "Vote".boost = false
        WHERE "Item"."userId" = 622 ORDER BY created_at DESC;

        Because we want to "collapse" time adjacent votes in the result

        select vote.id, sum(vote."earnedSats") as "earnedSats", max(vote.voted_at)
        as "createdAt" from (select "Item".*, "Vote".sats as "earnedSats",
        "Vote".created_at as voted_at, ROW_NUMBER() OVER(ORDER BY "Vote".created_at) -
        ROW_NUMBER() OVER(PARTITION BY "Item".id ORDER BY "Vote".created_at) as island
        FROM "Item" LEFT JOIN "Vote" on "Vote"."itemId" = "Item".id AND
        "Vote"."userId" <> 622 AND "Vote".boost = false WHERE "Item"."userId" = 622)
        as vote group by vote.id, vote.island order by max(vote.voted_at) desc;

        We can also "collapse" votes occuring within 1 hour intervals of each other
        (I haven't yet combined with the above collapsing method .. but might be
        overkill)

        select "Item".id, sum("Vote".sats) as earnedSats, max("Vote".created_at)
        as created_at, ROW_NUMBER() OVER(ORDER BY max("Vote".created_at)) - ROW_NUMBER()
        OVER(PARTITION BY "Item".id ORDER BY max("Vote".created_at)) as island FROM
        "Item" LEFT JOIN "Vote" on "Vote"."itemId" = "Item".id AND "Vote"."userId" <> 622
        AND "Vote".boost = false WHERE "Item"."userId" = 622 group by "Item".id,
        date_trunc('hour', "Vote".created_at) order by created_at desc;

        island approach we used to take
        (SELECT ${ITEM_SUBQUERY_FIELDS}, max(subquery.voted_at) as "sortTime",
          sum(subquery.sats) as "earnedSats", false as mention
          FROM
          (SELECT ${ITEM_FIELDS}, "ItemAct".created_at as voted_at, "ItemAct".sats,
            ROW_NUMBER() OVER(ORDER BY "ItemAct".created_at) -
            ROW_NUMBER() OVER(PARTITION BY "Item".id ORDER BY "ItemAct".created_at) as island
            FROM "ItemAct"
            JOIN "Item" on "ItemAct"."itemId" = "Item".id
            WHERE "ItemAct"."userId" <> $1
            AND "ItemAct".created_at <= $2
            AND "ItemAct".act <> 'BOOST'
            AND "Item"."userId" = $1) subquery
          GROUP BY ${ITEM_SUBQUERY_FIELDS}, subquery.island
          ORDER BY max(subquery.voted_at) desc
          LIMIT ${LIMIT}+$3)
      */

      // HACK to make notifications faster, we only return a limited sub set of the unioned
      // queries ... we only ever need at most LIMIT+current offset in the child queries to
      // have enough items to return in the union

      const queries = []

      const itemDrivenQueries = []
      const quoteParams = meFull.noteItemMentions ? [quoteUrl('')] : []
      const filters = sqlValueBinder(2 + quoteParams.length)

      // Thread subscriptions
      itemDrivenQueries.push(
        `SELECT "Item".*, "Item".created_at AS "sortTime", 'Reply' AS type, FALSE AS "isQuote"
          FROM "ThreadSubscription"
          JOIN "Reply" r ON "ThreadSubscription"."itemId" = r."ancestorId"
          JOIN "Item" ON r."itemId" = "Item".id
          ${whereClause(
            '"ThreadSubscription"."userId" = $1',
            'r.created_at >= "ThreadSubscription".created_at',
            'r.created_at < $2',
            'r."userId" <> $1',
            ...(meFull.noteAllDescendants ? [] : ['r.level = 1'])
          )}
          ORDER BY "sortTime" DESC
          LIMIT ${LIMIT}`
      )

      // User subscriptions
      // Only include posts or comments created after the corresponding subscription was enabled, not _all_ from history
      itemDrivenQueries.push(
        `SELECT "Item".*, "Item".created_at AS "sortTime", 'FollowActivity' AS type, FALSE AS "isQuote"
          FROM "Item"
          JOIN "UserSubscription" ON "Item"."userId" = "UserSubscription"."followeeId"
          ${whereClause(
            '"Item".created_at < $2',
            '"UserSubscription"."followerId" = $1',
            `(
              ("Item"."parentId" IS NULL AND "UserSubscription"."postsSubscribedAt" IS NOT NULL AND "Item".created_at >= "UserSubscription"."postsSubscribedAt")
              OR ("Item"."parentId" IS NOT NULL AND "UserSubscription"."commentsSubscribedAt" IS NOT NULL AND "Item".created_at >= "UserSubscription"."commentsSubscribedAt")
            )`
          )}
          ORDER BY "sortTime" DESC
          LIMIT ${LIMIT}`
      )

      // Territory subscriptions
      itemDrivenQueries.push(
        `SELECT "Item".*, "Item".created_at AS "sortTime", 'TerritoryPost' AS type, FALSE AS "isQuote"
          FROM "Item"
          JOIN "SubSubscription" ON "Item"."subNames" @> ARRAY["SubSubscription"."subName"]::CITEXT[]
          ${whereClause(
            '"Item".created_at < $2',
            '"SubSubscription"."userId" = $1',
            '"Item"."userId" <> $1',
            '"Item"."parentId" IS NULL',
            '"Item".created_at >= "SubSubscription".created_at'
          )}
          ORDER BY "sortTime" DESC
          LIMIT ${LIMIT}`
      )

      // mentions
      if (meFull.noteMentions) {
        itemDrivenQueries.push(
          `SELECT "Item".*, "Mention".created_at AS "sortTime", 'Mention' AS type, FALSE AS "isQuote"
            FROM "Mention"
            JOIN "Item" ON "Mention"."itemId" = "Item".id
            ${whereClause(
              '"Item".created_at < $2',
              '"Mention"."userId" = $1',
              '"Item"."userId" <> $1',
              '"Item".bio = FALSE'
            )}
            ORDER BY "sortTime" DESC
            LIMIT ${LIMIT}`
        )
      }
      // item mentions
      if (meFull.noteItemMentions) {
        itemDrivenQueries.push(
          `SELECT "Referrer".*, "ItemMention".created_at AS "sortTime", 'ItemMention' AS type,
            COALESCE("Referrer".url = ($3::text || "Referee".id::text)
              AND "Referrer"."parentId" IS NULL
              AND ('jobs' = ANY("Referrer"."subNames")) IS NOT TRUE, FALSE) AS "isQuote"
            FROM "ItemMention"
            JOIN "Item" "Referee" ON "ItemMention"."refereeId" = "Referee".id
            JOIN "Item" "Referrer" ON "ItemMention"."referrerId" = "Referrer".id
            ${whereClause(
              '"ItemMention".created_at < $2',
              '"Referrer"."userId" <> $1',
              '"Referee"."userId" = $1',
              '"Referrer".bio = FALSE'
            )}
            ORDER BY "sortTime" DESC
            LIMIT ${LIMIT}`
        )
      }
      // Keep one entry per item, with an explicit quote taking precedence.
      queries.push(
        // Only record per item ID
        `(
          SELECT DISTINCT ON (id) "Item".id::TEXT, "Item"."sortTime", NULL::INTEGER AS "earnedPiconeros", "Item".type
          FROM (
            ${itemDrivenQueries.map(q => `(${q})`).join(' UNION ALL ')}
          ) as "Item"
          ${payInJoinFilter(me)}
          ${whereClause(
            '"Item".created_at < $2',
            '"Item"."deletedAt" IS NULL',
            await filterClause(null, null, null, { ...ctx, bind: filters.bind }),
            muteClause(me),
            activeOrMine(me))}
          ORDER BY id ASC, "Item"."isQuote" DESC, CASE
            WHEN type = 'Mention' THEN 1
            WHEN type = 'Reply' THEN 2
            WHEN type = 'FollowActivity' THEN 3
            WHEN type = 'TerritoryPost' THEN 4
            WHEN type = 'ItemMention' THEN 5
          END ASC, "Item"."sortTime" DESC
        )`
      )

      // territory transfers
      queries.push(
        `(SELECT "TerritoryTransfer".id::text, "TerritoryTransfer"."created_at" AS "sortTime", NULL::INTEGER as "earnedPiconeros",
          'TerritoryTransfer' AS type
          FROM "TerritoryTransfer"
          WHERE "TerritoryTransfer"."newUserId" = $1
          AND "TerritoryTransfer"."created_at" <= $2
          ORDER BY "sortTime" DESC
          LIMIT ${LIMIT})`
      )

      // turf-owner revenue: one row per CONFIRMED owner-routed fee receipt.
      // Not env-gated: receipts only exist when the feature was on, so
      // historical receipts still notify on a dormant deployment.
      if (meFull.noteEarning) {
        queries.push(
          `(SELECT "ObservedSubFee".id::text, "ObservedSubFee"."confirmed_at" AS "sortTime",
            "ObservedSubFee".piconeros AS "earnedPiconeros", 'Revenue' AS type
            FROM "ObservedSubFee"
            WHERE "ObservedSubFee"."owner_user_id" = $1
              AND "ObservedSubFee".state = 'CONFIRMED'
              AND "ObservedSubFee"."confirmed_at" <= $2
            ORDER BY "sortTime" DESC
            LIMIT ${LIMIT})`
        )
        // bounty award: escrow payouts surface once the payout tx actually
        // goes out (SENT/CONFIRMED), so the notification never precedes the
        // money. QUEUED payouts stay hidden (the award decision is not yet a
        // transfer); FAILED payouts never notify.
        queries.push(
          `(SELECT "BountyPayment".id::text,
            COALESCE("BountyPayment"."confirmedAt", "BountyPayment"."sentAt") AS "sortTime",
            "BountyPayment".piconeros AS "earnedPiconeros", 'BountyPayment' AS type
            FROM "BountyPayment"
            WHERE "BountyPayment"."winnerUserId" = $1
              AND "BountyPayment".kind = 'AWARD'
              AND "BountyPayment".state IN ('SENT', 'CONFIRMED')
              AND COALESCE("BountyPayment"."confirmedAt", "BountyPayment"."sentAt") < $2
            ORDER BY "sortTime" DESC
            LIMIT ${LIMIT})`
        )
      }

      if (meFull.noteItemPiconeros) {
        queries.push(
          `(SELECT "Item".id::TEXT, "Item"."lastTipAt" AS "sortTime",
            ("Item".piconeros)::BIGINT as "earnedPiconeros", 'Votification' AS type
            FROM "Item"
            WHERE "Item"."userId" = $1
            AND "Item"."lastTipAt" < $2
            ORDER BY "sortTime" DESC
            LIMIT ${LIMIT})`
        )
      }

      if (meFull.noteInvites) {
        queries.push(
          `(SELECT "Invite".id, MAX(users.created_at) AS "sortTime", NULL::INTEGER as "earnedPiconeros",
            'Invitification' AS type
            FROM users JOIN "Invite" on users."inviteId" = "Invite".id
            WHERE "Invite"."userId" = $1
            AND users.created_at < $2
            GROUP BY "Invite".id
            ORDER BY "sortTime" DESC
            LIMIT ${LIMIT})`
        )
        queries.push(
          `(SELECT users.id::text, users.created_at AS "sortTime", NULL::INTEGER as "earnedPiconeros",
            'Referral' AS type
            FROM users
            WHERE "users"."referrerId" = $1
            AND "inviteId" IS NULL
            AND users.created_at < $2
            ORDER BY "sortTime" DESC
            LIMIT ${LIMIT})`
        )
      }

      // The author's own post was disqualified from the contributor pool by an
      // operator (internal rewards-contributor-disqualification runbook). Shows the
      // reason, never who decided it. Not gated by noteEarning: it is a notice
      // about their content, not income.
      queries.push(
        `(SELECT "Item".id::text, "Item"."contributorDisqualifiedNotifyAt" AS "sortTime", 0::INTEGER as "earnedPiconeros",
          'ContributorDisqualified' AS type
          FROM "Item"
          WHERE "Item"."userId" = $1
          AND "Item"."contributorDisqualifiedAt" IS NOT NULL
          AND "Item"."contributorDisqualifiedNotifyAt" IS NOT NULL
          AND "Item"."contributorDisqualifiedNotifyAt" < $2
          AND "Item"."deletedAt" IS NULL
          ORDER BY "sortTime" DESC
          LIMIT ${LIMIT})`
      )

      if (meFull.noteEarning) {
        queries.push(
          `(SELECT min(id)::text, created_at AS "sortTime", COALESCE(sum(piconeros), 0)::BIGINT as "earnedPiconeros",
          'Earn' AS type
          FROM "Earn"
          WHERE "userId" = $1
          AND created_at < $2
          AND (type IS NULL OR type NOT IN ('FOREVER_REFERRAL', 'ONE_DAY_REFERRAL'))
          GROUP BY "userId", created_at
          ORDER BY "sortTime" DESC
          LIMIT ${LIMIT})`
        )
        queries.push(
          `(SELECT min(id)::text, created_at AS "sortTime", COALESCE(sum(piconeros), 0)::BIGINT as "earnedPiconeros",
          'ReferralReward' AS type
          FROM "Earn"
          WHERE "userId" = $1
          AND created_at < $2
          AND type IN ('FOREVER_REFERRAL', 'ONE_DAY_REFERRAL')
          GROUP BY "userId", created_at
          ORDER BY "sortTime" DESC
          LIMIT ${LIMIT})`
        )
      }

      if (meFull.noteBadges) {
        // Lost flames only: the day-by-day FlameDay entries below chronicle the
        // lit progress (day 1 included), so the legacy "found" entry would only
        // duplicate day 1.
        queries.push(
          `(SELECT id::text, updated_at AS "sortTime", 0::INTEGER as "earnedPiconeros", 'Flame' AS type
          FROM "Streak"
          WHERE "userId" = $1
          AND updated_at < $2
          AND type = 'FLAME'
          AND "endedAt" IS NOT NULL
          ORDER BY "sortTime" DESC
          LIMIT ${LIMIT})`
        )
        queries.push(
          `(SELECT id::text, "startedAt" AS "sortTime", 0::INTEGER as "earnedPiconeros", 'NewVerified' AS type
          FROM "Streak"
          WHERE "userId" = $1
          AND updated_at < $2
          AND type = 'VERIFIED'::"StreakType"
          ORDER BY "sortTime" DESC
          LIMIT ${LIMIT})`
        )
      }

      if (meFull.noteQuests) {
        // Quest completions ride the bell (web push is optional/env-gated, so
        // the bell is the durable surface); gated by the same setting. A day's
        // two completions produce ONE entry, and only once the pair is clear:
        // that is the confirmation that the day's single reply banked.
        queries.push(
          `(SELECT min(id)::text, max(created_at) AS "sortTime", 0::INTEGER as "earnedPiconeros", 'QuestComplete' AS type
          FROM "QuestCompletion"
          WHERE "userId" = $1
          AND created_at < $2
          GROUP BY "day" HAVING count(*) >= 2
          ORDER BY "sortTime" DESC
          LIMIT ${LIMIT})`
        )
        // One entry per UTC day whose quests were cleared — the flame advanced
        // that day. `day` (the cycle day) is filled in below.
        queries.push(
          `(SELECT min(id)::text, max(created_at) AS "sortTime", 0::INTEGER as "earnedPiconeros", 'FlameDay' AS type
          FROM "QuestCompletion"
          WHERE "userId" = $1 AND created_at < $2
          GROUP BY "day" HAVING count(*) >= 2
          ORDER BY "sortTime" DESC
          LIMIT ${LIMIT})`
        )
      }

      queries.push(
        `(SELECT "Sub".name::text, "Sub"."statusUpdatedAt" AS "sortTime", NULL::INTEGER as "earnedPiconeros",
          'SubStatus' AS type
          FROM "Sub"
          WHERE "Sub"."userId" = $1
          AND "status" <> 'ACTIVE'
          AND "statusUpdatedAt" < $2
          ORDER BY "sortTime" DESC
          LIMIT ${LIMIT})`
      )

      queries.push(
        `(SELECT "Reminder".id::text, "Reminder"."remindAt" AS "sortTime", NULL::INTEGER as "earnedPiconeros", 'Reminder' AS type
        FROM "Reminder"
        WHERE "Reminder"."userId" = $1
        AND "Reminder"."remindAt" < $2
        ORDER BY "sortTime" DESC
        LIMIT ${LIMIT})`
      )

      // payIns whose most recent attempt failed, are retried enough times,
      // are too old, or were manually cancelled
      queries.push(
        `(SELECT "PayIn".id::text,
          "PayIn"."payInStateChangedAt" AS "sortTime", 0::INTEGER as "earnedPiconeros", 'PayInification' AS type
          FROM "PayIn"
          WHERE "PayIn"."payInState" = 'FAILED'
          AND "PayIn"."payInType" IN (${PAY_IN_NOTIFICATION_TYPES_SQL})
          AND "PayIn"."userId" = $1
          AND "PayIn"."successorId" IS NULL
          AND "PayIn"."benefactorId" IS NULL
          AND "PayIn"."payInStateChangedAt" < $2
          AND (
            "PayIn"."payInFailureReason" = 'USER_CANCELLED'
            OR "PayIn"."payInStateChangedAt" <= now() - interval '${`${WALLET_RETRY_BEFORE_MS} milliseconds`}'
            OR "PayIn"."retryCount" >= ${WALLET_MAX_RETRIES}::integer
          )
        ORDER BY "sortTime" DESC
        LIMIT ${LIMIT})`
      )

      queries.push(
        `(SELECT "NotificationBulletin".id::text, "NotificationBulletin"."created_at" AS "sortTime", NULL::INTEGER as "earnedPiconeros", 'Bulletinification' AS type
        FROM "NotificationBulletin"
        WHERE "NotificationBulletin"."created_at" < $2
        ORDER BY "sortTime" DESC
        LIMIT ${LIMIT})`
      )

      queries.push(GIFT_NOTICES_SQL)
      queries.push(AMA_NOTICES_SQL)

      const notifications = await models.$queryRawUnsafe(
        `SELECT id, "sortTime", "earnedPiconeros", type,
            "sortTime" AS "minSortTime"
        FROM
        (${queries.join(' UNION ALL ')}) u
        ORDER BY "sortTime" DESC
        LIMIT ${LIMIT}`, me.id, decodedCursor.time, ...quoteParams, ...filters.values)

      if (decodedCursor.offset === 0) {
        models.user.update({ where: { id: me.id }, data: { checkedNotesAt: new Date() } }).catch(console.error)
      }

      // FlameDay entries: a cleared day's level is the number of cleared days in
      // its streak run up to and including it (every cleared day advances exactly
      // one level; a frozen missed day does not), wrapped to the 7-day cycle.
      const flameDays = notifications.filter(n => n.type === 'FlameDay')
      if (flameDays.length) {
        const rows = await models.questCompletion.findMany({
          where: { id: { in: flameDays.map(n => Number(n.id)) } },
          select: { id: true, day: true }
        })
        const dayById = new Map(rows.map(r => [r.id, utcDay(r.day)]))
        const cleared = await models.$queryRaw`
          SELECT "day"::date::text AS day
          FROM "QuestCompletion"
          WHERE "userId" = ${me.id}
          GROUP BY "day" HAVING count(*) >= 2
          ORDER BY "day" ASC`
        const clearedDays = cleared.map(r => r.day)
        const runs = await models.streak.findMany({
          where: { userId: me.id, type: 'FLAME' },
          select: { startedAt: true, endedAt: true }
        })
        for (const n of flameDays) {
          const day = dayById.get(Number(n.id))
          const run = day && runs.find(r => utcDay(r.startedAt) <= day && (!r.endedAt || utcDay(r.endedAt) > day))
          if (!run) { n.day = null; continue }
          const start = utcDay(run.startedAt)
          const level = clearedDays.filter(d => d >= start && d <= day).length
          n.day = cycleDay(level)
          n.flameTier = flameUpTierForLevel(level)
        }
      }

      return {
        lastChecked: meFull.checkedNotesAt,
        cursor: notifications.length === LIMIT ? nextNoteCursorEncoded(decodedCursor, notifications) : null,
        notifications
      }
    }
  },
  Mutation: {
    savePushSubscription: async (parent, { endpoint, p256dh, auth, oldEndpoint, expectedUserId, sendConfirmation = true }, { me, models }) => {
      if (!me) {
        throw new GqlAuthenticationError()
      }

      if (expectedUserId != null && Number(me.id) !== expectedUserId) {
        throw new GqlInputError('active account changed; refresh and try again')
      }
      await validateSchema(pushSubscriptionSchema, { endpoint, p256dh, auth })

      const dbPushSubscription = await saveSubscription({ models, userId: Number(me.id), endpoint, p256dh, auth, oldEndpoint })
      if (sendConfirmation) await sendPushSubscriptionReply(dbPushSubscription)
      return dbPushSubscription
    },
    deletePushSubscription: async (parent, { endpoint }, { me, models }) => {
      if (!me) {
        throw new GqlAuthenticationError()
      }

      return await deleteSubscription({ models, userId: Number(me.id), endpoint })
    }
  },
  Notification: {
    __resolveType: async (n, args, { models }) => n.type
  },
  Votification: {
    item: async (n, args, { models, me }) => getItem(n, { id: n.id }, { models, me })
  },
  BountyPayment: {
    item: async (n, args, { models, me }) => {
      const payout = await models.bountyPayment.findUnique({ where: { id: Number(n.id) } })
      if (!payout) return null
      return await getItem(n, { id: payout.itemId }, { models, me })
    }
  },
  Reply: {
    item: async (n, args, { models, me }) => getItem(n, { id: n.id }, { models, me })
  },
  FollowActivity: {
    item: async (n, args, { models, me }) => getItem(n, { id: n.id }, { models, me })
  },
  TerritoryPost: {
    item: async (n, args, { models, me }) => getItem(n, { id: n.id }, { models, me })
  },
  ContributorDisqualified: {
    item: async (n, args, { models, me }) => getItem(n, { id: Number(n.id) }, { models, me }),
    // one query per request for all of the viewer's reasons, not one per notification
    reason: async (n, args, ctx) => {
      const { models, me } = ctx
      ctx.contributorDisqualifiedReasons ??= models.item.findMany({
        where: { userId: me.id, contributorDisqualifiedAt: { not: null } },
        select: { id: true, contributorDisqualifiedReason: true }
      }).then(rows => new Map(rows.map(r => [r.id, r.contributorDisqualifiedReason])))
      return (await ctx.contributorDisqualifiedReasons).get(Number(n.id)) ?? null
    }
  },
  Reminder: {
    item: async (n, args, { models, me }) => {
      const { itemId } = await models.reminder.findUnique({ where: { id: Number(n.id) } })
      return await getItem(n, { id: itemId }, { models, me })
    }
  },
  TerritoryTransfer: {
    sub: async (n, args, { models, me }) => {
      const [sub] = await models.$queryRaw`
        SELECT "Sub".*
        FROM "TerritoryTransfer"
        JOIN "Sub" ON "Sub"."name" = "TerritoryTransfer"."subName"
        WHERE "TerritoryTransfer"."id" = ${Number(n.id)}`

      return sub
    }
  },
  // the notification union carries uniform columns (id, sortTime,
  // earnedPiconeros, type); per-type detail resolves lazily, mirroring
  // TerritoryTransfer.sub above
  Revenue: {
    subName: async (n, args, { models }) => {
      const [receipt] = await models.$queryRaw`
        SELECT "subName" FROM "ObservedSubFee" WHERE id = ${Number(n.id)}`
      return receipt?.subName
    }
  },
  JobChanged: {
    item: async (n, args, { models, me }) => getItem(n, { id: n.id }, { models, me })
  },
  TurfGiftNotice: {
    kind: n => n.id.startsWith('remind-') ? 'REMINDER' : 'OPEN',
    gift: async (n, args, { models, me }) => userGift(models, me.id, Number(n.id.split('-')[1]))
  },
  AmaNotice: {
    kind: n => n.id.split('-')[0].toUpperCase(),
    ama: async (n, args, { models }) => {
      const ama = await readAma(models, Number(n.id.split('-')[1]))
      return ama?.status === 'ISSUED' ? ama : null
    }
  },
  SubStatus: {
    sub: async (n, args, { models, me }) => getSub(n, { name: n.id }, { models, me })
  },
  ReferralSource: {
    __resolveType: async (n, args, { models }) => n.type
  },
  Referral: {
    source: async (n, args, { models, me }) => {
      // retrieve the referee landing record
      const referral = await models.oneDayReferral.findFirst({ where: { refereeId: Number(n.id), landing: true } })
      if (!referral) return null // if no landing record, it will return a generic referral

      // HACK this is needed because referral.typeId for territory referrals is the sub name,
      // but the sub name can change after the referral is created
      // TODO: make OneDayReferral polymorphism normalized (denormalizing with triggers)
      async function getSubOrNull (name) {
        const sub = await getSub(n, { name }, { models, me })
        return sub ? { ...sub, type: 'Sub' } : null
      }

      switch (referral.type) {
        case 'POST':
        case 'COMMENT': return { ...await getItem(n, { id: referral.typeId }, { models, me }), type: 'Item' }
        case 'PROFILE': return { ...await models.user.findUnique({ where: { id: Number(referral.typeId) }, select: { name: true } }), type: 'User' }
        case 'TERRITORY': return await getSubOrNull(referral.typeId)
        default: return null
      }
    }
  },
  Bulletinification: {
    bulletin: async (n, args, { models, lexicalStateLoader }) => {
      const bulletin = await models.notificationBulletin.findUnique({ where: { id: Number(n.id) } })
      if (!bulletin) {
        return null
      }
      let lexicalState = null
      let html = null
      try {
        if (bulletin.text) {
          lexicalState = await lexicalStateLoader.load({ text: bulletin.text })
          if (lexicalState) {
            html = await lexicalHTMLGenerator(lexicalState)
          }
        }
      } catch (error) {
        console.error('error generating HTML from Lexical State:', error)
        lexicalState = null
        html = null
      }

      return {
        title: bulletin.title,
        text: bulletin.text,
        lexicalState,
        html,
        iconType: bulletin.iconType
      }
    }
  },
  Flame: {
    days: async (n, args, { models }) => {
      const res = await models.$queryRaw`
        SELECT "endedAt"::date - "startedAt"::date AS days
        FROM "Streak"
        WHERE id = ${Number(n.id)} AND "endedAt" IS NOT NULL
      `
      return res.length ? res[0].days : null
    }
  },
  QuestComplete: {
    quest: async (n, args, { models }) => {
      const row = await models.questCompletion.findUnique({ where: { id: Number(n.id) }, select: { quest: true } })
      return row?.quest ?? null
    }
  },
  Earn: {
    sources: async (n, args, { me, models }) => {
      const [sources] = await models.$queryRawUnsafe(`
        SELECT
        COALESCE(sum(piconeros) FILTER(WHERE type = 'POST'), 0) AS posts,
        COALESCE(sum(piconeros) FILTER(WHERE type = 'COMMENT'), 0) AS comments,
        COALESCE(sum(piconeros) FILTER(WHERE type = 'TIP_POST'), 0) AS "tipPosts",
        COALESCE(sum(piconeros) FILTER(WHERE type = 'TIP_COMMENT'), 0) AS "tipComments"
        FROM "Earn"
        WHERE "userId" = $1 AND created_at <= $2 AND created_at >= $3
        `, Number(me.id), new Date(n.sortTime), new Date(n.minSortTime))
      sources.posts = Number(sources.posts ?? 0)
      sources.comments = Number(sources.comments ?? 0)
      sources.tipPosts = Number(sources.tipPosts ?? 0)
      sources.tipComments = Number(sources.tipComments ?? 0)
      if (sources.posts + sources.comments + sources.tipPosts + sources.tipComments > 0) {
        return sources
      }

      return null
    }
  },
  ReferralReward: {
    sources: async (n, args, { me, models }) => {
      const [sources] = await models.$queryRawUnsafe(`
        SELECT
        COALESCE(sum(piconeros) FILTER(WHERE type = 'FOREVER_REFERRAL'), 0) AS forever,
        COALESCE(sum(piconeros) FILTER(WHERE type = 'ONE_DAY_REFERRAL'), 0) AS "oneDay"
        FROM "Earn"
        WHERE "userId" = $1 AND created_at = $2
      `, Number(me.id), new Date(n.sortTime))
      sources.forever = Number(sources.forever ?? 0)
      sources.oneDay = Number(sources.oneDay ?? 0)
      if (sources.forever + sources.oneDay > 0) {
        return sources
      }

      return null
    }
  },
  Mention: {
    mention: async (n, args, { models }) => true,
    item: async (n, args, { models, me }) => getItem(n, { id: n.id }, { models, me })
  },
  ItemMention: {
    item: async (n, args, { models, me }) => getItem(n, { id: n.id }, { models, me })
  },
  PayInification: {
    payIn: async (n, args, { me, models }) => getPayIn(n, { id: Number(n.id) }, { me, models }),
    payInItem: async (n, args, { models, me }) => {
      const itemPayIn = await models.itemPayIn.findUnique({ where: { payInId: Number(n.id) } })
      if (!itemPayIn) {
        return null
      }
      return await getItem(n, { id: itemPayIn.itemId }, { models, me })
    }
  },
  Invitification: {
    invite: async (n, args, { models }) => {
      return await models.invite.findUnique({
        where: {
          id: n.id
        }
      })
    }
  }
}

// const ITEM_SUBQUERY_FIELDS =
//   `subquery.id, subquery."createdAt", subquery."updatedAt", subquery.title, subquery.text,
//   subquery.url, subquery."userId", subquery."parentId", subquery.path`

// const ITEM_GROUP_FIELDS =
//   `"Item".id, "Item".created_at, "Item".updated_at, "Item".title,
//   "Item".text, "Item".url, "Item"."userId", "Item"."parentId", ltree2text("Item"."path")`

// const ITEM_FIELDS =
//   `"Item".id, "Item".created_at as "createdAt", "Item".updated_at as "updatedAt", "Item".title,
//   "Item".text, "Item".url, "Item"."userId", "Item"."parentId", ltree2text("Item"."path") AS path`

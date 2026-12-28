import webPush from 'web-push'
import { Agent } from 'https'
import { assertPublicHost, ssrfSafeLookup } from './ssrf'
import removeMd from 'remove-markdown'
import {
  COMMENT_DEPTH_LIMIT,
  FOUND_BLURBS,
  LOST_BLURBS,
  MAX_ITEM_MENTIONS_PER_ITEM,
  MAX_MENTIONS_PER_ITEM
} from './constants'
import { getSiteSettings } from './siteSettings'
import { piconerosToMXmr } from './format'
import { nextBillingWithGrace } from '@/lib/territory'
import models from '@/api/models'
import { isMuted } from '@/lib/user'
import { BOOST_CREDIT_PICONEROS, DAILY_OPS_COMPLETE_COPY } from '@/lib/quests'
import { Prisma } from '@prisma/client'
import { COPY } from '@/lib/rebrand-copy'
import { TURF_DISCOUNT_PERCENT } from './quests'
import { indexableMoneroWallText, moneroWallCommentsEnabled } from '@/lib/monero-wall'
import { quotedItemId } from '@/lib/item'

// Walled-discussion comments (2026-10-14) never carry their text in a push
// body: push bypasses app-side gating and any recipient (thread subscriber,
// parent, mentioned user) may be unentitled. The title carries the event; the
// text is read in-app after unlocking. Recipients who wrote or own the item
// (notifyZapped, notifyReminder) keep real bodies — their own text is no leak.
const WALLED_COMMENT_BODY = 'the discussion is behind the post\u2019s monerowall'

export async function pushBodyFor ({ models, item }) {
  if (item.parentId != null) {
    const root = await models.item.findUnique({
      where: { id: Number(item.rootId) },
      select: {
        moneroWallEnabledAt: true,
        moneroWallRemovedAt: true,
        moneroWallCoversComments: true,
        moneroWallCommentsRemovedAt: true
      }
    })
    // a missing root is a data anomaly — mask, like the resolvers fail closed
    if (!root || moneroWallCommentsEnabled(root)) return WALLED_COMMENT_BODY
  }
  return indexableMoneroWallText(item)
}

// Check if an item meets a user's sat filter threshold for push notifications
export async function meetsUserSatFilter (userId, item) {
  const user = await models.user.findUnique({
    where: { id: userId },
    select: { postsPiconerosFilter: true, commentsPiconerosFilter: true }
  })

  const isPost = !!item.title
  const settings = user ? null : await getSiteSettings(models)
  const filter = user
    ? (isPost ? user.postsPiconerosFilter : user.commentsPiconerosFilter)
    : (isPost ? settings.defaultPostsFilterPiconeros : settings.defaultCommentsFilterPiconeros)

  // null means "show all" — item always passes
  if (filter == null) return true
  // BigInt() normalizes both the user-row BigInt filter and the DEFAULT_*
  // Number constant; raw `bigint >= number` throws "Cannot mix BigInt".
  return item.netInvestment >= BigInt(filter)
}

// Batch version of meetsUserSatFilter: fetches all users' sat filter
// preferences in a single query instead of N individual findUnique calls.
// Returns a Set of user IDs that meet the sat filter threshold for the item.
export async function getUsersPassingSatFilter (userIds, item, db = models) {
  if (!userIds.length) return new Set()

  const isPost = !!item.title
  const settings = await getSiteSettings(db)
  const defaultFilter = isPost ? settings.defaultPostsFilterPiconeros : settings.defaultCommentsFilterPiconeros

  const userMap = new Map()
  for (let i = 0; i < userIds.length; i += PUSH_QUERY_CHUNK_SIZE) {
    const chunk = userIds.slice(i, i + PUSH_QUERY_CHUNK_SIZE)
    const users = await db.user.findMany({
      where: { id: { in: chunk } },
      select: { id: true, postsPiconerosFilter: true, commentsPiconerosFilter: true }
    })
    for (const u of users) userMap.set(u.id, u)
  }

  return new Set(
    userIds.filter(id => {
      const user = userMap.get(id)
      const filter = user
        ? (isPost ? user.postsPiconerosFilter : user.commentsPiconerosFilter)
        : defaultFilter
      // null means "show all" — item always passes
      if (filter == null) return true
      return item.netInvestment >= BigInt(filter)
    })
  )
}

const webPushEnabled = Boolean(
  process.env.VAPID_MAILTO &&
  process.env.NEXT_PUBLIC_VAPID_PUBKEY &&
  process.env.VAPID_PRIVKEY
)
const pushAgent = new Agent({ lookup: ssrfSafeLookup })

function log (...args) {
  console.log('[webPush]', ...args)
}

const MAX_PUSH_PAYLOAD_BYTES = 3800
const MAX_PUSH_BODY_INPUT_CHARS = 4096
const PUSH_SEND_CONCURRENCY = 5
const PUSH_QUERY_CHUNK_SIZE = 500

function toPositiveInt (id) {
  const n = Number(id)
  return Number.isInteger(n) && n > 0 ? n : null
}

function sliceSafeUtf16 (text, maxChars) {
  if (typeof text !== 'string' || text.length <= maxChars) return text
  let end = maxChars
  const lastCode = text.charCodeAt(end - 1)
  if (lastCode >= 0xD800 && lastCode <= 0xDBFF) end -= 1
  return text.slice(0, end)
}

function escapeRegExp (value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

async function mapWithConcurrency (items, limit, fn) {
  const results = new Array(items.length)
  let nextIndex = 0
  const workerCount = Math.min(Math.max(limit, 1), items.length)
  async function worker () {
    while (nextIndex < items.length) {
      const index = nextIndex++
      try {
        results[index] = { status: 'fulfilled', value: await fn(items[index]) }
      } catch (reason) {
        results[index] = { status: 'rejected', reason }
      }
    }
  }
  await Promise.all(Array.from({ length: workerCount }, () => worker()))
  return results
}

function formatItemMentionBody (rawBody) {
  if (typeof rawBody !== 'string') return { body: rawBody, bodyTruncated: false }
  const bodyTruncated = rawBody.length > MAX_PUSH_BODY_INPUT_CHARS
  const clipped = bodyTruncated ? sliceSafeUtf16(rawBody, MAX_PUSH_BODY_INPUT_CHARS) : rawBody
  const baseUrl = process.env.NEXT_PUBLIC_URL
    ? escapeRegExp(process.env.NEXT_PUBLIC_URL.replace(/\/+$/, ''))
    : ''
  const body = baseUrl
    ? clipped.replace(new RegExp(`${baseUrl}/items/(\\d+)`, 'gi'), '#$1')
    : clipped
  return { body, bodyTruncated }
}

function createPayload (notification) {
  // https://web.dev/push-notifications-display-a-notification/#visual-options
  // https://webkit.org/blog/16535/meet-declarative-web-push/
  // DEV: localhost in URLs is not supported by declarative web push
  let { title, body, setting, bodyTruncated = false, ...options } = notification
  if (typeof body === 'string' && body) {
    if (body.length > MAX_PUSH_BODY_INPUT_CHARS) {
      body = sliceSafeUtf16(body, MAX_PUSH_BODY_INPUT_CHARS)
      bodyTruncated = true
    }
    body = removeMd(body)
    if (bodyTruncated && body && !body.endsWith('…')) {
      body = `${body}…`
    }
  }
  const payload = {
    web_push: 8030, // Declarative Web Push JSON format
    notification: {
      title,
      body,
      timestamp: Date.now(),
      icon: process.env.NEXT_PUBLIC_URL + '/icons/icon_x96.png',
      navigate: process.env.NEXT_PUBLIC_URL + '/notifications', // navigate is required
      app_badge: 1, // TODO: establish a proper badge count system
      ...options
    }
  }
  let serialized = JSON.stringify(payload)
  if (Buffer.byteLength(serialized, 'utf8') > MAX_PUSH_PAYLOAD_BYTES) {
    const bodyCharacters = Array.from(typeof body === 'string' ? body : '')
    let lo = 0
    let hi = Math.max(0, bodyCharacters.length - 1)
    let best = null
    while (lo <= hi) {
      const mid = (lo + hi) >> 1
      payload.notification.body = bodyCharacters.slice(0, mid).join('') + '…'
      const candidate = JSON.stringify(payload)
      if (Buffer.byteLength(candidate, 'utf8') <= MAX_PUSH_PAYLOAD_BYTES) {
        best = candidate
        lo = mid + 1
      } else {
        hi = mid - 1
      }
    }
    if (best !== null) {
      serialized = best
    } else if (bodyCharacters.length > 0) {
      payload.notification.body = ''
      const emptyBodyCandidate = JSON.stringify(payload)
      if (Buffer.byteLength(emptyBodyCandidate, 'utf8') <= MAX_PUSH_PAYLOAD_BYTES) {
        serialized = emptyBodyCandidate
      }
    }
  }
  if (Buffer.byteLength(serialized, 'utf8') > MAX_PUSH_PAYLOAD_BYTES) throw new Error('push notification metadata is too large')
  return serialized
}

function userFilterFragment (setting) {
  return setting ? { user: { [setting]: true } } : undefined
}

async function createItemUrl (id, db = models) {
  const [rootItem] = await db.$queryRawUnsafe(
    'SELECT subpath(path, -LEAST(nlevel(path), $1::INTEGER), 1)::text AS id FROM "Item" WHERE id = $2::INTEGER',
    COMMENT_DEPTH_LIMIT + 1, Number(id)
  )
  if (!rootItem) return null
  return `/items/${rootItem.id}` + (String(rootItem.id) !== String(id) ? `?commentId=${id}` : '')
}

async function sendNotification (subscription, payload, db = models) {
  if (!webPushEnabled) {
    throw new Error('push notifications are not configured on this server')
  }

  const { id, endpoint, p256dh, auth } = subscription
  const target = new URL(endpoint)
  if (target.protocol !== 'https:' || target.username || target.password || target.port) {
    throw new Error('invalid push endpoint')
  }
  const supportedProvider = target.hostname === 'fcm.googleapis.com' ||
    target.hostname === 'jmt17.google.com' ||
    target.hostname.endsWith('.push.services.mozilla.com') ||
    target.hostname.endsWith('.push.apple.com') ||
    target.hostname.endsWith('.notify.windows.com')
  if (!supportedProvider) throw new Error('unsupported push provider')
  assertPublicHost(target.hostname)
  const options = {
    vapidDetails: {
      subject: process.env.VAPID_MAILTO,
      publicKey: process.env.NEXT_PUBLIC_VAPID_PUBKEY,
      privateKey: process.env.VAPID_PRIVKEY
    },
    timeout: 5000,
    TTL: 3600,
    agent: pushAgent,
    headers: { 'Content-Type': 'application/notification+json' }
  }
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await webPush.sendNotification({ endpoint, keys: { p256dh, auth } }, payload, options)
    } catch (err) {
      if (err.statusCode === 404 || err.statusCode === 410) {
        await db.pushSubscription.deleteMany({ where: { id, endpoint, userId: subscription.userId } })
      }
      const transient = err.statusCode === 429 || err.statusCode >= 500
      if (transient && attempt < 2) {
        const retryAfter = Number(err.headers?.['retry-after'])
        // Leave long provider cooldowns to later events rather than retrying early.
        if (!Number.isFinite(retryAfter) || retryAfter <= 5) {
          await new Promise(resolve => setTimeout(resolve, Math.max(250 * (2 ** attempt), (retryAfter || 0) * 1000)))
          continue
        }
      }
      log('delivery failed', { subscriptionId: id, statusCode: err.statusCode ?? 'network' })
      const failure = new Error('push delivery failed; check notification configuration and try again')
      failure.retryable = transient || (err.statusCode == null && !!err.code)
      throw failure
    }
  }
}

async function prepareNotification (notification, db = models) {
  const { data, itemId, ...rest } = notification
  const prepared = {
    ...rest,
    data: { ...(data ?? {}) }
  }
  prepared.data.url ??= '/notifications'
  if (itemId) {
    const itemUrl = await createItemUrl(itemId, db)
    if (!itemUrl) return null
    // legacy Push API notificationclick event needs data.url as the navigate key is consumed by the browser
    prepared.data.url = itemUrl
    // Declarative Web Push can't use relative paths
    prepared.navigate ??= process.env.NEXT_PUBLIC_URL + prepared.data.url
  }
  const payload = createPayload(prepared)
  return { payload, setting: prepared.setting }
}

async function sendBatchUserNotifications ({ userIds, payload, setting, retry = false, db = models }) {
  const uniqueUserIds = [...new Set((userIds ?? []).map(toPositiveInt).filter(Boolean))]
  if (!uniqueUserIds.length) return

  const filterFragment = userFilterFragment(setting)
  let firstRetryable = null
  for (let i = 0; i < uniqueUserIds.length; i += PUSH_QUERY_CHUNK_SIZE) {
    const chunk = uniqueUserIds.slice(i, i + PUSH_QUERY_CHUNK_SIZE)
    const subscriptions = await db.pushSubscription.findMany({
      where: { userId: { in: chunk }, ...filterFragment }
    })
    const results = await mapWithConcurrency(
      subscriptions,
      PUSH_SEND_CONCURRENCY,
      subscription => sendNotification(subscription, payload, db)
    )
    if (retry && !firstRetryable) {
      firstRetryable = results.find(result => result.status === 'rejected' && result.reason?.retryable)?.reason ?? null
    }
  }
  if (retry && firstRetryable) throw firstRetryable
}

async function getMutedUserIds ({ models: injectedModels, muterIds, mutedId }) {
  const validMuterIds = [...new Set(muterIds.map(toPositiveInt).filter(Boolean))]
  if (!validMuterIds.length) return new Set()
  const rows = await injectedModels.mute.findMany({
    where: {
      muterId: { in: validMuterIds },
      mutedId: Number(mutedId)
    },
    select: { muterId: true }
  })
  return new Set(rows.map(r => Number(r.muterId)))
}

async function sendUserNotification (userId, notification, { retry = false } = {}) {
  try {
    if (!userId) {
      throw new Error('user id is required')
    }
    const prepared = await prepareNotification(notification)
    if (!prepared) return
    const { payload, setting } = prepared
    const filterFragment = userFilterFragment(setting)
    const subscriptions = await models.pushSubscription.findMany({
      where: { userId, ...filterFragment }
    })
    const results = await mapWithConcurrency(
      subscriptions,
      PUSH_SEND_CONCURRENCY,
      subscription => sendNotification(subscription, payload)
    )
    if (retry) {
      const failure = results.find(result => result.status === 'rejected' && result.reason?.retryable)
      if (failure) throw failure.reason
    }
  } catch (err) {
    if (retry) throw err
    log('error sending user notification:', err)
  }
}

export async function sendPushSubscriptionReply (subscription) {
  const payload = createPayload({ title: 'Stasher News notifications are now active', data: { url: '/notifications' } })
  await sendNotification(subscription, payload)
}

export async function notifyUserSubscribers ({ models, item }) {
  try {
    const isPost = !!item.title

    const userSubsExcludingMutes = await models.$queryRaw`
      SELECT "UserSubscription"."followerId", "UserSubscription"."followeeId", users.name as "followeeName"
      FROM "UserSubscription"
      INNER JOIN users ON users.id = "UserSubscription"."followeeId"
      WHERE "followeeId" = ${Number(item.userId)}::INTEGER
        AND ${isPost ? Prisma.sql`"postsSubscribedAt"` : Prisma.sql`"commentsSubscribedAt"`} IS NOT NULL
        -- ignore muted users
        AND NOT EXISTS (
          SELECT 1
          FROM "Mute"
          WHERE "Mute"."muterId" = "UserSubscription"."followerId"
          AND "Mute"."mutedId" = ${Number(item.userId)}::INTEGER)
        -- ignore subscription if user was already notified of item as a reply
        AND NOT EXISTS (
          SELECT 1 FROM "Reply"
          INNER JOIN users follower ON follower.id = "UserSubscription"."followerId"
          WHERE "Reply"."itemId" = ${Number(item.id)}::INTEGER
          AND "Reply"."ancestorUserId" = follower.id
          AND follower."noteAllDescendants"
        )
        -- ignore subscription if user has posted to a territory the recipient is subscribed to
        ${isPost
          ? Prisma.sql`AND NOT EXISTS (
            SELECT 1
            FROM "SubSubscription"
            WHERE "SubSubscription"."userId" = "UserSubscription"."followerId"
            AND "SubSubscription"."subName" = ANY(${item.subNames})
          )`
          : Prisma.empty}`

    // Batch-fetch sat filter preferences in a single query instead of per-user
    const passingUserIds = await getUsersPassingSatFilter(
      userSubsExcludingMutes.map(sub => sub.followerId),
      item
    )

    const passingSubs = userSubsExcludingMutes
      .filter(({ followerId }) => passingUserIds.has(followerId))
    if (!passingSubs.length) return

    const prepared = await prepareNotification({
      title: `@${passingSubs[0].followeeName} ${isPost ? 'created a post' : 'replied to a post'}`,
      body: isPost ? item.title : await pushBodyFor({ models, item }),
      itemId: item.id
    })
    if (!prepared) return
    await sendBatchUserNotifications({
      userIds: passingSubs.map(({ followerId }) => followerId),
      payload: prepared.payload,
      setting: prepared.setting
    })
  } catch (err) {
    log('error sending user notification:', err)
  }
}

export async function notifyTerritorySubscribers ({ models, item }) {
  try {
    const isPost = !!item.title
    const { subNames } = item

    // only notify on posts in subs
    if (!isPost || !subNames?.length) return

    const territorySubsExcludingMuted = await models.$queryRaw`
      SELECT "userId", "subName"
      FROM "SubSubscription"
      WHERE "subName" = ANY(${subNames})
      AND NOT EXISTS (
        SELECT 1
        FROM "Mute" m
        WHERE m."muterId" = "SubSubscription"."userId"
        AND m."mutedId" = ${Number(item.userId)}::INTEGER
      )`

    const author = await models.user.findUnique({ where: { id: item.userId } })
    if (!author?.name) return

    const subsExcludingAuthor = territorySubsExcludingMuted
      .filter(({ userId }) => userId !== author.id)

    // Batch-fetch sat filter preferences in a single query instead of per-user
    const passingUserIds = await getUsersPassingSatFilter(
      subsExcludingAuthor.map(sub => sub.userId),
      item
    )

    const passingSubs = subsExcludingAuthor
      .filter(({ userId }) => passingUserIds.has(userId))
    if (!passingSubs.length) return

    const itemUrl = await createItemUrl(item.id)
    if (!itemUrl) return
    const navigate = process.env.NEXT_PUBLIC_URL + itemUrl
    const bySubName = new Map()
    for (const { userId, subName } of passingSubs) {
      if (!bySubName.has(subName)) bySubName.set(subName, [])
      bySubName.get(subName).push(userId)
    }
    for (const [subName, userIds] of bySubName.entries()) {
      try {
        const prepared = await prepareNotification({
          title: `@${author.name} created a post in ~${subName}`,
          body: item.title,
          data: { url: itemUrl },
          navigate
        })
        if (prepared) await sendBatchUserNotifications({ userIds, payload: prepared.payload, setting: prepared.setting })
      } catch (err) {
        log('error sending territory notification:', err)
      }
    }
  } catch (err) {
    log('error sending territory notification:', err)
  }
}

export async function notifyThreadSubscribers ({ models, item }) {
  try {
    const author = await models.user.findUnique({ where: { id: item.userId } })
    if (!author?.name) return

    const subscribers = await models.$queryRaw`
      SELECT DISTINCT "ThreadSubscription"."userId" FROM "ThreadSubscription"
      JOIN users ON users.id = "ThreadSubscription"."userId"
      JOIN "Reply" r ON "ThreadSubscription"."itemId" = r."ancestorId"
      WHERE r."itemId" = ${item.id}
      -- don't send notifications for own items
      AND r."userId" <> "ThreadSubscription"."userId"
      -- send notifications for all levels?
      AND CASE WHEN users."noteAllDescendants" THEN TRUE ELSE r.level = 1 END
      -- muted?
      AND NOT EXISTS (SELECT 1 FROM "Mute" m WHERE m."muterId" = users.id AND m."mutedId" = r."userId")
      -- already received notification as reply to self?
      AND NOT EXISTS (
        SELECT 1 FROM "Item" i
        JOIN "Item" p ON p.path @> i.path
        WHERE i.id = ${item.parentId} AND p."userId" = "ThreadSubscription"."userId" AND users."noteAllDescendants"
      )`

    // Batch-fetch sat filter preferences in a single query instead of per-user
    const passingUserIds = await getUsersPassingSatFilter(
      subscribers.map(sub => sub.userId),
      item
    )

    const recipientIds = subscribers
      .filter(({ userId }) => passingUserIds.has(userId))
      .map(({ userId }) => userId)
    if (!recipientIds.length) return

    const prepared = await prepareNotification({
      title: `@${author.name} replied to a post`,
      body: await pushBodyFor({ models, item }),
      itemId: item.id
    })
    if (!prepared) return
    await sendBatchUserNotifications({ userIds: recipientIds, payload: prepared.payload, setting: prepared.setting })
  } catch (err) {
    log('error sending thread notification:', err)
  }
}

export async function notifyItemParents ({ models, item }) {
  try {
    const user = await models.user.findUnique({ where: { id: item.userId } })
    if (!user?.name) return
    const parents = await models.$queryRaw`
      SELECT DISTINCT p."userId", i."userId" = p."userId" as "isDirect"
      FROM "Item" i
      JOIN "Item" p ON p.path @> i.path
      WHERE i.id = ${Number(item.parentId)} and p."userId" <> ${Number(user.id)}
      AND NOT EXISTS (
        SELECT 1 FROM "Mute" m
        WHERE m."muterId" = p."userId" AND m."mutedId" = ${Number(user.id)}
      )
      AND EXISTS (
        -- check that there is at least one parent subscribed to this thread
        SELECT 1 FROM "ThreadSubscription" ts WHERE p.id = ts."itemId" AND p."userId" = ts."userId"
      )`

    // Batch-fetch sat filter preferences in a single query instead of per-user
    const passingUserIds = await getUsersPassingSatFilter(
      parents.map(parent => parent.userId),
      item
    )

    const passingParents = parents
      .filter(({ userId }) => passingUserIds.has(userId))
    if (!passingParents.length) return

    const body = await pushBodyFor({ models, item })
    const itemUrl = await createItemUrl(item.id)
    if (!itemUrl) return
    const navigate = process.env.NEXT_PUBLIC_URL + itemUrl
    const directUserIds = passingParents.filter(({ isDirect }) => isDirect).map(({ userId }) => userId)
    const descendantUserIds = passingParents.filter(({ isDirect }) => !isDirect).map(({ userId }) => userId)
    const groups = [
      { userIds: directUserIds, setting: undefined },
      { userIds: descendantUserIds, setting: 'noteAllDescendants' }
    ].filter(g => g.userIds.length > 0)

    for (const { userIds, setting } of groups) {
      try {
        const prepared = await prepareNotification({
          title: `@${user.name} replied to you`,
          body,
          data: { url: itemUrl },
          navigate,
          setting
        })
        if (prepared) await sendBatchUserNotifications({ userIds, payload: prepared.payload, setting })
      } catch (err) {
        log('error sending item parents notification:', err)
      }
    }
  } catch (err) {
    log('error sending item parents notification:', err)
  }
}

export async function notifyZapped ({ models, item }) {
  try {
    const title = item.title
      ? `your post stashed ${piconerosToMXmr(item.piconeros)}`
      : `your reply stashed ${piconerosToMXmr(item.piconeros)}`

    await sendUserNotification(item.userId, {
      title,
      body: item.title ? item.title : indexableMoneroWallText(item),
      itemId: item.id,
      setting: 'noteItemPiconeros',
      tag: `TIP-${item.id}`
    })
  } catch (err) {
    log('error sending tip notification:', err)
  }
}

export async function notifyMentions ({ models: injectedModels, item, userIds }) {
  try {
    if (!item || item.bio || !Array.isArray(userIds) || !userIds.length) return

    const authorId = Number(item.userId)
    const candidateIds = [...new Set(
      userIds.map(toPositiveInt).filter(id => id !== null && id !== authorId)
    )].slice(0, MAX_MENTIONS_PER_ITEM)
    if (!candidateIds.length) return

    const mutedIds = await getMutedUserIds({ models: injectedModels, muterIds: candidateIds, mutedId: authorId })
    const unmutedIds = candidateIds.filter(id => !mutedIds.has(id))
    if (!unmutedIds.length) return

    const passingUserIds = await getUsersPassingSatFilter(unmutedIds, item, injectedModels)
    const eligibleIds = unmutedIds.filter(id => passingUserIds.has(id))
    if (!eligibleIds.length) return

    const authorName = item.user?.name ?? (await injectedModels.user.findUnique({ where: { id: item.userId }, select: { name: true } }))?.name
    if (!authorName) return

    const prepared = await prepareNotification({
      title: `@${authorName} mentioned you`,
      body: await pushBodyFor({ models: injectedModels, item }),
      itemId: item.id,
      setting: 'noteMentions'
    }, injectedModels)
    if (!prepared) return
    await sendBatchUserNotifications({
      userIds: eligibleIds,
      payload: prepared.payload,
      setting: prepared.setting,
      db: injectedModels
    })
  } catch (err) {
    log('error sending mention notification:', err)
  }
}

export async function notifyItemMentions ({ models: injectedModels, referrerItem, refereeItems }) {
  try {
    if (!referrerItem || referrerItem.bio || !Array.isArray(refereeItems) || !refereeItems.length) return

    const referrerUserId = Number(referrerItem.userId)
    const quoteId = quotedItemId(referrerItem)
    const ordered = [...refereeItems].sort((a, b) => Number(Number(b?.id) === quoteId) - Number(Number(a?.id) === quoteId))
    const capped = ordered
      .map(refereeItem => ({ refereeItem, authorId: toPositiveInt(refereeItem?.userId) }))
      .filter(({ authorId }) => authorId !== null && authorId !== referrerUserId)
      .slice(0, MAX_ITEM_MENTIONS_PER_ITEM)

    const byAuthor = new Map()
    for (const { refereeItem, authorId } of capped) {
      if (!byAuthor.has(authorId)) byAuthor.set(authorId, { ...refereeItem, userId: authorId })
    }
    const candidateReferees = [...byAuthor.values()]
    if (!candidateReferees.length) return

    const candidateUserIds = candidateReferees.map(r => r.userId)
    const mutedIds = await getMutedUserIds({ models: injectedModels, muterIds: candidateUserIds, mutedId: referrerUserId })
    const unmutedReferees = candidateReferees.filter(r => !mutedIds.has(r.userId))
    if (!unmutedReferees.length) return

    const passingUserIds = await getUsersPassingSatFilter(unmutedReferees.map(r => r.userId), referrerItem, injectedModels)
    const eligibleReferees = unmutedReferees.filter(r => passingUserIds.has(r.userId))
    if (!eligibleReferees.length) return

    const referrerName = referrerItem.user?.name ?? (await injectedModels.user.findUnique({ where: { id: referrerItem.userId }, select: { name: true } }))?.name
    if (!referrerName) return

    const rawBody = await pushBodyFor({ models: injectedModels, item: referrerItem })
    const { body, bodyTruncated } = formatItemMentionBody(rawBody)
    const itemUrl = await createItemUrl(referrerItem.id, injectedModels)
    if (!itemUrl) return
    const navigate = process.env.NEXT_PUBLIC_URL + itemUrl

    const quoteReferee = quoteId ? eligibleReferees.find(r => Number(r.id) === quoteId) : null
    const plainReferees = quoteReferee ? eligibleReferees.filter(r => r !== quoteReferee) : eligibleReferees

    if (quoteReferee) {
      try {
        const prepared = await prepareNotification({
          title: `@${referrerName} quoted your ${quoteReferee.parentId ? 'comment' : 'post'}`,
          body,
          bodyTruncated,
          data: { url: itemUrl },
          navigate,
          setting: 'noteItemMentions',
          tag: `QUOTE-${referrerItem.id}-${quoteReferee.id}`
        }, injectedModels)
        if (prepared) {
          await sendBatchUserNotifications({
            userIds: [quoteReferee.userId],
            payload: prepared.payload,
            setting: prepared.setting,
            db: injectedModels
          })
        }
      } catch (err) {
        log('error sending quote mention notification:', err)
      }
    }

    if (plainReferees.length > 0) {
      try {
        const prepared = await prepareNotification({
          title: `@${referrerName} mentioned one of your items`,
          body,
          bodyTruncated,
          data: { url: itemUrl },
          navigate,
          setting: 'noteItemMentions'
        }, injectedModels)
        if (prepared) {
          await sendBatchUserNotifications({
            userIds: plainReferees.map(r => r.userId),
            payload: prepared.payload,
            setting: prepared.setting,
            db: injectedModels
          })
        }
      } catch (err) {
        log('error sending item mention notification:', err)
      }
    }
  } catch (err) {
    log('error sending item mention notification:', err)
  }
}

export async function notifyMention ({ models, userId, item }) {
  try {
    if (!item || item.bio) return
    const muted = await isMuted({ models, muterId: userId, mutedId: item.userId })
    if (muted) return

    // Check if item meets user's sat filter
    if (!await meetsUserSatFilter(userId, item)) return

    await sendUserNotification(userId, {
      title: `@${item.user.name} mentioned you`,
      body: await pushBodyFor({ models, item }),
      itemId: item.id,
      setting: 'noteMentions'
    })
  } catch (err) {
    log('error sending mention notification:', err)
  }
}

export async function notifyItemMention ({ models, referrerItem, refereeItem, quoteEdit = false }) {
  try {
    if (!referrerItem || referrerItem.bio) return
    const muted = await isMuted({ models, muterId: refereeItem.userId, mutedId: referrerItem.userId })
    if (muted) return

    // Check if referrer item meets user's sat filter
    if (!await meetsUserSatFilter(refereeItem.userId, referrerItem)) return

    const referrer = await models.user.findUnique({ where: { id: referrerItem.userId } })
    const stillQuotes = quotedItemId(referrerItem) === Number(refereeItem.id)
    if (quoteEdit && !stillQuotes) return

    // replace full links to #<id> syntax as rendered on site
    const formatted = !quoteEdit || stillQuotes
      ? formatItemMentionBody(await pushBodyFor({ models, item: referrerItem }))
      : { body: undefined, bodyTruncated: false }

    await sendUserNotification(refereeItem.userId, {
      title: quoteEdit || stillQuotes
        ? `@${referrer.name} quoted your ${refereeItem.parentId ? 'comment' : 'post'}`
        : `@${referrer.name} mentioned one of your items`,
      body: formatted.body,
      bodyTruncated: formatted.bodyTruncated,
      itemId: referrerItem.id,
      setting: 'noteItemMentions',
      ...(quoteEdit || stillQuotes ? { tag: `QUOTE-${referrerItem.id}-${refereeItem.id}` } : {})
    }, { retry: quoteEdit })
  } catch (err) {
    if (quoteEdit) throw err
    log('error sending item mention notification:', err)
  }
}

export async function notifyReferral (userId) {
  try {
    await sendUserNotification(userId, { title: 'someone joined via one of your referral links', tag: 'REFERRAL' })
  } catch (err) {
    log('error sending referral notification:', err)
  }
}

export async function notifyInvite (userId) {
  try {
    await sendUserNotification(userId, { title: 'your invite has been redeemed', tag: 'INVITE' })
  } catch (err) {
    log('error sending invite notification:', err)
  }
}

export async function notifyTerritoryTransfer ({ models, sub, to }) {
  try {
    await sendUserNotification(to.id, { title: `~${sub.name} was transferred to you` })
  } catch (err) {
    log('error sending territory transfer notification:', err)
  }
}

export const notifyTerritoryStatusChange = async ({ sub }) => {
  const dueDate = nextBillingWithGrace(sub)
  const days = Math.ceil((new Date(dueDate) - new Date()) / (1000 * 60 * 60 * 24))
  const timeLeft = days === 1 ? 'tomorrow' : `in ${days} days`
  const title = sub.status === 'ACTIVE'
    ? `~${sub.name} is active again`
    : sub.status === 'GRACE'
      ? `~${sub.name}'s payment is due or it will be archived ${timeLeft}`
      : `~${sub.name} has been archived`

  try {
    await sendUserNotification(sub.userId, { title, tag: `TERRITORY_STATUS-${sub.name}`, navigate: process.env.NEXT_PUBLIC_URL + '/~' + sub.name })
  } catch (err) {
    console.error(err)
  }
}

export async function notifyEarner (userId, earnings) {
  const fmt = piconeros => piconerosToMXmr(piconeros)

  const title = `you stashed ${fmt(earnings.piconeros)} in rewards`
  let body = ''
  if (earnings.POST) body += `#${earnings.POST.bestRank} among posts with ${fmt(earnings.POST.piconeros)} in total\n`
  if (earnings.COMMENT) body += `#${earnings.COMMENT.bestRank} among comments with ${fmt(earnings.COMMENT.piconeros)} in total\n`
  if (earnings.TIP_POST) body += `#${earnings.TIP_POST.bestRank} in post tipping with ${fmt(earnings.TIP_POST.piconeros)} in total\n`
  if (earnings.TIP_COMMENT) body += `#${earnings.TIP_COMMENT.bestRank} in comment tipping with ${fmt(earnings.TIP_COMMENT.piconeros)} in total`

  try {
    await sendUserNotification(userId, { title, body, setting: 'noteEarning' })
  } catch (err) {
    log('error sending earn notification:', err)
  }
}

const STREAK_FOUND_TITLES = {
  VERIFIED: COPY.verifiedTitle
}
const STREAK_LOST_TITLES = {
  FLAME: 'you lost your flame'
}

export async function notifyNewStreak (userId, streak) {
  const index = streak.id % FOUND_BLURBS[streak.type].length
  const blurb = FOUND_BLURBS[streak.type][index]

  try {
    await sendUserNotification(userId, {
      title: STREAK_FOUND_TITLES[streak.type] || `you found a ${streak.type.toLowerCase().replace('_', ' ')}`,
      body: blurb,
      setting: 'noteBadges'
    })
  } catch (err) {
    log('error sending streak found notification:', err)
  }
}

export async function notifyFlameAdvanced (userId, { level, cycleDay, rewards }) {
  const parts = rewards.map(r => ({
    post: '+1 banked free post',
    reply: '+1 reply banked',
    boost: `+1 boost credit banked (${piconerosToMXmr(BOOST_CREDIT_PICONEROS)} ranking)`,
    turfdiscount: `${TURF_DISCOUNT_PERCENT}% turf discount banked`,
    flameup: 'flame shield +1UP, your flame levels up'
  })[r.kind]).filter(Boolean)
  let body
  if (level === 1) body = 'your flame is lit, keep the quests coming'
  else if (level % 7 === 4) body = 'flame day 4, your flame burns golden today'
  else body = `flame day ${cycleDay}`
  if (parts.length) body += ` · ${parts.join(' · ')}`
  try {
    await sendUserNotification(userId, { title: 'flame advanced', body, setting: 'noteQuests' })
  } catch (err) {
    log('error sending flame notification:', err)
  }
}

export async function notifyShieldUsed (userId, { decayed = false } = {}) {
  try {
    await sendUserNotification(userId, {
      title: decayed ? 'flame shield used' : 'golden flame shield used',
      body: decayed
        ? 'your level two flame absorbed a missed day, back to a golden flame'
        : 'your golden flame absorbed a missed day, back to a regular flame',
      setting: 'noteQuests'
    })
  } catch (err) {
    log('error sending shield notification:', err)
  }
}

export async function notifyDailyOpsCompleted (userId) {
  try {
    await sendUserNotification(userId, {
      title: 'quest complete',
      body: DAILY_OPS_COMPLETE_COPY,
      setting: 'noteQuests'
    })
  } catch (err) {
    log('error sending quest notification:', err)
  }
}

export async function notifyStreakLost (userId, streak) {
  const index = streak.id % LOST_BLURBS[streak.type].length
  const blurb = LOST_BLURBS[streak.type][index]

  try {
    await sendUserNotification(userId, {
      title: STREAK_LOST_TITLES[streak.type] || `you lost your ${streak.type.toLowerCase().replace('_', ' ')}`,
      body: blurb,
      setting: 'noteBadges'
    })
  } catch (err) {
    log('error sending streak lost notification:', err)
  }
}

export async function notifyTurfGift (userId, { title, body, tag }) {
  try {
    await sendUserNotification(userId, {
      title,
      body,
      tag,
      data: { url: '/gift' },
      navigate: process.env.NEXT_PUBLIC_URL + '/gift'
    })
  } catch (err) {
    log('error sending turf gift notification:', err)
  }
}

// An official AMA push. url is a site path.
export async function notifyAma (userId, { title, body, tag, url }, options) {
  await sendUserNotification(userId, {
    title,
    body,
    tag,
    data: { url },
    navigate: process.env.NEXT_PUBLIC_URL + url
  }, options)
}

export async function notifyReminder ({ userId, item }) {
  await sendUserNotification(userId, {
    title: 'you requested this reminder',
    body: item.title ?? indexableMoneroWallText(item),
    itemId: item.id
  })
}

import { Prisma } from '@prisma/client'
import { ensureProtocol, removeTracking, stripTrailingSlash, parseQuoteUrl, quoteUrl, canonicalizeItemText, canonicalizeItemUrl } from '@/lib/url'
import { snFetch } from '@/lib/fetch'
import { decodeCursor, nextCursorEncoded } from '@/lib/cursor'
import { getMetadata, metadataRuleSets } from 'page-metadata-parser'
import { ruleSet as publicationDateRuleSet } from '@/lib/timedate-scraper'
import domino from 'domino'
import { getSiteSettings, SITE_SETTINGS_DEFAULTS } from '@/lib/siteSettings'
import { sqlValueBinder } from '@/lib/sql-parameters'
import {
  COMMENT_TYPE_QUERY,
  USER_ID, POLL_COST, ADMIN_ITEMS,
  NOFOLLOW_LIMIT, UNKNOWN_LINK_REL, SN_ADMIN_IDS
} from '@/lib/constants'
import { unshorten } from '@/lib/unshorten'
import { actSchema, bioSchema, bountySchema, commentSchema, discussionSchema, jobSchema, linkSchema, pollSchema, repostSchema, validateSchema } from '@/lib/validate'
import { string } from '@/lib/yup'
import { canQuote, defaultCommentSort, isJob, quotedItemId, deleteItemByAuthor } from '@/lib/item'
import { isAuthProviderEnabled } from '@/lib/authProviderEnv'
import { validateNoteId } from '@/lib/nostr'
import { itemPostType } from '@/lib/subs'
import { datePivot, whenRange } from '@/lib/time'
import { uploadIdsFromText, assertOwnedAvatarUpload } from './upload'
import { makeExcerpt } from '@/lib/excerpt'
import assertGofacYourself from './ofac'
import assertApiKeyNotPermitted from './apiKey'
import { GqlAuthenticationError, GqlInputError } from '@/lib/error'
import { assertNotAnonPlaceholder } from '@/lib/anon-principal'
import { authorOrLiveWhere, authorOrLiveOrDeleted, authorOrLiveOrDeletedWhere, deletedItemProjection } from '@/lib/item-visibility'
// Named import (never the barrel): keep boost-credit.js independent of
// item.js — the wrapper below injects this module's getItem as ctx.readItem.
import { useBoostCredit as redeemBoostCredit } from './boost-credit'
import { assertItemCreateAllowance } from '@/api/payIn/itemCreateAllowance'
import { assertItemUpdateAllowance } from '@/api/payIn/itemUpdateAllowance'
import { parse } from 'tldts'
import { shuffleArray } from '@/lib/rand'
import pay from '../payIn'
import { lexicalHTMLGenerator } from '@/lib/lexical/server/html'
import { resolveItemComments } from './comment-tree'
import { amaForThread, issuedAmaOfThread } from '@/lib/ama/read'
import { itemEditDeadline } from '@/lib/item-addendum'
import { itemFeeReentryFunding, feeReceivedPiconerosForPayIn } from '@/api/monero/postingFee'
import {
  moneroWallEnabled, splitMoneroWallText, stripMoneroWallMarker, buildMoneroWallView, moneroWallUpdateError,
  moneroWallCommentsEnabled, moneroWallCommentsConfigError
} from '@/lib/monero-wall'
import { canonicalXStatus } from '@/lib/x-preview/status-url'
import { setTurfPin as setTurfPinService, toggleSingleTurfPin, readTurfPins } from '@/api/turf-pins'

export async function getItem (parent, { id }, { me, models }) {
  const [item] = await getItemsById([id], { me, models })
  return item
}

export async function getItemsById (ids, { me, models }) {
  const uniqueIds = [...new Set(ids.map(id => Number(id)).filter(id => Number.isInteger(id) && id > 0))]
  if (uniqueIds.length === 0) return []

  const values = uniqueIds.map((id, index) => `(${id}, ${index})`).join(',')
  const items = await itemQueryWithMeta({
    me,
    models,
    query: `
      WITH requested(id, rank) AS (VALUES ${values})
      ${SELECT}, rank
      FROM "Item"
      JOIN requested ON "Item".id = requested.id
      ${payInJoinFilter(me)}
      ${whereClause(activeOrMine(me))}`,
    orderBy: 'ORDER BY rank ASC'
  })

  return items.map(({ rank, ...item }) => item)
}

// Live link posts quoting an item, with the viewer's usual listing filters.
// Quote urls are stored in one form, so matching the url finds them all,
// self-quotes included. `params` are the caller's positional values, url first;
// filter values bind after them.
async function quotesQuery (ctx, { select, tail = '', params }) {
  const { me } = ctx
  const filters = sqlValueBinder(params.length)
  const where = whereClause(
    '"Item".url = $1',
    '"Item"."parentId" IS NULL',
    '(\'jobs\' = ANY("Item"."subNames")) IS NOT TRUE',
    '"Item"."deletedAt" IS NULL',
    activeOrMine(me),
    muteClause(me),
    me && `NOT EXISTS (SELECT 1 FROM "MuteSub" WHERE "MuteSub"."userId" = ${me.id} AND "MuteSub"."subName" = ANY("Item"."subNames"))`,
    await filterClause(null, null, null, { ...ctx, bind: filters.bind })
  )
  return {
    query: `${select} FROM "Item" ${payInJoinFilter(me)} ${where} ${tail}`,
    values: [...params, ...filters.values]
  }
}

const orderByClause = (by, me, models, type, sub) => {
  switch (by) {
    case 'comments':
      return 'ORDER BY "Item".ncomments DESC'
    case 'sats':
      return 'ORDER BY "Item".ranktop DESC, "Item".id DESC'
    case 'downsats':
      return 'ORDER BY "Item"."downPiconeros" DESC'
    default:
      return `ORDER BY ${type === 'bookmarks' ? '"bookmarkCreatedAt"' : '"Item".created_at'} DESC`
  }
}

// this grabs all the stuff we need to display the item list and only
// hits the db once ... orderBy needs to be duplicated on the outer query because
// joining does not preserve the order of the inner query
export async function itemQueryWithMeta ({ me, models, query, orderBy = '' }, ...args) {
  if (!me) {
    return await models.$queryRawUnsafe(`
      SELECT "Item".*, to_json(users.*) as user, "subs".subs as subs, "turfPinData"."turfPins", to_jsonb("PayIn".*) as "payIn"
      FROM (
        ${query}
      ) "Item"
      JOIN users ON "Item"."userId" = users.id
      LEFT JOIN LATERAL (
        SELECT COALESCE(json_agg("Sub".*), '[]') as subs
        FROM "Sub"
        WHERE "Sub"."name" = ANY("Item"."subNames")
      ) "subs" ON true
      -- independent turf pins carried by this post (empty for comments, bios,
      -- and deleted posts — the surfaces that exclude pins)
      LEFT JOIN LATERAL (
        SELECT COALESCE(jsonb_agg(
          jsonb_build_object('subName', isp."subName", 'position', isp."pinPosition")
          ORDER BY isp."subName"
        ), '[]'::jsonb) AS "turfPins"
        FROM "ItemSub" isp
        WHERE isp."itemId" = "Item".id
          AND isp."pinPosition" IS NOT NULL
          AND "Item"."parentId" IS NULL
          AND "Item"."deletedAt" IS NULL
      ) "turfPinData" ON true
      LEFT JOIN LATERAL (
        SELECT "PayIn".*
        FROM "ItemPayIn"
        JOIN "PayIn" ON "PayIn".id = "ItemPayIn"."payInId" AND "PayIn"."payInType" = 'ITEM_CREATE'
        WHERE "ItemPayIn"."itemId" = "Item".id AND "PayIn"."payInState" = 'PAID'
        ORDER BY "PayIn"."created_at" DESC
        LIMIT 1
      ) "PayIn" ON "PayIn".id IS NOT NULL
      ${orderBy}`, ...args)
  } else {
    return await models.$queryRawUnsafe(`
      SELECT "Item".*, to_jsonb(users.*) || jsonb_build_object('meMute', "Mute"."mutedId" IS NOT NULL) as user,
        COALESCE("MeItemPayIn"."meMsats", 0) as "meMsats", COALESCE("MeItemPayIn"."mePendingMsats", 0) as "mePendingMsats",
        COALESCE("MeItemPayIn"."meMcredits", 0) as "meMcredits", COALESCE("MeItemPayIn"."mePendingMcredits", 0) as "mePendingMcredits",
        COALESCE("MeItemPayIn"."meDontLikeMsats", 0) as "meDontLikeMsats", COALESCE("MeItemPayIn"."mePendingDontLikeMsats", 0) as "mePendingDontLikeMsats",
        COALESCE("MeItemPayIn"."mePendingBoostMsats", 0) as "mePendingBoostMsats",
        b."itemId" IS NOT NULL AS "meBookmark", "ThreadSubscription"."itemId" IS NOT NULL AS "meSubscription",
        "subs".subs as subs, "turfPinData"."turfPins",
        to_jsonb("PayIn".*) || jsonb_build_object('payInStateChangedAt', "PayIn"."payInStateChangedAt" AT TIME ZONE 'UTC') as "payIn",
        "CommentsViewAt"."last_viewed_at" as "meCommentsViewedAt"
      FROM (
        ${query}
      ) "Item"
      JOIN users ON "Item"."userId" = users.id
      LEFT JOIN "Mute" ON "Mute"."muterId" = ${me.id} AND "Mute"."mutedId" = "Item"."userId"
      LEFT JOIN "Bookmark" b ON b."itemId" = "Item".id AND b."userId" = ${me.id}
      LEFT JOIN "ThreadSubscription" ON "ThreadSubscription"."itemId" = "Item".id AND "ThreadSubscription"."userId" = ${me.id}
      LEFT JOIN "CommentsViewAt" ON "CommentsViewAt"."itemId" = "Item".id AND "CommentsViewAt"."userId" = ${me.id}
      LEFT JOIN LATERAL (
        SELECT COALESCE(jsonb_agg(
          jsonb_build_object('subName', isp."subName", 'position', isp."pinPosition")
          ORDER BY isp."subName"
        ), '[]'::jsonb) AS "turfPins"
        FROM "ItemSub" isp
        WHERE isp."itemId" = "Item".id
          AND isp."pinPosition" IS NOT NULL
          AND "Item"."parentId" IS NULL
          AND "Item"."deletedAt" IS NULL
      ) "turfPinData" ON true
      LEFT JOIN LATERAL (
        SELECT COALESCE(json_agg("Sub".*), '[]') as subs
        FROM (
          SELECT "Sub".*, "MuteSub"."userId" IS NOT NULL as "meMuteSub", "SubSubscription"."userId" IS NOT NULL as "meSubscription"
          FROM "Sub"
          LEFT JOIN "MuteSub" ON "Sub"."name" = "MuteSub"."subName" AND "MuteSub"."userId" = ${me.id}
          LEFT JOIN "SubSubscription" ON "Sub"."name" = "SubSubscription"."subName" AND "SubSubscription"."userId" = ${me.id}
          WHERE "Sub"."name" = ANY("Item"."subNames")
        ) "Sub"
      ) "subs" ON true
      -- StasherNews: the viewer's tips/downvotes on this item come from
      -- ItemUserAgg (unique on itemId+userId, maintained at DETECTION by
      -- applyTipDetected/applyDownvotePenalty — the same events that bump
      -- Item.piconeros), NOT PayIn: tips never create PayIns and DOWNVOTE
      -- PayIns are born PAID with piconeros=0n. The pending* columns are
      -- literal 0 because the old PayIn pending FILTERs were always empty in
      -- the fork (no TIP PayIns; DOWNVOTE/BOOST PayIns are born PAID).
      LEFT JOIN LATERAL (
        SELECT
          a."tipPiconeros" AS "meMsats",
          0::bigint AS "mePendingMsats",
          NULL::bigint AS "meMcredits",
          NULL::bigint AS "mePendingMcredits",
          a."downvotePiconeros" AS "meDontLikeMsats",
          0::bigint AS "mePendingDontLikeMsats",
          0::bigint AS "mePendingBoostMsats"
        FROM "ItemUserAgg" a
        WHERE a."itemId" = "Item".id AND a."userId" = ${me.id}
      ) "MeItemPayIn" ON true
      LEFT JOIN LATERAL (
        SELECT "PayIn".*
        FROM "ItemPayIn"
        JOIN "PayIn" ON "PayIn".id = "ItemPayIn"."payInId" AND "PayIn"."payInType" = 'ITEM_CREATE'
        WHERE "ItemPayIn"."itemId" = "Item".id AND ("PayIn"."userId" = ${me.id} OR "PayIn"."payInState" = 'PAID')
        ORDER BY "PayIn"."created_at" DESC
        LIMIT 1
      ) "PayIn" ON "PayIn".id IS NOT NULL
      ${orderBy}`, ...args)
  }
}

const relationClause = (type) => {
  let clause = ''
  switch (type) {
    case 'bookmarks':
      clause += ' FROM "Item" JOIN "Bookmark" ON "Bookmark"."itemId" = "Item"."id" LEFT JOIN "Item" root ON "Item"."rootId" = root.id '
      break
    case 'comments':
    case 'freebies':
    case 'desperados':
    case 'all':
      clause += ' FROM "Item" LEFT JOIN "Item" root ON "Item"."rootId" = root.id '
      break
    default: // posts which are their own root
      clause += ' FROM "Item" '
  }

  return clause
}

// Full body text to serve/render. A removed wall is inert but removal never
// rewrites the stored text, so the now-meaningless marker line is stripped;
// items that never had a wall are served verbatim.
function moneroWallFullText (item) {
  if (item.moneroWallRemovedAt != null) return stripMoneroWallMarker(item.text)
  return item.text
}

/**
 * Monerowall view for the current viewer, or null for non-walled items (and
 * removed walls). One DataLoader load per walled item per request.
 */
export async function moneroWallStateFor (item, { me, moneroWallLoader }) {
  if (!moneroWallEnabled(item)) return null
  const state = await moneroWallLoader.load({ id: item.id, enabledAt: item.moneroWallEnabledAt })
  return buildMoneroWallView({ item, meId: me?.id ?? null, ...state })
}

// Text to render for the current viewer: full (marker stripped) when
// entitled/author, teaser otherwise.
async function moneroWallRenderText (item, ctx) {
  if (item.parentId != null) {
    // Monerowall-covered discussion (2026-10-14): a locked viewer gets no
    // comment text on any surface — this helper feeds html/lexicalState.
    const rootView = await rootWallStateFor(item, ctx)
    if (rootView?.locked) return null
  }
  if (!moneroWallEnabled(item)) return moneroWallFullText(item)
  const view = await moneroWallStateFor(item, ctx)
  if (!view || !view.locked) return stripMoneroWallMarker(item.text)
  return splitMoneroWallText(item.text).teaserText
}

// Does `url` appear in the teaser as a whole token? The same exact-key lookup
// the client's MediaNode transform does by decoded src, so a teaser URL that
// merely CONTAINS `url` as a substring (/uploads/202 inside /uploads/2023)
// does not count. A regex rather than mdast extraction: lib/md is ESM-only and
// a static import here breaks every suite that imports this file unmocked; it
// is a superset of mdast extraction, so it never drops a teaser key.
function teaserContainsUrl (teaserText, url) {
  if (!teaserText || !url) return false
  const escaped = url.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`(^|[^\\w])${escaped}(?!\\w)`).test(teaserText)
}

// Wall-config columns needed to evaluate a thread root's comment wall.
const WALL_SELECT = {
  id: true,
  userId: true,
  parentId: true,
  rootId: true,
  moneroWallPricePiconeros: true,
  moneroWallThresholdPiconeros: true,
  moneroWallEnabledAt: true,
  moneroWallRemovedAt: true,
  moneroWallCoversComments: true,
  moneroWallCommentsRemovedAt: true
}

// The thread root of an item id (the item itself for posts). Null when missing.
async function threadRootFor (models, itemId) {
  const item = await models.item.findUnique({ where: { id: Number(itemId) }, select: WALL_SELECT })
  if (!item || item.parentId == null) return item
  return await models.item.findUnique({ where: { id: Number(item.rootId) }, select: WALL_SELECT })
}

// MoneroWall view of an item's thread root, but only when the discussion is
// walled there — null means "comments are not gated for anyone". Uses the
// request-scoped rootItemLoader (one batched query per root per request) plus
// the existing moneroWallLoader entitlement cache. Exported for
// item-addendum's visibility gate (same discussion-wall contract).
export async function rootWallStateFor (item, ctx) {
  if (item.parentId == null) return null
  // a missing loader is a context-wiring bug, not a viewer state — fail loud
  // (a silently-absent loader would otherwise fail closed for EVERY comment
  // sitewide, including fully public ones)
  if (!ctx.rootItemLoader) throw new Error('rootItemLoader is missing from the GraphQL context')
  const root = await ctx.rootItemLoader.load(Number(item.rootId))
  // fail closed: an unresolvable root is a data anomaly — never leak
  if (!root) return { locked: true }
  if (!moneroWallCommentsEnabled(root)) return null
  const state = await ctx.moneroWallLoader.load({ id: root.id, enabledAt: root.moneroWallEnabledAt })
  return buildMoneroWallView({ item: root, meId: ctx.me?.id ?? null, ...state })
}

// Same gate for the thread's comment list: on a post it consults the post's
// own comment wall, on a comment the thread root's.
export async function threadCommentsGate (item, ctx) {
  if (item.parentId == null) {
    if (!moneroWallCommentsEnabled(item)) return null
    return await moneroWallStateFor(item, ctx)
  }
  return await rootWallStateFor(item, ctx)
}

/**
 * Comment-creation gate for Monerowall-covered discussions: a locked viewer
 * cannot join the discussion (bots and freeloaders pay to participate).
 * Called from createItem's comment path with the thread root.
 */
export async function assertMoneroWallCommentAccess ({ root, me, moneroWallLoader }) {
  if (!moneroWallCommentsEnabled(root)) return
  const state = await moneroWallLoader.load({ id: root.id, enabledAt: root.moneroWallEnabledAt })
  const view = buildMoneroWallView({ item: root, meId: me?.id ?? null, ...state })
  if (view.locked) throw new GqlInputError('unlock the post to join the discussion')
}

export const excerptResolver = async (item, args, ctx) => {
  if (item.excerpt != null) return item.excerpt
  if (item.parentId != null) {
    const rootView = await rootWallStateFor(item, ctx)
    if (rootView?.locked) return null
  }
  if (!moneroWallEnabled(item)) return makeExcerpt(moneroWallFullText(item))
  const view = await moneroWallStateFor(item, ctx)
  if (view?.publiclyUnlocked) return makeExcerpt(stripMoneroWallMarker(item.text))
  return makeExcerpt(splitMoneroWallText(item.text).teaserText)
}

// True iff the item was created as a freebie: a zero-cost comment or bio.
// Reads the stored `Item.freebie` column, NOT `cost === 0` — a post is never a
// freebie, even when its `cost` is 0 (e.g. a post that paid the posting fee but
// carried no per-item cost). Keeps the badge (components/item-info.js) and the
// `freebies` feed filter consistent with creation semantics in
// api/payIn/types/itemCreate.js.
export function isFreebieItem (item) {
  return !!item.freebie
}

export const payInJoinFilter = me => {
  if (me) {
    return `
      JOIN "ItemPayIn" ON "ItemPayIn"."itemId" = "Item".id
      JOIN "PayIn" ON "PayIn".id = "ItemPayIn"."payInId" AND "PayIn"."payInType" = 'ITEM_CREATE'
        AND (("PayIn"."userId" = ${me.id} AND "PayIn"."successorId" IS NULL) OR "PayIn"."payInState" = 'PAID')
    `
  }

  return `
      JOIN "ItemPayIn" ON "ItemPayIn"."itemId" = "Item".id
      JOIN "PayIn" ON "PayIn".id = "ItemPayIn"."payInId" AND "PayIn"."payInType" = 'ITEM_CREATE'
        AND "PayIn"."payInState" = 'PAID'
    `
}

const selectClause = (type) => type === 'bookmarks'
  ? `${SELECT}, "Bookmark"."created_at" as "bookmarkCreatedAt"`
  : SELECT

const subClauseTable = (type) => COMMENT_TYPE_QUERY.includes(type) ? 'root' : 'Item'

export const whereClause = (...clauses) => {
  const clause = clauses.flat(Infinity).filter(c => c).join(' AND ')
  return clause ? ` WHERE ${clause} ` : ''
}

function whenClause (when, table) {
  return `"${table}".created_at <= $2 and "${table}".created_at >= $1`
}

export const activeOrMine = (me) => {
  // StasherNews posting-fee gate: a PENDING_FEE item is invisible to
  // everyone except its author until the rewardsWalletObserver observes its posting fee and
  // flips feeStatus to FEE_PAID. (Existing items default to FEE_NOT_REQUIRED.)
  //
  // StasherNews bounty gate: an unfunded bounty — bountyPiconeros = 0
  // with bountyStatus UNFUNDED/PENDING_FUNDING/DETECTED — is likewise invisible
  // to everyone except its author until the funding payment confirms (FUNDED).
  // Non-bounty items are identified by bountyPiconeros = 0, NOT by bountyStatus
  // (its column default is UNFUNDED for every non-bounty item). The inner
  // "userId = me.id" lets the author watch their pending funding's progress;
  // the outer OR is the existing per-viewer override.
  return me
    ? `(("Item".status <> 'STOPPED'
        AND COALESCE("Item"."feeStatus", 'FEE_NOT_REQUIRED') <> 'PENDING_FEE'
        AND ("Item"."bountyPiconeros" = 0
          OR "Item"."bountyStatus" IN ('FUNDED','EXPIRED','AWARDED','REFUNDED','ROLLED_OVER')
          OR "Item"."userId" = ${me.id}))
       OR "Item"."userId" = ${me.id})`
    : `("Item".status <> 'STOPPED'
        AND COALESCE("Item"."feeStatus", 'FEE_NOT_REQUIRED') <> 'PENDING_FEE'
        AND ("Item"."bountyPiconeros" = 0
          OR "Item"."bountyStatus" IN ('FUNDED','EXPIRED','AWARDED','REFUNDED','ROLLED_OVER')))`
}

// The fee and bounty half of activeOrMine lives in lib/item-visibility, which
// has no imports, so light resolvers (a tip) can apply the same gate without
// loading this module's graph. Re-exported for the importers that expect it
// here.
export { authorOrLive, authorOrLiveWhere, authorOrLiveOrDeleted, authorOrLiveOrDeletedWhere } from '@/lib/item-visibility'

export async function assertCommentableParent ({ models, me, parentId }) {
  // the fork's visibility gate, not the PayIn state: an ITEM_CREATE PayIn is
  // born PAID (no custodial amount is owed), so it says nothing about whether
  // the parent is live
  const parent = await models.item.findFirst({
    where: { id: parseInt(parentId), ...authorOrLiveWhere(me) },
    select: { id: true }
  })
  if (!parent) {
    throw new GqlInputError('cannot comment on unpaid item')
  }
}

export const muteClause = me =>
  me ? `NOT EXISTS (SELECT 1 FROM "Mute" WHERE "Mute"."muterId" = ${me.id} AND "Mute"."mutedId" = "Item"."userId")` : ''

const subClause = (sub, num, table = 'Item', me, showNsfw) => {
  // Intentionally show nsfw posts (i.e. no nsfw clause) when viewing a specific nsfw sub
  if (sub) {
    const tables = [...new Set(['Item', table])].map(t => `"${t}".`)
    return `(${tables.map(t => `${t}"subNames" @> ARRAY[$${num}]::CITEXT[]`).join(' OR ')})`
  }

  // XXX heh, we don't have any nsfw subs so we don't need to hide them
  const hideNsfwClause = undefined // `NOT EXISTS (SELECT 1 FROM "Sub" WHERE "Sub"."name" = ANY(${table ? `"${table}".` : ''}"subNames") AND "Sub"."nsfw" = TRUE)`

  if (!me) { return hideNsfwClause }

  const excludeMuted = `NOT EXISTS (SELECT 1 FROM "MuteSub" WHERE "MuteSub"."userId" = ${me.id} AND "MuteSub"."subName" = ANY(${table ? `"${table}".` : ''}"subNames"))`
  if (showNsfw) return excludeMuted

  return [excludeMuted, hideNsfwClause].filter(Boolean).join(' AND ')
}

// Inverted filter: show items BELOW the threshold (for desperados)
function invertedInvestmentClause (postsPiconerosFilter, commentsPiconerosFilter) {
  // null means "show all" — nothing is below -infinity, so return no results
  if (postsPiconerosFilter == null && commentsPiconerosFilter == null) {
    return 'FALSE'
  }

  const postsExpr = postsPiconerosFilter == null
    ? 'FALSE'
    : `"Item"."netInvestment" < ${postsPiconerosFilter}`
  const commentsExpr = commentsPiconerosFilter == null
    ? 'FALSE'
    : `"Item"."netInvestment" < ${commentsPiconerosFilter}`

  return `(
    CASE WHEN "Item"."parentId" IS NULL
      THEN ${postsExpr}
      ELSE ${commentsExpr}
    END
  )`
}

// Uses the indexed netInvestment column for efficient filtering
// ownerBypass: if true, always show the user's own items regardless of filter
// Pinned items are filter-exempt: global and reply pins ("Item"."pinId") and
// per-turf pins ("ItemSub"."pinPosition") stay visible however the item ranks.
// Scope of the exemption: pinned ANYWHERE (globally or in any territory)
// exempts the item EVERYWHERE this clause runs — every feed sort plus the
// notification surfaces that share it. Deliberate: a pin is moderator
// endorsement, and endorsement outranks the viewer's filter on those surfaces.
// The desperados inverted clause deliberately has no such exemption.
const pinExemptionClause = `"Item"."pinId" IS NOT NULL OR EXISTS (
  SELECT 1 FROM "ItemSub"
  WHERE "ItemSub"."itemId" = "Item"."id"
    AND "ItemSub"."pinPosition" IS NOT NULL)`

function investmentClause (postsPiconerosFilter, commentsPiconerosFilter, meId, ownerBypass) {
  // null means "show all" — no filter for that dimension
  if (postsPiconerosFilter == null && commentsPiconerosFilter == null) {
    return ''
  }

  const ownerClause = ownerBypass && meId ? ` OR "Item"."userId" = ${meId}` : ''
  const postsExpr = postsPiconerosFilter == null
    ? 'TRUE'
    : `"Item"."netInvestment" >= ${postsPiconerosFilter}${ownerClause}`
  const commentsExpr = commentsPiconerosFilter == null
    ? 'TRUE'
    : `"Item"."netInvestment" >= ${commentsPiconerosFilter}${ownerClause}`

  return `(${pinExemptionClause} OR (
    CASE WHEN "Item"."parentId" IS NULL
      THEN ${postsExpr}
      ELSE ${commentsExpr}
    END
  ))`
}

export async function filterClause (type, sub, sort, { me, models, userLoader, subLoader, bind = String }, by) {
  if (type === 'freebies' || type === 'bios' || by === 'downsats') {
    return ''
  }

  const isDesperados = type === 'desperados'

  const settings = models ? await getSiteSettings(models) : SITE_SETTINGS_DEFAULTS
  let postsPiconerosFilter = settings.defaultPostsFilterPiconeros
  let commentsPiconerosFilter = settings.defaultCommentsFilterPiconeros
  const isCurated = sort === 'lit' || sort === 'top'

  if (me) {
    const user = await userLoader.load(me.id)
    // a stale session can reference a deleted user row; treat it as logged out
    // (defaults) instead of crashing every feed query
    if (user) {
      commentsPiconerosFilter = user.commentsPiconerosFilter
      postsPiconerosFilter = user.postsPiconerosFilter
    }
  }

  const territory = sub ? await subLoader.load(sub) : null

  if (sort === 'top' && me) {
    // top sort, logged in: user's own filter, no overrides
  } else if (territory && isCurated) {
    // lit (or top logged-out) in territory: territory is authoritative
    postsPiconerosFilter = territory.postsPiconerosFilter
  } else if (territory) {
    // non-curated in territory: most permissive of user/territory
    // null (show all) beats any number since it's conceptually -infinity
    postsPiconerosFilter = me
      ? (postsPiconerosFilter == null ? null : Math.min(Number(postsPiconerosFilter), Number(territory.postsPiconerosFilter)))
      : territory.postsPiconerosFilter
  } else if (isCurated) {
    // homepage curated: the homepage floor applies only to logged-out viewers
    // (whose filter is the DEFAULT_* default). A logged-in viewer's explicit
    // filter — including "-∞ (show all)", i.e. null — must win so heavily
    // downvoted posts are reachable; matches the top/logged-in branch above.
    if (!me) {
      postsPiconerosFilter = settings.homepagePostsFilterPiconeros
    }
  }

  // On curated feeds (lit/top), your own items are filtered like everyone else's.
  // On new/notifications, your own items always pass the filter.
  if (postsPiconerosFilter != null) postsPiconerosFilter = bind(postsPiconerosFilter)
  if (commentsPiconerosFilter != null) commentsPiconerosFilter = bind(commentsPiconerosFilter)
  if (isDesperados) {
    return invertedInvestmentClause(postsPiconerosFilter, commentsPiconerosFilter)
  }
  return investmentClause(postsPiconerosFilter, commentsPiconerosFilter, me?.id, !isCurated)
}

function typeClause (type) {
  switch (type) {
    case 'links':
      return ['"Item".url IS NOT NULL', '"Item"."parentId" IS NULL']
    case 'discussions':
      return ['"Item".url IS NULL', '"Item".bio = false', '"Item"."pollCost" IS NULL', '"Item"."parentId" IS NULL']
    case 'polls':
      return ['"Item"."pollCost" IS NOT NULL', '"Item"."parentId" IS NULL']
    case 'bios':
      return ['"Item".bio = true', '"Item"."parentId" IS NULL']
    case 'bounties':
      return ['"Item".bounty IS NOT NULL', '"Item"."parentId" IS NULL']
    case 'bounties_active':
      return ['"Item".bounty IS NOT NULL', '"Item"."parentId" IS NULL', '"Item"."bountyPaidTo" IS NULL']
    case 'comments':
      return '"Item"."parentId" IS NOT NULL'
    case 'freebies':
      return '"Item".freebie = true'
    case 'desperados':
    case 'all':
    case 'bookmarks':
      return ''
    case 'jobs':
      return '"Item"."subNames" @> ARRAY[\'jobs\']'
    default:
      return '"Item"."parentId" IS NULL'
  }
}

export default {
  Query: {
    itemRepetition: async (parent, { parentId }, { me, models }) => {
      if (!me) return 0
      // how many of the parents starting at parentId belong to me
      const settings = await getSiteSettings(models)
      const [{ item_spam: count }] = await models.$queryRaw`
        SELECT item_spam(${Number(parentId)}::INTEGER, ${Number(me.id)}::INTEGER,
          make_interval(mins => ${settings.itemSpamIntervalMinutes}::INTEGER))`

      return count
    },
    items: async (parent, { sub, sort, type, cursor, name, when, from, to, by, limit }, ctx) => {
      const { me, models, userLoader } = ctx
      const decodedCursor = decodeCursor(cursor)
      let items, user, pins, table

      // special authorization for bookmarks depending on owning users' privacy settings
      if (type === 'bookmarks' && name && me?.name !== name) {
        // the calling user is either not logged in, or not the user upon which the query is made,
        // so we need to check authz
        user = await models.user.findUnique({ where: { name } })
        // additionally check if the user ids are not the same since if the nym changed
        // since the last session update we would hide bookmarks from their owners
        // see https://github.com/stackernews/stacker.news/issues/586
        if (user?.hideBookmarks && user.id !== me?.id) {
          // early return with no results if bookmarks are hidden
          return {
            cursor: null,
            items: [],
            pins: []
          }
        }
      }

      // HACK we want to optionally include the subName in the query
      // but the query planner doesn't like unused parameters
      const subArr = sub ? [sub] : []
      const filters = sqlValueBinder((sort === 'new' ? 3 : sort === 'top' ? 4 : 2) + subArr.length)
      const filterContext = { ...ctx, bind: filters.bind }

      const currentUser = me ? await userLoader.load(me.id) : null
      const showNsfw = currentUser ? currentUser.nsfwMode : false

      switch (sort) {
        case 'user':
          if (!name) {
            throw new GqlInputError('must supply name')
          }

          user ??= await models.user.findUnique({ where: { name } })
          if (!user) {
            throw new GqlInputError('no user has that name')
          }

          table = type === 'bookmarks' ? 'Bookmark' : 'Item'
          items = await itemQueryWithMeta({
            me,
            models,
            query: `
              ${selectClause(type)}
              ${relationClause(type)}
              ${payInJoinFilter(me)}
              ${whereClause(
                `"${table}"."userId" = $3`,
                activeOrMine(me),
                typeClause(type),
                by === 'downsats' && '"Item"."downPiconeros" > 0',
                whenClause(when || 'forever', table))}
              ${orderByClause(by, me, models, type, sub)}
              OFFSET $4
              LIMIT $5`,
            orderBy: orderByClause(by, me, models, type)
          }, ...whenRange(when, from, to || decodedCursor.time), user.id, decodedCursor.offset, limit)
          break
        case 'new':
          items = await itemQueryWithMeta({
            me,
            models,
            query: `
              ${SELECT}
              ${relationClause(type)}
              ${payInJoinFilter(me)}
              ${whereClause(
                '"Item".created_at <= $1',
                '"Item"."deletedAt" IS NULL',
                subClause(sub, 4, subClauseTable(type), me, showNsfw),
                activeOrMine(me),
                await filterClause(type, sub, 'new', filterContext),
                typeClause(type),
                muteClause(me)
              )}
              ORDER BY "PayIn"."payInStateChangedAt" DESC
              OFFSET $2
              LIMIT $3`,
            orderBy: 'ORDER BY "PayIn"."payInStateChangedAt" DESC'
          }, decodedCursor.time, decodedCursor.offset, limit, ...subArr, ...filters.values)
          break
        case 'top':
          items = await itemQueryWithMeta({
            me,
            models,
            query: `
              ${selectClause(type)}
              ${relationClause(type)}
              ${payInJoinFilter(me)}
              ${whereClause(
                '"Item"."deletedAt" IS NULL',
                type === 'posts' && '"Item"."subNames" IS NOT NULL',
                subClause(sub, 5, subClauseTable(type), me, showNsfw),
                typeClause(type),
                whenClause(when, 'Item'),
                activeOrMine(me),
                '"Item".status = \'ACTIVE\'',
                by === 'downsats' && '"Item"."downPiconeros" > 0',
                await filterClause(type, sub, 'top', filterContext, by),
                muteClause(me))}
              ${orderByClause(by || 'sats', me, models, type, sub)}
              OFFSET $3
              LIMIT $4`,
            orderBy: orderByClause(by || 'sats', me, models, type, sub)
          }, ...whenRange(when, from, to || decodedCursor.time), decodedCursor.offset, limit, ...subArr, ...filters.values)
          break
        default:
          if (decodedCursor.offset === 0) {
            // get pins for the page and return those separately
            pins = sub
              ? await itemQueryWithMeta({
                me,
                models,
                // turf pins: this turf's memberships in pin order ($1 = sub)
                query: `
              ${SELECT}, isp."pinPosition" AS position
              FROM "Item"
              JOIN "ItemSub" isp ON isp."itemId" = "Item".id AND isp."subName" = $1
              ${payInJoinFilter(me)}
              ${whereClause(
                'isp."pinPosition" IS NOT NULL',
                '"Item"."parentId" IS NULL',
                '"Item"."deletedAt" IS NULL',
                activeOrMine(me),
                muteClause(me))}
              ORDER BY isp."pinPosition" ASC`,
                orderBy: 'ORDER BY position ASC'
              }, ...subArr)
              : await itemQueryWithMeta({
                me,
                models,
                query: `
              SELECT rank_filter.*
                FROM (
                  ${SELECT}, position,
                  rank() OVER (
                      PARTITION BY "pinId"
                      ORDER BY "Item".created_at DESC
                  )
                  FROM "Item"
                  JOIN "Pin" ON "Item"."pinId" = "Pin".id
                  ${payInJoinFilter(me)}
                  ${whereClause(
                    '"pinId" IS NOT NULL',
                    '"parentId" IS NULL',
                    '"Item"."subNames" IS NULL',
                    muteClause(me))}
              ) rank_filter WHERE RANK = 1
              ORDER BY position ASC`,
                orderBy: 'ORDER BY position ASC'
              }, ...subArr)
          }

          items = await itemQueryWithMeta({
            me,
            models,
            query: `
                ${SELECT}
                FROM "Item"
                ${payInJoinFilter(me)}
                ${whereClause(
                  // in home (sub undefined), filter out global pinned items since we inject them later;
                  // in a turf, exclude only posts pinned in THIS turf ($3 = the bound sub name)
                  sub
                    ? `NOT EXISTS (
                        SELECT 1 FROM "ItemSub" isp
                        WHERE isp."itemId" = "Item".id
                          AND isp."subName" = $3
                          AND isp."pinPosition" IS NOT NULL)`
                    : 'NOT ("Item"."pinId" IS NOT NULL AND "Item"."subNames" IS NULL)',
                  '"Item"."deletedAt" IS NULL',
                  '"Item"."parentId" IS NULL',
                  '"Item".bio = false',
                  activeOrMine(me),
                  '"Item".status = \'ACTIVE\'',
                  await filterClause(type, sub, 'lit', filterContext),
                  subClause(sub, 3, 'Item', me, showNsfw),
                  muteClause(me))}
                ORDER BY ranklit DESC, "Item".id DESC
                OFFSET $1
                LIMIT $2`,
            orderBy: 'ORDER BY ranklit DESC, "Item".id DESC'
          }, decodedCursor.offset, limit, ...subArr, ...filters.values)
          break
      }
      return {
        cursor: items.length === limit ? nextCursorEncoded(decodedCursor, limit) : null,
        items,
        pins
      }
    },
    item: getItem,
    pageTitleAndUnshorted: async (parent, { url }, { models }) => {
      const res = {}
      try {
        const response = await snFetch(url, { protocol: 'http', redirect: 'follow', size: 2 * 1024 * 1024 })
        const html = await response.text()
        const doc = domino.createWindow(html).document
        const titleRuleSet = {
          rules: [
            ['h1 > yt-formatted-string.ytd-watch-metadata', el => el.getAttribute('title')],
            ...metadataRuleSets.title.rules
          ]
        }
        const metadata = getMetadata(doc, url, { title: titleRuleSet, publicationDate: publicationDateRuleSet })
        const dateHint = ` (${metadata.publicationDate?.getFullYear()})`
        const moreThanOneYearAgo = metadata.publicationDate && metadata.publicationDate < datePivot(new Date(), { years: -1 })

        res.title = metadata?.title
        if (moreThanOneYearAgo) res.title += dateHint
      } catch { }

      try {
        const unshorted = await unshorten(url)
        if (unshorted) {
          res.unshorted = unshorted
        }
      } catch { }

      return res
    },
    quotes: async (parent, { id, cursor, limit }, ctx) => {
      const { me, models } = ctx
      const itemId = Number(id)
      if (!Number.isInteger(itemId) || itemId <= 0) return { cursor: null, items: [] }
      const decodedCursor = decodeCursor(cursor)
      const { query, values } = await quotesQuery(ctx, {
        select: SELECT,
        tail: `AND "Item".created_at <= $2
          ORDER BY "Item".created_at DESC
          OFFSET $3
          LIMIT $4`,
        params: [quoteUrl(itemId), decodedCursor.time, decodedCursor.offset, limit]
      })
      const items = await itemQueryWithMeta({
        me,
        models,
        query,
        orderBy: 'ORDER BY "Item"."createdAt" DESC'
      }, ...values)
      return {
        cursor: items.length === limit ? nextCursorEncoded(decodedCursor, limit) : null,
        items
      }
    },
    dupes: async (parent, { url }, { me, models }) => {
      const urlObj = new URL(ensureProtocol(url))
      let { hostname, pathname } = urlObj

      const parseResult = parse(urlObj.hostname)
      if (parseResult?.subdomain?.length > 0) {
        hostname = hostname.replace(`${parseResult.subdomain}.`, '')
      }
      const escapeRegex = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      // hostname with optional protocol, subdomain, and port
      const hostnameRegex = `^(http(s)?://)?(\\w+\\.)?${escapeRegex(hostname)}(:[0-9]+)?`
      // pathname with trailing slash and escaped special characters
      const pathnameRegex = `${escapeRegex(stripTrailingSlash(pathname))}/?`
      // url with optional trailing slash
      let similar = hostnameRegex + pathnameRegex

      const whitelist = ['news.ycombinator.com/item', 'bitcointalk.org/index.php']
      const youtube = ['www.youtube.com', 'youtube.com', 'm.youtube.com', 'youtu.be']

      const hostAndPath = stripTrailingSlash(urlObj.hostname + urlObj.pathname)
      if (whitelist.includes(hostAndPath)) {
        // make query string match for whitelist domains
        similar += urlObj.search ? escapeRegex(urlObj.search) : '$'
      } else if (youtube.includes(urlObj.hostname)) {
        // extract id and create both links
        const matches = url.match(/(https?:\/\/)?((www\.)?(youtube(-nocookie)?|youtube.googleapis)\.com.*(v\/|v=|vi=|vi\/|e\/|embed\/|user\/.*\/u\/\d+\/)|youtu\.be\/)(?<id>[_0-9a-z-]+)/i)
        const ytId = matches?.groups?.id
        if (ytId) {
          similar = `^(http(s)?://)?((www\\.|m\\.)?youtube\\.com/(watch\\?v=|v/|live/)${escapeRegex(ytId)}|youtu\\.be/${escapeRegex(ytId)})&?`
        } else {
          similar += '(?:\\?.*)?$'
        }
      } else if (urlObj.hostname === 'yewtu.be') {
        const matches = url.match(/(https?:\/\/)?yewtu\.be.*(v=|embed\/)(?<id>[_0-9a-z-]+)/i)
        const ytId = matches?.groups?.id
        if (ytId) {
          similar = `^(http(s)?://)?yewtu\\.be/(watch\\?v=|embed/)${escapeRegex(ytId)}&?`
        } else {
          similar += '(?:\\?.*)?$'
        }
      } else {
        // only allow ending of mismatching search params
        similar += '(?:\\?.*)?$'
      }

      return await itemQueryWithMeta({
        me,
        models,
        query: `
          ${SELECT}
          FROM "Item"
          ${payInJoinFilter(me)}
          ${whereClause('url ~* $1', activeOrMine(me))}
          ORDER BY created_at DESC
          LIMIT 3`
      }, similar)
    },
    newComments: async (parent, { itemId, after }, { models, me, moneroWallLoader }) => {
      const root = await threadRootFor(models, itemId)
      if (root && moneroWallCommentsEnabled(root)) {
        const state = await moneroWallLoader.load({ id: root.id, enabledAt: root.moneroWallEnabledAt })
        const view = buildMoneroWallView({ item: root, meId: me?.id ?? null, ...state })
        if (view.locked) return { comments: [] }
      }
      const comments = await itemQueryWithMeta({
        me,
        models,
        query: `
          ${SELECT}
          FROM "Item"
          ${payInJoinFilter(me)}
          -- comments can be nested, so we need to get all comments that are descendants of the root
          ${whereClause(
            '"Item".path <@ (SELECT path FROM "Item" WHERE id = $1 AND "Item"."lastCommentAt" > $2)',
            activeOrMine(me),
            '"Item"."created_at" > $2'
          )}
          ORDER BY "Item"."created_at" ASC
          LIMIT 50`
      }, Number(itemId), after)

      return { comments }
    }
  },

  Mutation: {
    bookmarkItem: async (parent, { id }, { me, models }) => {
      if (!me) throw new GqlAuthenticationError()
      const data = { itemId: Number(id), userId: me.id }
      const old = await models.bookmark.findUnique({ where: { userId_itemId: data } })
      if (old) {
        await models.bookmark.delete({ where: { userId_itemId: data } })
      } else await models.bookmark.create({ data })
      return { id }
    },
    pinItem: async (parent, { id }, { me, models }) => {
      if (!me) {
        throw new GqlAuthenticationError()
      }

      const item = await models.item.findUnique({
        where: { id: Number(id) },
        include: { pin: true, root: true }
      })

      if (item.parentId) {
        // OPs can only pin top level replies
        if (item.parentId !== item.rootId) {
          throw new GqlInputError('can only pin root replies')
        }

        if (item.root.userId !== Number(me.id)) {
          throw new GqlInputError('not your post')
        }

        let pinId
        if (item.pinId) {
          // item is already pinned. remove pin
          await models.$transaction([
            models.item.update({ where: { id: item.id }, data: { pinId: null } }),
            models.pin.delete({ where: { id: item.pinId } }),
            // make sure that pins have no gaps
            models.$queryRawUnsafe(`
            UPDATE "Pin"
            SET position = position - 1
            WHERE position > $2 AND id IN (
              SELECT "pinId" FROM "Item" i
              ${whereClause(
                '"pinId" IS NOT NULL',
                item.parentId ? 'i."parentId" = $1' : 'i."subNames" @> ARRAY[$1]::CITEXT[]')}
            )`, item.parentId ?? item.subNames[0], item.pin.position)
          ])

          pinId = null
        } else {
          // only max 6 pins allowed per territory and post
          const [{ count: npins }] = await models.$queryRawUnsafe(`
          SELECT COUNT(p.id)
          FROM "Pin" p
          JOIN "Item" i ON i."pinId" = p.id
          ${whereClause(
            item.parentId ? 'i."parentId" = $1' : 'i."subNames" @> ARRAY[$1]::CITEXT[]'
          )}`, item.parentId ?? item.subNames[0])

          if (npins >= 6) {
            throw new GqlInputError('max 6 pins allowed')
          }

          const [{ pinId: newPinId }] = await models.$queryRawUnsafe(`
          WITH pin AS (
            INSERT INTO "Pin" (position)
            SELECT COALESCE(MAX(p.position), 0) + 1 AS position
            FROM "Pin" p
            JOIN "Item" i ON i."pinId" = p.id
            ${whereClause(
              item.parentId ? 'i."parentId" = $1' : 'i."subNames" @> ARRAY[$1]::CITEXT[]'
            )}
            RETURNING id
          )
          UPDATE "Item"
          SET "pinId" = pin.id
          FROM pin
          WHERE "Item".id = $2
          RETURNING "pinId"`, item.parentId ?? item.subNames[0], item.id)

          pinId = newPinId
        }

        return { id, pinId }
      } else if (item.bio) {
        throw new GqlInputError('only turf posts can be pinned')
      } else {
        // top-level turf post: toggle the post's single membership pin under
        // the turf-pin locks. Multi-turf posts are ambiguous here and rejected
        // with the explicit-API error — use setTurfPin instead.
        const result = await toggleSingleTurfPin({ id }, { me, models })
        return await getItem(null, { id: result.id }, { me, models })
      }
    },
    setTurfPin: async (parent, args, { me, models }) => {
      if (!me) {
        throw new GqlAuthenticationError()
      }
      const result = await setTurfPinService(args, { me, models })
      return await getItem(null, { id: result.id }, { me, models })
    },
    subscribeItem: async (parent, { id }, { me, models }) => {
      if (!me) throw new GqlAuthenticationError()
      const data = { itemId: Number(id), userId: me.id }
      const old = await models.threadSubscription.findUnique({ where: { userId_itemId: data } })
      if (old) {
        await models.$executeRaw`
          DELETE FROM "ThreadSubscription" ts
          USING "Item" i
          WHERE ts."userId" = ${me.id}
          AND i.path <@ (SELECT path FROM "Item" WHERE id = ${Number(id)})
          AND ts."itemId" = i.id
        `
      } else {
        await models.threadSubscription.create({ data })
      }
      return { id }
    },
    deleteItem: async (parent, { id }, { me, models }) => {
      assertNotAnonPlaceholder(me)
      const old = await models.item.findUnique({ where: { id: Number(id) } })
      if (Number(old.userId) !== Number(me?.id)) {
        throw new GqlInputError('item does not belong to you')
      }
      if (old.bio) {
        throw new GqlInputError('cannot delete bio')
      }

      return await deleteItemByAuthor({ models, id, dbNull: Prisma.DbNull })
    },
    upsertLink: async (parent, { id, ...item }, ctx) => {
      const { me, models } = ctx
      if (item.url) {
        const withProtocol = ensureProtocol(item.url)
        const canonicalUrl = canonicalizeItemUrl(withProtocol)
        if (canonicalUrl !== withProtocol) item.url = canonicalUrl
      }
      // quotes are stored in one url form, whichever link was pasted
      const quotedId = parseQuoteUrl(ensureProtocol(item.url))
      let keepLegacyUrl = false
      if (quotedId) {
        const old = id ? await models.item.findUnique({ where: { id: Number(id) }, select: { url: true } }) : null
        // Saving an untouched legacy link does not turn it into a quote.
        const canonical = quoteUrl(quotedId)
        keepLegacyUrl = old?.url === item.url && item.url !== canonical
        if (!keepLegacyUrl) {
          item.url = canonical
          // An edit that keeps its quote stays valid after the target is deleted.
          if (old?.url !== item.url) {
            const quoted = await getItem(parent, { id: quotedId }, ctx)
            if (!canQuote(quoted)) throw new GqlInputError('that post or comment can\'t be quoted')
          }
        }
      }
      await validateSchema(linkSchema, item, { models, me })

      if (id) {
        if (keepLegacyUrl) delete item.url
        return await updateItem(parent, { id, ...item }, ctx)
      } else {
        return await createItem(parent, item, ctx)
      }
    },
    upsertDiscussion: async (parent, { id, amaId, ...item }, ctx) => {
      const { me, models } = ctx
      await validateSchema(discussionSchema, item, { models, me })
      if (amaId != null) {
        if (id) throw new GqlInputError('a post can only become an AMA post when it is created')
        if (me?.apiKey) throw new GqlInputError('AMA posts can\'t be made with an API key')
        item.amaId = amaId
      }

      if (id) {
        return await updateItem(parent, { id, ...item }, ctx)
      } else {
        return await createItem(parent, item, ctx)
      }
    },
    upsertBounty: async (parent, { id, ...item }, ctx) => {
      const { me, models } = ctx
      await validateSchema(bountySchema, item, { models, me })

      if (id) {
        return await updateItem(parent, { id, ...item }, ctx)
      } else {
        return await createItem(parent, item, ctx)
      }
    },
    removeMoneroWall: async (parent, { id }, { me, models }) => {
      if (!me) throw new GqlAuthenticationError()
      const item = await models.item.findUnique({ where: { id: Number(id) } })
      if (!item) throw new GqlInputError('item not found')
      if (Number(item.userId) !== Number(me.id)) throw new GqlInputError('item does not belong to you')
      if (item.moneroWallEnabledAt == null) throw new GqlInputError('this post has no monerowall')
      if (item.moneroWallRemovedAt != null) throw new GqlInputError('the monerowall was already removed')
      // Removing the whole wall opens the discussion with it (moneroWallEnabled
      // is the superset gate). Comment docs were skipped from the search index
      // while the discussion was walled — enqueue their re-index (same job the
      // index_item trigger enqueues) so they become searchable again.
      const reindexSubtree = moneroWallCommentsEnabled(item)
        ? [models.$executeRaw`
            INSERT INTO pgboss.job (name, data)
            SELECT 'indexItem', jsonb_build_object('id', i.id)
            FROM "Item" i WHERE i."rootId" = ${item.id}`]
        : []
      const [updated] = await models.$transaction([
        models.item.update({
          where: { id: item.id },
          data: { moneroWallRemovedAt: new Date() }
        }),
        ...reindexSubtree
      ])
      return updated
    },
    // One-way lift of the discussion wall only: the post body stays walled.
    // Mirrors removeMoneroWall (author-only, no edit-window gate, permanent).
    openMoneroWallComments: async (parent, { id }, { me, models }) => {
      if (!me) throw new GqlAuthenticationError()
      const item = await models.item.findUnique({ where: { id: Number(id) } })
      if (!item) throw new GqlInputError('item not found')
      if (Number(item.userId) !== Number(me.id)) throw new GqlInputError('item does not belong to you')
      if (item.moneroWallEnabledAt == null) throw new GqlInputError('this post has no monerowall')
      if (!moneroWallCommentsEnabled(item)) throw new GqlInputError('the discussion is not walled')
      // Lifted comments re-enter the search index (their docs were skipped
      // while walled) — same enqueue the index_item trigger pattern uses.
      const [updated] = await models.$transaction([
        models.item.update({
          where: { id: item.id },
          data: { moneroWallCommentsRemovedAt: new Date() }
        }),
        models.$executeRaw`
          INSERT INTO pgboss.job (name, data)
          SELECT 'indexItem', jsonb_build_object('id', i.id)
          FROM "Item" i WHERE i."rootId" = ${item.id}`
      ])
      return updated
    },
    rateMoneroWallPost: async (parent, { itemId, stars }, { me, models, moneroWallLoader }) => {
      if (!me) throw new GqlAuthenticationError()
      if (!Number.isInteger(stars) || stars < 1 || stars > 3) throw new GqlInputError('rating must be 1, 2 or 3 stars')
      const item = await models.item.findUnique({
        where: { id: Number(itemId) },
        select: { id: true, userId: true, moneroWallPricePiconeros: true, moneroWallEnabledAt: true }
      })
      if (!item) throw new GqlInputError('item not found')
      if (Number(item.userId) === Number(me.id)) throw new GqlInputError('you cannot rate your own post')
      if (item.moneroWallEnabledAt == null) throw new GqlInputError('this post has no monerowall')
      if (item.moneroWallPricePiconeros == null) throw new GqlInputError('only posts with an individual unlock threshold can be rated')
      const { myRateablePiconeros } = await moneroWallLoader.load({ id: item.id, enabledAt: item.moneroWallEnabledAt })
      if (BigInt(myRateablePiconeros ?? 0n) < BigInt(item.moneroWallPricePiconeros)) {
        throw new GqlInputError('unlock this post before rating it')
      }
      try {
        await models.moneroWallRating.create({ data: { itemId: item.id, userId: Number(me.id), stars } })
      } catch (e) {
        if (e?.code === 'P2002') throw new GqlInputError('already rated — ratings are permanent')
        throw e
      }
      return await models.item.findUnique({ where: { id: item.id } })
    },
    upsertPoll: async (parent, { id, ...item }, ctx) => {
      const { me, models } = ctx
      const numExistingChoices = id
        ? await models.pollOption.count({
          where: {
            itemId: Number(id)
          }
        })
        : 0

      await validateSchema(pollSchema, item, { models, me, numExistingChoices })

      if (id) {
        return await updateItem(parent, { id, ...item }, ctx)
      } else {
        item.pollCost = item.pollCost || POLL_COST
        return await createItem(parent, item, ctx)
      }
    },
    upsertJob: async (parent, { id, ...item }, ctx) => {
      const { me, models } = ctx
      if (!me) {
        throw new GqlAuthenticationError()
      }

      if (!item.subNames?.includes('jobs')) {
        throw new GqlInputError('jobs can only be posted in the jobs turf')
      }

      item.location = item.location?.toLowerCase() === 'remote' ? undefined : item.location
      if (item.url && !string().email().isValidSync(item.url)) {
        const withProtocol = ensureProtocol(item.url)
        const canonicalUrl = canonicalizeItemUrl(withProtocol)
        if (canonicalUrl !== withProtocol) item.url = canonicalUrl
      }
      await validateSchema(jobSchema, item, { models })
      if (item.logo !== undefined) {
        // null clears the logo (no validation lookup); only a non-null id is
        // bound to the caller's avatar upload
        if (item.logo != null) {
          await assertOwnedAvatarUpload(item.logo, { models, me })
        }
        item.uploadId = item.logo
        delete item.logo
      }

      if (id) {
        return await updateItem(parent, { id, ...item }, ctx)
      } else {
        return await createItem(parent, item, ctx)
      }
    },
    upsertComment: async (parent, { id, ...item }, ctx) => {
      await validateSchema(commentSchema, item)

      if (id) {
        return await updateItem(parent, { id, ...item }, ctx)
      } else {
        return await createItem(parent, item, ctx)
      }
    },
    updateNoteId: async (parent, { id, noteId }, { me, models }) => {
      if (!me) {
        throw new GqlAuthenticationError()
      }
      assertApiKeyNotPermitted({ me })
      if (!isAuthProviderEnabled('nostr')) {
        throw new GqlInputError('nostr is not enabled')
      }
      if (!id) {
        throw new GqlInputError('id required')
      }
      const itemId = Number(id)
      if (!Number.isInteger(itemId) || itemId <= 0) {
        throw new GqlInputError('invalid id')
      }
      const validated = validateNoteId(noteId)
      if (!validated) {
        throw new GqlInputError('invalid nostr note id')
      }

      const item = await models.item.findUnique({
        where: { id: itemId },
        select: { id: true, userId: true, parentId: true, bio: true, deletedAt: true, subNames: true }
      })
      if (!item || Number(item.userId) !== Number(me.id)) {
        throw new GqlInputError('item not found')
      }
      if (item.parentId || item.bio || item.deletedAt || isJob(item)) {
        throw new GqlInputError('cannot link a nostr note to this item')
      }

      try {
        await models.item.update({
          where: { id: itemId, userId: Number(me.id) },
          data: { noteId: validated.noteId }
        })
      } catch (error) {
        if (error.code === 'P2002') {
          throw new GqlInputError('this nostr note is already linked to another post')
        }
        if (error.code === 'P2025') {
          throw new GqlInputError('item not found')
        }
        throw error
      }

      return { id, noteId: validated.noteId }
    },
    pollVote: async (parent, { id, sendProtocolId }, { me, models }) => {
      if (!me) {
        throw new GqlAuthenticationError()
      }

      return await pay('POLL_VOTE', { id }, { me, models, sendProtocolId })
    },
    act: async (parent, { id, piconeros, act = 'TIP' }, { me, models, headers }) => {
      assertApiKeyNotPermitted({ me })
      await validateSchema(actSchema, { piconeros: Number(piconeros), act })
      await assertGofacYourself({ models, headers })

      // StasherNews: tips are ObservedTip-based (the webhook + payment-ID flow in
      // the initiateTip mutation), NOT PayIn-based. `act` is typed `: PayIn!` (the
      // legacy SN zap path) and the frontend ACT_MUTATION spreads PayInFields, so it
      // cannot carry a TipInitiation. The tip button must call initiateTip directly;
      // act(TIP) redirects there with an actionable error. Downvotes (DONT_LIKE_THIS)
      // are a DOWNVOTE PayIn that returns a monero: URI to the rewards wallet; the
      // `piconeros` arg carries the piconeros amount for downvotes.
      if (act === 'TIP') {
        throw new GqlInputError('use the initiateTip mutation to tip (webhook + payment-ID flow)')
      }
      if (act === 'DONT_LIKE_THIS') {
        if (!me) {
          throw new GqlAuthenticationError()
        }
        return await pay('DOWNVOTE', { id: Number(id), piconeros }, { me })
      }
      if (act === 'BOOST') {
        if (!me) {
          throw new GqlAuthenticationError()
        }
        return await pay('BOOST', { id: Number(id), piconeros }, { me })
      }
      throw new GqlInputError(`unsupported act ${act}`)
    },
    // Thin wrapper: injects this module's path-aware META reader (getItem) so
    // the mutation response carries the same shape as the item(id) query,
    // including the ltree path, without a circular import into boost-credit.
    useBoostCredit: (parent, args, ctx) => redeemBoostCredit(parent, args, { ...ctx, readItem: getItem }),
    updateCommentsViewAt: async (parent, { id, meCommentsViewedAt }, { me, models }) => {
      if (!me) {
        throw new GqlAuthenticationError()
      }

      const result = await models.commentsViewAt.upsert({
        where: {
          userId_itemId: { userId: Number(me.id), itemId: Number(id) }
        },
        update: { lastViewedAt: new Date(meCommentsViewedAt) },
        create: { userId: Number(me.id), itemId: Number(id), lastViewedAt: new Date(meCommentsViewedAt) }
      })

      return result.lastViewedAt
    },

    // Deferred reference: repostItem is declared below this map (const bindings
    // are in the temporal dead zone at map-construction time), so resolve it at
    // request time. A missing entry here makes Apollo's default resolver return
    // null for the non-nullable Mutation.repostItem field.
    repostItem: (...args) => repostItem(...args)
  },

  Item: {
    excerpt: excerptResolver,
    quotedItem: async (item, args, { quotedItemLoader }) => {
      const id = quotedItemId(item)
      if (!id || !quotedItemLoader) return null
      return await quotedItemLoader.load(id)
    },
    nquotes: async (item, args, ctx) => {
      const { query, values } = await quotesQuery(ctx, {
        select: 'SELECT count(*)::INTEGER AS count',
        params: [quoteUrl(item.id)]
      })
      const [{ count }] = await ctx.models.$queryRawUnsafe(query, ...values)
      return count
    },
    creatorReward: async (item, args, { creatorRewardLoader }) => {
      if (item.parentId != null || !creatorRewardLoader) return null
      return await creatorRewardLoader.load(Number(item.id))
    },
    text: async (item, args, ctx) => {
      if (item.parentId != null) {
        // Monerowall-covered discussion: a locked viewer gets no comment text
        // on any surface (profiles, /recent, notifications, direct queries).
        const rootView = await rootWallStateFor(item, ctx)
        if (rootView?.locked) return null
      }
      if (!moneroWallEnabled(item)) return moneroWallFullText(item)
      const { me } = ctx
      const view = await moneroWallStateFor(item, ctx)
      // the author needs the raw text (marker included) to keep editing the wall
      if (!view.locked && Number(item.userId) === Number(me?.id)) return item.text
      if (!view.locked) return stripMoneroWallMarker(item.text)
      return splitMoneroWallText(item.text).teaserText
    },
    moneroWall: async (item, args, ctx) => await moneroWallStateFor(item, ctx),
    // True when this item is a comment whose thread root walls the discussion
    // and the viewer is locked — drives the "[walled]" placeholder wherever a
    // comment shell still renders (profiles, /recent, notifications).
    commentWalled: async (item, args, ctx) => {
      if (item.parentId == null) return false
      const rootView = await rootWallStateFor(item, ctx)
      return rootView?.locked === true
    },
    // imgproxyUrls is content-bearing — the worker
    // derives signed derivative URLs from the FULL stored text, below the wall
    // included, and signed imgproxy URLs are bearer URLs (possession = fetch).
    // Locked viewers get only entries the teaser references as a whole-token
    // URL — the same exact-key lookup the client's MediaNode transform does by
    // decoded src — so a teaser URL that merely CONTAINS a below-wall URL as a
    // substring (/uploads/202 inside /uploads/2023) cannot leak that key
    // (teaserContainsUrl; it only retains a below-wall key whose URL the
    // author published verbatim in the public teaser.) The public link's own
    // derivatives are body-independent (the wall gates the body, not the
    // post's link) and stay. Entitled viewers, authors, publicly unlocked
    // posts, and never-walled items get the raw map. The html/lexicalState
    // resolvers read item.imgproxyUrls off the row directly, so server-side
    // rendering of the teaser is unaffected by this filter.
    imgproxyUrls: async (item, args, ctx) => {
      if (item.deletedAt != null) return null
      if (item.imgproxyUrls == null) return item.imgproxyUrls
      if (item.parentId != null) {
        // Signed imgproxy URLs are bearer URLs —
        // possession = fetch. A locked viewer gets no derivatives for a
        // walled-discussion comment (the worker derives them from the FULL
        // comment text).
        const rootView = await rootWallStateFor(item, ctx)
        if (rootView?.locked) return {}
      }
      if (!moneroWallEnabled(item)) return item.imgproxyUrls
      const view = await moneroWallStateFor(item, ctx)
      // a null view here would mean a contract change upstream — filter (fail
      // closed) rather than serve the raw map
      if (view && !view.locked) return item.imgproxyUrls
      const { teaserText } = splitMoneroWallText(item.text)
      const filtered = {}
      for (const [url, entry] of Object.entries(item.imgproxyUrls)) {
        if (teaserContainsUrl(teaserText, url)) filtered[url] = entry
      }
      if (item.url && item.imgproxyUrls[item.url]) filtered[item.url] = item.imgproxyUrls[item.url]
      return filtered
    },
    // xPreview carries tweet text and signed image derivatives selected from
    // the FULL stored text (below the wall included). A locked viewer may only
    // see a preview proven to come from the public main URL or the public
    // teaser; old rows written without provenance fail closed unless they
    // match the validated main URL. One DataLoader load per walled item.
    xPreview: async (item, args, ctx) => {
      if (item.deletedAt != null) return null
      const preview = item.xPreview
      if (!preview) return preview
      if (item.parentId != null) {
        // same standard as imgproxyUrls: a locked viewer gets no preview
        // derived from a walled-discussion comment's body (tweet text and
        // signed image derivatives are content)
        const rootView = await rootWallStateFor(item, ctx)
        if (rootView?.locked) return null
      }
      if (!moneroWallEnabled(item)) return preview
      const view = await moneroWallStateFor(item, ctx)
      if (view && !view.locked) return preview
      const fromPublicMain = canonicalXStatus(item.url)?.statusUrl === preview.statusUrl
      // publicSource is stamped by the worker against the teaser as split when
      // that job ran; the gate also checks the link against the teaser as split
      // now, so it never depends on the stored flag alone.
      const fromPublicTeaser = preview.publicSource === true &&
        canonicalXStatus(preview.sourceUrl)?.statusUrl === preview.statusUrl &&
        teaserContainsUrl(splitMoneroWallText(item.text).teaserText, preview.sourceUrl)
      return fromPublicMain || fromPublicTeaser ? preview : null
    },
    moneroWallRating: async (item, args, ctx) => await ctx.moneroWallRatingLoader.load(Number(item.id)),
    payIn: async (item, args, { models }) => {
      if (typeof item.payIn !== 'undefined') {
        return item.payIn
      }

      // TODO: very inefficient on a relative basis, so if need be we can:
      // 1. denormalize payInId that created the item to it
      // 2. add this to the getItemMeta query (done)
      const payIn = await models.payIn.findFirst({
        where: {
          itemPayIn: {
            itemId: item.id
          },
          payInType: 'ITEM_CREATE',
          successorId: null
        }
      })
      return payIn
    },
    // Cumulative on-chain piconeros observed for this item's posting-fee
    // PayIn — FeeObservation rows on platform-routed legs, ObservedSubFee
    // receipts on owner-routed legs (fee: webhook), summed across both. 0n
    // when no fee PayIn exists (free posts) — drives the client's
    // underpayment hint.
    feeReceivedPiconeros: async (item, args, { models }) => {
      if (!item.feePayInId) return 0n
      if (typeof item.feeReceivedPiconeros !== 'undefined') return item.feeReceivedPiconeros
      return await feeReceivedPiconerosForPayIn(models, item.feePayInId)
    },
    // StasherNews top-up URI for a PENDING_FEE item: re-quotes only the REMAINDER
    // after a partial fee (mirrors territoryReentryFunding), so the pending-fee
    // modal's QR + copyable amount show what the user still owes instead of the
    // full original fee. Null for non-fee items and before any fee PayIn exists.
    // The stored URI is never rewritten, so the observer gate keeps gating on the
    // full amount.
    feeTopUpUri: async (item, args, { models, me }) => {
      if (me?.id !== item.userId) return null
      const funding = await itemFeeReentryFunding(models, item)
      return funding?.moneroUri ?? null
    },
    piconeros: async (item, args, { models, me }) => {
      if (me?.id === item.userId) {
        return item.piconeros
      }
      return BigInt(item.piconeros) + BigInt(item.mePendingMsats || 0) + BigInt(item.mePendingMcredits || 0)
    },
    downPiconeros: async (item, args, { models, me }) => {
      if (me?.id === item.userId) {
        return item.downPiconeros
      }
      return BigInt(item.downPiconeros) + BigInt(item.mePendingDontLikeMsats || 0)
    },
    commentDownPiconeros: async (item, args, { models }) => {
      return item.commentDownPiconeros
    },
    boost: async (item, args, { models, me }) => {
      if (me?.id !== item.userId) {
        return item.boost
      }
      return BigInt(item.boost) + BigInt(item.mePendingBoostMsats || 0)
    },
    credits: async (item, args, { models, me }) => {
      if (me?.id === item.userId) {
        return Number(item.credits ?? 0n)
      }
      return Number(item.credits) + Number(item.mePendingMcredits || 0)
    },
    commentPiconeros: async (item, args, { models }) => {
      return item.commentPiconeros
    },
    commentCredits: async (item, args, { models }) => {
      return Number(item.commentCredits ?? 0n)
    },
    bountyPaidTo: (item) => item.bountyPaidTo,
    commentCost: async (item) => item.commentCost || 0,
    commentBoost: async (item) => item.commentBoost || 0,
    isJob: async (item, args, { models }) => {
      return item.subNames?.includes('jobs') ?? false
    },
    sub: async (item, args, { models, subLoader }) => {
      if (!item.subNames?.length && !item.root?.subNames?.length) {
        return null
      }
      return item.subs?.[0] || item.root?.subs?.[0] ||
        await subLoader.load(item.subNames?.[0] ?? item.root?.subNames?.[0])
    },
    subName: async (item, args, { models }) => {
      return item.subNames?.[0]
    },
    subs: async (item, args, { models }) => {
      if (!item.subNames?.length && !item.root) {
        return null
      }

      if (item.subs) {
        return item.subs
      }

      return await models.sub.findMany({ where: { name: { in: item.subNames || item.root?.subNames } } })
    },
    position: async (item, args, { models }) => {
      if (!item.pinId) {
        return null
      }

      const pin = await models.pin.findUnique({ where: { id: item.pinId } })
      if (!pin) {
        return null
      }

      return pin.position
    },
    turfPins: async (item, args, { models }) => {
      // attached by itemQueryWithMeta; fall back to the DB for callers that
      // hand over raw rows (worker jobs, service calls). A client without raw
      // query capability cannot load pins — treated as none.
      if (Array.isArray(item.turfPins)) return item.turfPins
      if (!item.id || item.parentId || item.bio || item.deletedAt) return []
      if (typeof models?.$queryRaw !== 'function') return []
      return await readTurfPins(models, item.id)
    },
    prior: async (item, args, { models }) => {
      if (!item.pinId) {
        return null
      }

      const prior = await models.item.findFirst({
        where: {
          pinId: item.pinId,
          createdAt: {
            lt: item.createdAt
          }
        },
        orderBy: {
          createdAt: 'desc'
        }
      })

      if (!prior) {
        return null
      }

      return prior.id
    },
    poll: async (item, args, { models, me }) => {
      if (!item.pollCost) {
        return null
      }

      // votes that are paid for have a null payInId
      const options = await models.$queryRaw`
        SELECT "PollOption".id, option, count("PollVote".id) FILTER (WHERE "PollVote"."payInId" IS NULL)::INTEGER as count
        FROM "PollOption"
        LEFT JOIN "PollVote" on "PollVote"."pollOptionId" = "PollOption".id
        WHERE "PollOption"."itemId" = ${item.id}
        GROUP BY "PollOption".id
        ORDER BY "PollOption".id ASC
      `

      const poll = {}
      if (me) {
        const meVoted = await models.payIn.findFirst({
          where: {
            userId: me.id,
            payInType: 'POLL_VOTE',
            payInState: 'PAID',
            itemPayIn: {
              itemId: item.id
            }
          }
        })
        poll.meVoted = !!meVoted
      } else {
        poll.meVoted = false
      }

      poll.randPollOptions = item?.randPollOptions
      poll.options = poll.randPollOptions ? shuffleArray(options) : options
      poll.count = options.reduce((t, o) => t + o.count, 0)

      return poll
    },
    user: async (item, args, { models }) => {
      if (item.user) {
        return item.user
      }
      return await models.user.findUnique({ where: { id: item.userId } })
    },
    comments: async (item, { sort, cursor, filter }, ctx) => {
      const { me } = ctx
      // Monerowall-covered discussion: a locked viewer gets no comment list —
      // before the pre-populated shortcut so even SSR-fetched trees are gated.
      const gate = await threadCommentsGate(item, ctx)
      if (gate?.locked) {
        return {
          comments: [],
          cursor: null
        }
      }
      if (typeof item.comments !== 'undefined') {
        if (Array.isArray(item.comments)) {
          return {
            comments: item.comments,
            cursor: null
          }
        }
        return item.comments
      }

      // if we're logged in, there might be pending comments from us we want to show but weren't counted
      if (!me && item.ncomments === 0) {
        return {
          comments: [],
          cursor: null
        }
      }

      // pinned-thread default sort: legacy reply/global pins and ANY turf pin
      // (never the viewer's current turf URL) both default to 'new'
      let pinnedForSort = Boolean(item.pinId)
      if (!pinnedForSort && !item.parentId && !item.bio &&
        typeof ctx.models?.$queryRaw === 'function') {
        const turfPins = Array.isArray(item.turfPins) ? item.turfPins : await readTurfPins(ctx.models, item.id)
        pinnedForSort = turfPins.length > 0
      }

      // an AMA thread can list only its unanswered questions
      let unansweredHostIds
      if (filter === 'UNANSWERED' && item.parentId == null) {
        unansweredHostIds = (await amaForThread(ctx, item))?.hostIds
      }

      return await resolveItemComments(item, sort || defaultCommentSort(pinnedForSort, item.bioId, item.createdAt), cursor, { ...ctx, itemQueryWithMeta, payInJoinFilter, activeOrMine, select: SELECT, unansweredHostIds })
    },
    freedFreebie: async (item) => {
      return item.weightedVotes - item.weightedDownVotes > 0
    },
    freebie: isFreebieItem,
    netInvestment: async (item) => {
      // Maintained by the item_net_investment trigger
      return BigInt(item.netInvestment ?? 0)
    },
    mePiconeros: async (item, args, { me, models }) => {
      if (!me) return 0n
      if (typeof item.meMsats !== 'undefined' && typeof item.meMcredits !== 'undefined') {
        return BigInt(item.meMsats) + BigInt(item.meMcredits)
      }

      // StasherNews: tips are ObservedTip-based and never create TIP PayIns;
      // the viewer's per-item tip total lives in ItemUserAgg (maintained by
      // applyTipDetected at DETECTED, mirroring the Item.piconeros bump).
      const agg = await models.itemUserAgg.findUnique({
        where: { itemId_userId: { itemId: Number(item.id), userId: Number(me.id) } }
      })
      return agg?.tipPiconeros ?? 0n
    },
    meCredits: async (item, args, { me, models }) => {
      if (!me) return 0
      if (typeof item.meMcredits !== 'undefined') {
        return Number(item.meMcredits ?? 0n)
      }

      // credits were removed with the custodial strip
      return 0
    },
    meDontLikePiconeros: async (item, args, { me, models }) => {
      if (!me) return 0n
      if (typeof item.meDontLikeMsats !== 'undefined') {
        return BigInt(item.meDontLikeMsats ?? 0n)
      }

      // StasherNews: DOWNVOTE PayIns are born PAID with piconeros=0n (the real
      // amount is in ObservedDownvote), so the viewer's per-item downvote total
      // lives in ItemUserAgg (maintained by applyDownvotePenalty).
      const agg = await models.itemUserAgg.findUnique({
        where: { itemId_userId: { itemId: Number(item.id), userId: Number(me.id) } }
      })
      return agg?.downvotePiconeros ?? 0n
    },
    meBookmark: async (item, args, { me, models }) => {
      if (!me) return false
      if (typeof item.meBookmark !== 'undefined') return item.meBookmark

      const bookmark = await models.bookmark.findUnique({
        where: {
          userId_itemId: {
            itemId: Number(item.id),
            userId: me.id
          }
        }
      })

      return !!bookmark
    },
    meSubscription: async (item, args, { me, models }) => {
      if (!me) return false
      if (typeof item.meSubscription !== 'undefined') return item.meSubscription

      const subscription = await models.threadSubscription.findUnique({
        where: {
          userId_itemId: {
            itemId: Number(item.id),
            userId: me.id
          }
        }
      })

      return !!subscription
    },
    rel: async (item, args, { me, models }) => {
      // Use netInvestment for nofollow decision (items with low investment get nofollow)
      const netInvestment = item.netInvestment ?? 0
      return netInvestment < NOFOLLOW_LIMIT ? UNKNOWN_LINK_REL : 'noopener noreferrer'
    },
    mine: async (item, args, { me, models }) => {
      return me?.id === item.userId
    },
    root: async (item, args, { models, me }) => {
      if (!item.rootId) {
        return null
      }
      // No preloaded fast path: item.root is a caller-supplied relation that may
      // have been loaded without this gate, and every read must go through it.
      // The deleted branch is the read-only tombstone predicate; the author and
      // live branches keep the fee/bounty gate.
      const [root] = await itemQueryWithMeta({
        me,
        models,
        query: `
          ${SELECT}
          FROM "Item"
          ${whereClause(
            '"Item".id = $1', authorOrLiveOrDeleted(me))}`
      }, Number(item.rootId))

      return deletedItemProjection(root, me)
    },
    parent: async (item, args, { models, me }) => {
      if (!item.parentId) {
        return null
      }
      // Read-only tombstone predicate: a deleted row is blanked to its
      // tombstone strings, and hiding it behind the fee gate would make a
      // planted reply under a since-deleted unpaid parent unreadable. The
      // public projection covers the columns deletion does NOT blank (the job
      // fields and any legacy content), so a non-author reads a tombstone.
      return deletedItemProjection(
        await models.item.findFirst({ where: { id: item.parentId, ...authorOrLiveOrDeletedWhere(me) } }),
        me)
    },
    parentOtsHash: async (item, args, { models, me }) => {
      if (!item.parentId) {
        return null
      }
      // ?. — a hard-missing parent row must not 500 the ots page / preimage
      // endpoint; a hashless parent yields null (standalone-stamped replies
      // recompute exactly this preimage). Use the same visibility gate as the
      // parent field (deleted tombstones admitted): the hash is part of the
      // reply's canonical preimage, but a fee-hidden live parent must not
      // expose it to strangers.
      const parent = await models.item.findFirst({
        where: { id: item.parentId, ...authorOrLiveOrDeletedWhere(me) }
      })
      return parent?.otsHash ?? null
    },
    deleteScheduledAt: async (item, args, { me, models }) => {
      const meId = me?.id ?? USER_ID.anon
      if (meId !== item.userId) {
        // Only query for deleteScheduledAt for your own items to keep DB queries minimized
        return null
      }
      const deleteJobs = await models.$queryRaw`
        SELECT startafter
        FROM pgboss.job
        WHERE name = 'deleteItem' AND data->>'id' = ${item.id}::TEXT
        AND state = 'created'`
      return deleteJobs[0]?.startafter ?? null
    },
    reminderScheduledAt: async (item, args, { me, models }) => {
      const meId = me?.id ?? USER_ID.anon
      if (meId !== item.userId || meId === USER_ID.anon) {
        // don't show reminders on an item if it isn't yours
        // don't support reminders for ANON
        return null
      }
      const reminderJobs = await models.$queryRaw`
        SELECT startafter
        FROM pgboss.job
        WHERE name = 'reminder'
        AND data->>'itemId' = ${item.id}::TEXT
        AND data->>'userId' = ${meId}::TEXT
        AND state = 'created'`
      return reminderJobs[0]?.startafter ?? null
    },
    lexicalState: async (item, args, ctx) => {
      if (!item.text) return null
      const text = await moneroWallRenderText(item, ctx)
      if (text == null) return null
      return ctx.lexicalStateLoader.load({
        text,
        context: {
          imgproxyUrls: item.imgproxyUrls,
          rel: item.rel,
          userId: item.userId,
          parentId: item.parentId,
          netInvestment: Number(item.netInvestment)
        }
      })
    },
    html: async (item, args, ctx) => {
      if (!item.text) return null
      try {
        const text = await moneroWallRenderText(item, ctx)
        if (text == null) return null
        const lexicalState = await ctx.lexicalStateLoader.load({
          text,
          context: {
            imgproxyUrls: item.imgproxyUrls,
            rel: item.rel,
            userId: item.userId,
            parentId: item.parentId,
            netInvestment: Number(item.netInvestment)
          }
        })
        if (!lexicalState) return null
        return lexicalHTMLGenerator(lexicalState, { readerXLinks: true })
      } catch (error) {
        console.error('error generating HTML from Lexical State:', error)
        return null
      }
    }
  }
}

export const updateItem = async (parent, { hash, hmac, sendProtocolId, ...item }, { me, models }) => {
  // update iff this item belongs to me
  const old = await models.item.findUnique({
    where: { id: Number(item.id) },
    include: {
      itemPayIns: {
        where: {
          payIn: {
            payInType: 'ITEM_CREATE',
            payInState: 'PAID'
          }
        },
        include: {
          payIn: true
        }
      }
    }
  })

  if (old.deletedAt) {
    throw new GqlInputError('item is deleted')
  }

  assertNotAnonPlaceholder(me)
  const meId = Number(me?.id ?? USER_ID.anon)

  // author can edit their own item (except anon)
  const authorEdit = !!me && Number(old.userId) === meId
  // admins can edit special items
  const adminEdit = ADMIN_ITEMS.includes(old.id) && SN_ADMIN_IDS.includes(meId)
  // anybody can edit with valid hash+hmac
  const hmacEdit = false
  const payIn = old.itemPayIns[0]?.payIn
  // ownership permission check
  const ownerEdit = authorEdit || adminEdit || hmacEdit
  if (!ownerEdit) {
    throw new GqlInputError('item does not belong to you')
  }

  assertItemUpdateAllowance({ userId: meId, isBio: !!old.bio })

  // Turf repost (2026-09-24): content edits can never change turfs — adding a
  // turf is a paid, always-available repost (repostItem), so the only
  // turf-addition path adds exactly one turf per call and every fee stays a
  // single payment to a single destination.
  if (item.subNames != null) {
    const next = [...item.subNames].sort()
    const prev = [...(old.subNames ?? [])].sort()
    if (next.length !== prev.length || next.some((name, i) => name !== prev[i])) {
      throw new GqlInputError('territories can only be changed with the repost action')
    }
  }

  // Forms send explicit null wall vars from initial values; null-null on
  // update means "untouched" (removal goes through removeMoneroWall only).
  if (item.moneroWallPricePiconeros == null && item.moneroWallThresholdPiconeros == null) {
    delete item.moneroWallPricePiconeros
    delete item.moneroWallThresholdPiconeros
  }
  // The discussion-wall flag is create-time only — never movable via edit
  // (opening it goes through openMoneroWallComments, one-way).
  delete item.moneroWallCoversComments
  delete item.moneroWallEnabledAt // clients can never move the window; create stamps it once
  // the issued official AMA this is the thread of: always a discussion, never
  // a Monero wall, and editable until the AMA ends
  const ama = await issuedAmaOfThread(models, old)
  if (ama && (item.url || item.options?.length || item.pollCost != null || item.bountyPiconeros != null)) {
    throw new GqlInputError('an AMA post must be a discussion')
  }
  if ((item.moneroWallPricePiconeros != null || item.moneroWallThresholdPiconeros != null) && ama) {
    throw new GqlInputError('an AMA post can\'t have a Monero wall')
  }
  await assertMoneroWallWrite({ models, me, item, old })

  // A bounty's amount is escrow-backed: once funding has been initiated
  // (PENDING_FUNDING) or completed (FUNDED onward), changing bountyPiconeros
  // desyncs the escrow — the funding quote/URI was minted on the old amount, so
  // a payer who sends that quoted total gets a fee and booked bounty computed
  // on the NEW declared amount, dispositions would exceed the held balance (the
  // signer would skip forever) or edits downward would strand dust. Freeze the
  // amount from the moment funding is in progress; an author who mis-entered
  // the amount can delete and recreate the bounty (deleteItemByAuthor is
  // unaffected by this gate).
  if (item.bountyPiconeros != null &&
      old.bountyStatus !== 'UNFUNDED' &&
      BigInt(item.bountyPiconeros) !== BigInt(old.bountyPiconeros)) {
    throw new GqlInputError('the bounty amount cannot be changed once funding is in progress or complete')
  }

  const user = await models.user.findUnique({ where: { id: meId } })

  // edits are only allowed for own items within 10 minutes (an official AMA's
  // thread until the AMA ends)
  // but forever if an admin is editing an "admin item", it's their bio or a job
  const myBio = user.bioId === old.id
  const settings = await getSiteSettings(models)
  const timer = Date.now() < itemEditDeadline({ ...old, payIn, ama }, settings.itemEditSeconds).getTime()
  const canEdit = payIn?.payInState !== 'PAID' || (timer && ownerEdit) || adminEdit || myBio || isJob(old)
  if (!canEdit) {
    throw new GqlInputError('item can no longer be edited')
  }

  if (item.url && !isJob(item)) {
    item.url = ensureProtocol(item.url)
    item.url = canonicalizeItemUrl(item.url)
    item.url = removeTracking(item.url)
  } else if (item.url && !string().email().isValidSync(item.url)) {
    item.url = ensureProtocol(item.url)
    item.url = canonicalizeItemUrl(item.url)
  }

  if (old.bio) {
    // prevent editing a bio like a regular item and enforce the bio text cap
    const { text: bioText } = await validateSchema(bioSchema, { text: item.text })
    item = { id: Number(item.id), text: bioText, title: `@${user.name}'s bio` }
  } else if (old.parentId) {
    // prevent editing a comment like a post
    item = { id: Number(item.id), text: item.text }
  }
  // note for the future: could also check MediaNodes directly via Lexical
  if (item.text) item.text = canonicalizeItemText(item.text)
  item.uploadIds = [...new Set([...uploadIdsFromText(item.text), ...uploadIdsFromText(item.url)])]

  // never change author of item
  item.userId = old.userId

  return await pay('ITEM_UPDATE', item, { models, me, sendProtocolId })
}

export const repostItem = async (parent, { id, subName }, { me, models }) => {
  if (!me) {
    throw new GqlAuthenticationError()
  }

  const old = await models.item.findUnique({ where: { id: Number(id) } })
  if (!old || old.deletedAt) {
    throw new GqlInputError('item not found')
  }
  if (Number(old.userId) !== Number(me.id)) {
    throw new GqlInputError('item does not belong to you')
  }
  if (old.parentId) {
    throw new GqlInputError('comments cannot be reposted')
  }
  if (old.bio) {
    throw new GqlInputError('bios cannot be reposted')
  }
  const postType = itemPostType(old)
  if (postType === 'JOB') {
    throw new GqlInputError('jobs cannot be reposted')
  }

  const current = old.subNames ?? []
  // Citext comparison: Item.subNames is case-insensitive, so a case-variant
  // repost of an existing turf must be rejected before pay() — otherwise a
  // duplicate turf row is created and a fee charged for a no-op.
  if (current.some(name => String(name).toLowerCase() === subName.toLowerCase())) {
    throw new GqlInputError('item is already in this territory')
  }
  const settings = await getSiteSettings(models)
  if (current.length >= settings.maxItemTurfs) {
    throw new GqlInputError(`items can be in at most ${settings.maxItemTurfs} territories`)
  }

  await validateSchema(repostSchema(postType, { models, me }), { subNames: [subName] }, { models, me })

  // No ITEM_EDIT_SECONDS gate: reposting changes distribution, never content,
  // so it stays available for the item's lifetime (unlike content edits).
  // The ITEM_UPDATE engine defers the addition until the fee is observed and
  // routes it owner-direct when exactly one non-owned turf is added.
  return await pay('ITEM_UPDATE', { id: Number(id), userId: old.userId, subNames: [...current, subName] }, { models, me })
}

// Validate a create/update wall write. Throws GqlInputError on violation.
// Walls are create-time only and removal is one-way (2026-09-21 amendment):
// update calls may only tweak X/T on an existing active unfrozen wall;
// enabling at edit, re-adding after removal, and nulling both settings are
// rejected here or in moneroWallUpdateError.
export async function assertMoneroWallWrite ({ models, me, item, old }) {
  const hasNew = item.moneroWallPricePiconeros !== undefined || item.moneroWallThresholdPiconeros !== undefined ||
    item.moneroWallCoversComments !== undefined
  // Judge the text that will be stored: itemCreate/itemUpdate decode signed
  // imgproxy URLs before persisting, and the marker-less teaser counts
  // characters of the stored form.
  const text = canonicalizeItemText(item.text) ?? old?.text

  if (!hasNew) {
    // No wall args: on a post without an active wall the [monerowall] marker
    // must not appear in the text either (marker requires a wall).
    if (!moneroWallEnabled(old) && splitMoneroWallText(text ?? '').hasMarker) {
      throw new GqlInputError('the [monerowall] marker requires a monerowall')
    }
    return
  }

  const config = await models.platformFeeConfig.findUnique({ where: { id: 1 } })
  if (!config) throw new GqlInputError('fee config not initialized')

  // Discussion-wall flag: create-only, and only alongside a wall (it walls a
  // subset of what the wall already walls). updateItem strips the flag before
  // this check, so an old here means the update path can never move it.
  const commentsError = moneroWallCommentsConfigError({
    coversComments: item.moneroWallCoversComments,
    hasWallLeg: item.moneroWallPricePiconeros != null || item.moneroWallThresholdPiconeros != null,
    old
  })
  if (commentsError) throw new GqlInputError(commentsError)

  let frozen = false
  if (moneroWallEnabled(old) && old?.id) {
    const detected = await models.observedTip.findFirst({
      where: { postId: old.id, detectedAt: { gte: old.moneroWallEnabledAt }, state: { notIn: ['EXPIRED'] } },
      select: { id: true }
    })
    frozen = !!detected
  }

  const error = moneroWallUpdateError({
    old,
    nextPrice: item.moneroWallPricePiconeros,
    nextThreshold: item.moneroWallThresholdPiconeros,
    frozen,
    minTipPiconeros: config.minTipPiconeros,
    text
  })
  if (error) throw new GqlInputError(error)

  if (old) return // update path: wall already exists, account was checked at create
  if (item.moneroWallPricePiconeros == null && item.moneroWallThresholdPiconeros == null) return
  if (me?.id == null) throw new GqlInputError('sign up to enable a monerowall')
  const account = await models.moneroAccount.findFirst({
    where: { ownerUserId: Number(me.id), status: 'ACTIVE' },
    select: { id: true }
  })
  if (!account) throw new GqlInputError('add a Monero wallet before enabling a monerowall')
}

export const createItem = async (parent, { sendProtocolId, ...item }, { me, models, headers, moneroWallLoader }) => {
  // Turf repost (2026-09-24): creation is single-turf. Additional turfs are
  // added after the post is live via repostItem — one paid repost per turf,
  // so every posting fee stays a single payment to a single destination.
  if ((item.subNames?.length ?? 0) > 1) {
    throw new GqlInputError('posts can only be created in one territory — use the repost action to add more')
  }

  // abuse gate BEFORE any DB work or fee-subaddress reservation (audit A-3)
  await assertItemCreateAllowance({ models, me, headers })

  // Forms send explicit null wall vars from initial values; on create that
  // means "no wall" — strip them so assertMoneroWallWrite sees no wall args.
  if (item.moneroWallPricePiconeros == null && item.moneroWallThresholdPiconeros == null) {
    delete item.moneroWallPricePiconeros
    delete item.moneroWallThresholdPiconeros
  }
  // Normalize the discussion-wall flag: only an explicit true ever persists.
  if (item.moneroWallCoversComments !== true) delete item.moneroWallCoversComments

  await assertMoneroWallWrite({ models, me, item, old: null })
  if ((item.moneroWallPricePiconeros != null || item.moneroWallThresholdPiconeros != null) && item.moneroWallEnabledAt == null) {
    item.moneroWallEnabledAt = new Date()
  }

  item.userId = me ? Number(me.id) : USER_ID.anon

  if (item.url && !isJob(item)) {
    item.url = ensureProtocol(item.url)
    item.url = canonicalizeItemUrl(item.url)
    item.url = removeTracking(item.url)
  } else if (item.url && !string().email().isValidSync(item.url)) {
    item.url = ensureProtocol(item.url)
    item.url = canonicalizeItemUrl(item.url)
  }

  if (item.text) item.text = canonicalizeItemText(item.text)
  item.uploadIds = [...new Set([...uploadIdsFromText(item.text), ...uploadIdsFromText(item.url)])]

  if (item.parentId) {
    await assertCommentableParent({ models, me, parentId: item.parentId })
    // Monerowall-covered discussion (2026-10-14): participation is paid —
    // a locked viewer cannot join, keeping bots and freeloaders out.
    const threadRoot = await threadRootFor(models, item.parentId)
    await assertMoneroWallCommentAccess({ root: threadRoot, me, moneroWallLoader })
  }

  // mark item as created with API key
  item.apiKey = me?.apiKey

  return await pay('ITEM_CREATE', item, { models, me, sendProtocolId })
}

// we have to do our own query because ltree is unsupported
export const SELECT =
  `SELECT "Item".*, "Item".created_at as "createdAt", "Item".updated_at as "updatedAt",
    ltree2text("Item"."path") AS "path"`

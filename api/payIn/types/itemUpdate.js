import { BOSS_RETRY, MAX_ITEM_MENTIONS_PER_ITEM, MAX_MENTIONS_PER_ITEM, PAID_ACTION_PAYMENT_METHODS } from '@/lib/constants'
import { Prisma } from '@prisma/client'
import { GqlInputError } from '@/lib/error'
import { alert } from '@/lib/alert'
import { logWarn } from '@/lib/logger'
import { uploadFees, uploadIdsFromText, ownedAvatarUploadWhere, parseUploadId } from '../../resolvers/upload'
import { getItemMentions, withQuotedItemId, getMentions, performBotBehavior, getSubs } from '../lib/item'
import { extractMentions } from '@/lib/lexical/server/mentions'
import { canonicalizeItemText, canonicalizeItemUrl } from '@/lib/url'
import { quotedItemId } from '@/lib/item'
import { notifyItemMentions, notifyMentions } from '@/lib/webPush'
import * as MEDIA_UPLOAD from './mediaUpload'
import { getItem } from '@/api/resolvers/item'
import { subsDiff } from '@/lib/subs'
import { clearItemTurfPins, lockTurfRows } from '@/api/turf-pins'
import { moneroWallEnabled } from '@/lib/monero-wall'
import { getTempImgproxyUrls } from '../lib/upload'
import { postFloorPiconerosForSubs, postFeePiconerosForSubs } from '@/api/monero/turfFeeRouting'
import { itemFeeLeg } from './itemCreate'
import { serializePayInArgs, deserializePayInArgs } from '../lib/payInArgs'

export const anonable = true

export const paymentMethods = [
  PAID_ACTION_PAYMENT_METHODS.FEE_CREDIT,
  PAID_ACTION_PAYMENT_METHODS.REWARD_SATS,
  PAID_ACTION_PAYMENT_METHODS.PESSIMISTIC
]

export async function getInitial (models, { id, uploadIds = [], bio, subNames }, { me }) {
  const beneficiaries = []
  let uploadFeesPiconeros = 0n
  if (uploadIds.length > 0) {
    const fees = await uploadFees(uploadIds, { models, me })
    uploadFeesPiconeros = fees.totalFeesPiconeros
    beneficiaries.push(await MEDIA_UPLOAD.getInitial(models, { uploadIds, chargedUploadIds: fees.chargedUploadIds }, { me }))
    // the only reason updating an item costs anything is new uploads; refuse if
    // the item has no paid ITEM_CREATE payIn to attach the upload fee to
    if (uploadFeesPiconeros > 0n) {
      const oldWithPayIns = await models.item.findUnique({
        where: { id: parseInt(id) },
        include: { itemPayIns: { where: { payIn: { payInType: 'ITEM_CREATE', payInState: 'PAID' } }, select: { payInId: true } } }
      })
      if (oldWithPayIns.itemPayIns.length === 0) throw new Error('cannot increase item cost with unpaid invoice')
    }
  }

  // R10 + repost decision (2026-09-26): charge for turfs ADDED by this edit
  // exactly the BASE platform floor per added non-owned turf, with the owner
  // premium riding the owner-direct leg when the added set resolves to one
  // walleted owner and no upload fees are folded in (itemFeeLeg owns
  // that decision). Reposts are EXEMPT from the anti-spam escalation: the
  // post already paid it at creation, and item_spam would count the post
  // being reposted itself (>= 1.5x the picker's quote in the common fresh
  // case). The itemCreate posting-fee path keeps its escalation. Additions
  // only: removals and owned-turf additions are free. Top-level posts only —
  // the resolver strips comments and bios to text-only edits — and only when
  // the client actually sent subNames. applyItemUpdate preserves distribution
  // when the field is omitted; only an explicit array changes memberships.
  //
  // Turf repost (2026-09-24): updateItem now rejects any turf change, so this
  // edit-adds-turf fee path is reached only through repostItem, which adds
  // exactly one turf per call. The multi-add math below remains as engine
  // defense and is exercised only by direct pay calls in tests
  // (test/engine/payInItemUpdate.test.js).
  let addedSubs = []
  let turfFeePiconeros = 0n
  let turfPremiumPiconeros = 0n
  if (subNames != null) {
    const old = await models.item.findUnique({
      where: { id: parseInt(id) },
      select: { subNames: true, parentId: true }
    })
    if (old && !old.parentId) {
      addedSubs = await getSubs(models, { subNames: subsDiff(subNames, old.subNames ?? []) })
      const nonOwnedAdded = addedSubs.filter(s => Number(s.userId) !== Number(me.id))
      if (nonOwnedAdded.length > 0) {
        const config = await models.platformFeeConfig.findUnique({ where: { id: 1 } })
        if (!config) throw new GqlInputError('fee config not initialized')
        turfFeePiconeros = postFloorPiconerosForSubs(config, nonOwnedAdded)
        turfPremiumPiconeros = postFeePiconerosForSubs(config, nonOwnedAdded) - postFloorPiconerosForSubs(config, nonOwnedAdded)
      }
    }
  }

  if (turfFeePiconeros + turfPremiumPiconeros > 0n || uploadFeesPiconeros > 0n) {
    return await itemFeeLeg(models, {
      subs: addedSubs,
      userId: me.id,
      fee: turfFeePiconeros,
      premiumPiconeros: turfPremiumPiconeros,
      uploadFeesPiconeros,
      description: turfFeePiconeros + turfPremiumPiconeros > 0n ? 'StasherNews posting fee' : 'StasherNews upload fee',
      payInType: 'ITEM_UPDATE',
      itemPayIn: { itemId: parseInt(id) },
      beneficiaries
    })
  }

  return {
    payInType: 'ITEM_UPDATE',
    userId: me?.id,
    piconeros: 0n,
    moneroUri: null,
    moneroSubaddressMajor: null,
    moneroSubaddressMinor: null,
    itemPayIn: { itemId: parseInt(id) },
    beneficiaries
  }
}

const SNAPSHOT_FIELDS = [
  'url',
  'title',
  'status',
  'bountyPiconeros',
  'uploadId',
  'moneroWallPricePiconeros',
  'moneroWallThresholdPiconeros',
  'pollExpiresAt',
  'randPollOptions',
  'company',
  'location',
  'remote'
]

function previousValuesEqual (a, b) {
  if (a == null && b == null) return true
  if (a == null || b == null) return false
  if (a instanceof Date || b instanceof Date) {
    const ta = new Date(a).getTime()
    const tb = new Date(b).getTime()
    return Number.isFinite(ta) && Number.isFinite(tb) && ta === tb
  }
  if (typeof a === 'bigint' || typeof b === 'bigint') {
    try {
      return BigInt(a) === BigInt(b)
    } catch {
      return false
    }
  }
  return a === b
}

export async function onBegin (tx, payInId, args) {
  const payIn = await tx.payIn.findUnique({ where: { id: payInId } })

  // StasherNews: a fee-bearing edit (getInitial issued a platform POSTING fee
  // leg for upload fees and/or added-turf fees, OR routed owner-direct for a
  // single added turf's fee+premium; legacy edits carry a fee subaddress) is
  // NOT applied here.
  // The edit is stored and rewardsWalletObserver.flipPendingToLive applies it
  // once the covering fee is observed on the rewards wallet. A never-paid row
  // is purged after FEE_ITEM_ABANDON_DAYS and its unattached upload is reaped
  // by deleteUnusedImages.
  if (payIn.moneroSubaddressMajor != null || payIn.moneroPaymentId != null) {
    const select = { userId: true, text: true }
    for (const field of SNAPSHOT_FIELDS) select[field] = true
    const item = await tx.item.findUnique({
      where: { id: parseInt(args.id) },
      select
    })
    if (!item) throw new GqlInputError('item not found')

    const previousContent = {}
    for (const field of SNAPSHOT_FIELDS) {
      previousContent[field] = field === 'pollExpiresAt' && item[field] instanceof Date
        ? item[field].toISOString()
        : item[field]
    }

    await tx.pendingItemUpdate.create({
      data: {
        itemId: parseInt(args.id),
        payInId,
        oldText: item.text,
        args: serializePayInArgs({ ...args, previousContent })
      }
    })

    return await getItem(null, { id: args.id }, { models: tx, me: { id: item.userId } })
  }

  return await applyItemUpdate(tx, payIn, args)
}

// updateItem's own message for a deleted item (api/resolvers/item.js): the
// reread under the row lock refuses a tombstone with the same input error, and
// the deferred apply recognises the refusal by it.
const ITEM_DELETED = 'item is deleted'
const ITEM_CHANGED = 'item changed while edit was pending'

// The edit body — factored out of onBegin so the observer can run it when a
// deferred edit's fee lands (applyPendingItemUpdate) and the free-edit path can
// run it immediately.
export async function applyItemUpdate (tx, payIn, args, pending) {
  const { id, uploadIds = [], options: pollOptions = [], ...data } = args
  // An omitted subNames list is "distribution unchanged" — never an
  // instruction to clear every turf. Only an explicit array (including an
  // explicit empty one) drives membership additions/removals. Reposts and
  // the repost merge always provide the full list explicitly.
  const subNamesProvided = Array.isArray(args.subNames)
  let subNames = subNamesProvided ? args.subNames : undefined
  // never persist signed imgproxy preview urls: decode them to their embedded
  // source url (canonical https://<host>/uploads/N) so text survives key rotations
  if (data.text) data.text = canonicalizeItemText(data.text)
  if (data.url) data.url = canonicalizeItemUrl(data.url)

  // Serialize against the turf-pin writers before reading the row: they hold
  // the Item lock first, then affected turf rows, so this lock order matches.
  // NO KEY UPDATE still serializes writers but permits ItemMention FK checks.
  // Real Prisma clients always expose $queryRaw; stub clients in tests skip
  // the lock (they cannot exercise concurrency anyway).
  if (typeof tx.$queryRaw === 'function') {
    await tx.$queryRaw`SELECT id FROM "Item" WHERE id = ${parseInt(id)} FOR NO KEY UPDATE`
  }

  // A text-less update — reposts carry only
  // id/userId/subNames; title-only edits carry no text — must NOT reconcile
  // text-derived relations. extractMentions(undefined) returns empty lists, so
  // the set-differences below would compute old − ∅ = ALL and wipe every
  // Mention, ItemMention, and ItemUpload row, while performBotBehavior would
  // tear down pending delete/reminder jobs and never re-create them. Text
  // absent means "text unchanged": leave all of it alone. (updateItem derives
  // uploadIds from the same text, so uploads follow the same gate; an explicit
  // uploadIds list only ever travels WITH text.)
  const textUnchanged = data.text === undefined
  const urlUnchanged = data.url === undefined
  const uploadsUnchanged = textUnchanged && urlUnchanged

  const old = await tx.item.findUnique({
    where: { id: parseInt(id) },
    include: {
      threadSubscriptions: true,
      mentions: true,
      itemReferrers: true,
      itemUploads: true
    }
  })

  // The callers each check deletedAt before they get here (updateItem before
  // the transaction, applyPendingItemUpdate before this lock), so a deletion
  // that commits while the edit waits for the row lock would be missed and the
  // edit written onto the tombstone. The reread under the lock is the last
  // word, and it comes before any write: the deferred path can still drop the
  // edit in this transaction.
  if (old.deletedAt) throw new GqlInputError(ITEM_DELETED)
  if (pending) {
    // Older pending edits only recorded the original text.
    const rawPrevious = pending.args?.previousContent
    const previousContent = rawPrevious ? deserializePayInArgs(rawPrevious) : null
    const legacySnapshotEdit = SNAPSHOT_FIELDS.some(
      key => data[key] !== undefined && (!previousContent || !(key in previousContent))
    )
    if (legacySnapshotEdit && old.updatedAt > pending.createdAt) throw new GqlInputError(ITEM_CHANGED)
    const previous = { text: pending.oldText, ...(previousContent || {}) }
    if (Object.keys(previous).some(key => data[key] !== undefined && !previousValuesEqual(old[key], previous[key]))) {
      throw new GqlInputError(ITEM_CHANGED)
    }
    // Merge memberships against the locked row so paid reposts remain additive.
    if (subNamesProvided) {
      subNames = [...new Set([...old.subNames, ...subNames])]
      data.subNames = subNames
    }
  }

  // createMany is the set difference of the new - old
  // deleteMany is the set difference of the old - new
  // updateMany is the intersection of the old and new
  const difference = (a = [], b = [], key = 'userId') => a.filter(x => !b.find(y => y[key] === x[key]))

  const bio = Boolean(old.bio)
  const { userNames, itemIds } = bio || textUnchanged ? { userNames: [], itemIds: [] } : extractMentions(data.text)
  const mentions = bio || textUnchanged ? [] : await getMentions(tx, { names: userNames, userId: args.userId })
  // item references come from the text and the quoted url, so a url-only
  // edit reconciles them against the stored text
  const referencesUnchanged = !bio && textUnchanged && (data.url === undefined || data.url === old.url)
  const referencedItemIds = bio ? [] : (textUnchanged ? extractMentions(old.text).itemIds : itemIds)
  const nextUrl = data.url === undefined ? old.url : data.url
  const quoteTarget = bio ? null : quotedItemId({ ...old, url: nextUrl, subNames: subNames ?? old.subNames })
  const itemMentions = bio || referencesUnchanged
    ? []
    : await getItemMentions(tx, { itemIds: withQuotedItemId(referencedItemIds, quoteTarget), userId: args.userId })
  const existingUploadIds = new Set(old.itemUploads.map(u => u.uploadId))
  const preservedUploadIds = uploadsUnchanged
    ? []
    : [
        ...(textUnchanged ? uploadIdsFromText(canonicalizeItemText(old.text)) : []),
        ...(urlUnchanged ? uploadIdsFromText(canonicalizeItemUrl(old.url)) : [])
      ].filter(id => existingUploadIds.has(id))
  const effectiveUploadIds = uploadsUnchanged ? [] : [...new Set([...uploadIds, ...preservedUploadIds])]
  const itemUploads = effectiveUploadIds.map(id => ({ uploadId: id }))

  const newUploadIds = uploadsUnchanged ? [] : difference(itemUploads, old.itemUploads, 'uploadId').map(({ uploadId }) => uploadId)
  const imgproxyUrls = await getTempImgproxyUrls(tx, newUploadIds, old.imgproxyUrls)

  // if it has changed concurrently
  // update cost if the update has a cost (e.g., moving to new territory ... or adding images)
  // cost is denominated in the fork's legacy sats (1 sats == 1000 piconeros)
  const additionalCost = Number(BigInt(payIn.piconeros) / 1000n)
  // Monerowall: the update path never stamps or clears the enable window.
  // Walls are created with the post (createItem stamps); removal goes
  // through the removeMoneroWall mutation only (2026-09-21 amendment).
  delete data.moneroWallEnabledAt
  // Deferred fee-bearing edits re-enter here long after assertMoneroWallWrite
  // ran (onBegin stores them; flipPendingToLive applies them once the fee
  // lands), so the resolver's freeze check can be stale: a tip observed while
  // the fee was in flight freezes the wall, yet the stored args still carry the
  // X/T delta. Re-check against the row loaded above and strip just the wall
  // keys — keeping the rest of the paid edit — when the wall is no longer
  // active or a tip has landed at/after its enable window.
  if (data.moneroWallPricePiconeros !== undefined || data.moneroWallThresholdPiconeros !== undefined) {
    let dropWall = !moneroWallEnabled(old)
    if (!dropWall) {
      // submitted legs may be BigInt, decimal strings or null (one leg
      // cleared); normalize before comparing and never let a bad value throw
      const toPiconeros = value => value == null ? null : BigInt(value)
      let changed
      try {
        const oldPrice = toPiconeros(old.moneroWallPricePiconeros)
        const oldThreshold = toPiconeros(old.moneroWallThresholdPiconeros)
        const price = data.moneroWallPricePiconeros === undefined ? oldPrice : toPiconeros(data.moneroWallPricePiconeros)
        const threshold = data.moneroWallThresholdPiconeros === undefined ? oldThreshold : toPiconeros(data.moneroWallThresholdPiconeros)
        changed = price !== oldPrice || threshold !== oldThreshold
      } catch {
        changed = true
      }
      if (changed) {
        // mirror assertMoneroWallWrite's freeze query exactly
        const detected = await tx.observedTip.findFirst({
          where: { postId: old.id, detectedAt: { gte: old.moneroWallEnabledAt }, state: { notIn: ['EXPIRED'] } },
          select: { id: true }
        })
        dropWall = !!detected
      }
    }
    if (dropWall) {
      delete data.moneroWallPricePiconeros
      delete data.moneroWallThresholdPiconeros
    }
  }
  // A bounty's amount is escrow-backed and fixed once funding is in progress.
  // A deferred edit re-enters here long after updateItem's own check ran, so
  // re-check against the row loaded above and drop only the amount; the rest
  // of the paid edit still applies.
  if (data.bountyPiconeros !== undefined && old.bountyStatus !== 'UNFUNDED' &&
      BigInt(data.bountyPiconeros) !== BigInt(old.bountyPiconeros)) {
    logWarn('applyItemUpdate: bounty amount change dropped because funding is already in progress', { itemId: old.id })
    delete data.bountyPiconeros
  }
  // turfs actually removed by this edit lose their pins under the same locks
  // (Item already locked above; the union of added and removed turf rows is
  // locked in canonical order first so two opposite swaps cannot deadlock).
  // The removed set is computed from the same diff that drives the membership
  // deletion below, so pins can never outlive — or precede — their membership.
  // Stub clients (no raw query capability) skip pin cleanup: they cannot
  // exercise concurrency, and their fixtures carry no pins.
  if (typeof tx.$queryRaw === 'function') {
    const removedSubNames = subNamesProvided ? subsDiff(old.subNames, subNames) : []
    const addedSubNames = subNamesProvided ? subsDiff(subNames, old.subNames) : []
    await lockTurfRows(tx, [...removedSubNames, ...addedSubNames])
    await clearItemTurfPins(tx, { id: parseInt(id), subNames: removedSubNames })
  }
  const updated = await tx.item.update({
    where: { id: parseInt(id) },
    data: {
      ...data,
      ...(additionalCost > 0 && { cost: { increment: additionalCost } }),
      // a content edit invalidates the cached X preview synchronously; the
      // queued imgproxy refresh below recomputes it against the new text/url
      ...((data.text !== undefined || data.url !== undefined) && { xPreview: Prisma.DbNull }),
      imgproxyUrls,
      pollOptions: {
        createMany: {
          data: pollOptions?.map(option => ({ option }))
        }
      },
      subs: subNamesProvided
        ? {
            create: subsDiff(subNames, old.subNames).map(subName => ({ subName })),
            deleteMany: {
              subName: {
                in: subsDiff(old.subNames, subNames)
              }
            }
          }
        : undefined,
      itemUploads: uploadsUnchanged
        ? undefined
        : {
            create: difference(itemUploads, old.itemUploads, 'uploadId').map(({ uploadId }) => ({ uploadId })),
            deleteMany: {
              uploadId: {
                in: difference(old.itemUploads, itemUploads, 'uploadId').map(({ uploadId }) => uploadId)
              }
            }
          },
      mentions: !bio && textUnchanged
        ? undefined
        : {
            deleteMany: {
              userId: {
                in: difference(old.mentions, mentions).map(({ userId }) => userId)
              }
            },
            createMany: {
              data: difference(mentions, old.mentions)
            }
          },
      itemReferrers: referencesUnchanged
        ? undefined
        : {
            deleteMany: {
              refereeId: {
                in: difference(old.itemReferrers, itemMentions, 'refereeId').map(({ refereeId }) => refereeId)
              }
            },
            create: difference(itemMentions, old.itemReferrers, 'refereeId')
          }
    }
  })

  if (quoteTarget && quoteTarget !== quotedItemId(old) && itemMentions.some(({ refereeId }) => refereeId === quoteTarget)) {
    // A text mention may already own this row. Refresh its notification time
    // so starting a quote is a new event even when no relation was added.
    await tx.itemMention.updateMany({
      where: { referrerId: updated.id, refereeId: quoteTarget },
      data: { createdAt: updated.updatedAt }
    })
    if (updated.feeStatus !== 'PENDING_FEE') {
      const { retryLimit, retryDelay, retryBackoff } = BOSS_RETRY
      await tx.$executeRaw`
        INSERT INTO pgboss.job (name, data, retrylimit, retrydelay, retrybackoff, keepuntil, singletonkey, singletonon)
        VALUES ('notifyQuoteEdit', jsonb_build_object('itemId', ${updated.id}::int, 'targetId', ${quoteTarget}::int),
          ${retryLimit}, ${retryDelay}, ${retryBackoff}, now() + interval '1 day',
          concat('quote-edit-', ${updated.id}::int, '-', ${quoteTarget}::int),
          to_timestamp(floor(extract(epoch from now()) / 600) * 600))
        ON CONFLICT DO NOTHING`
    }
  }

  // propagate additional cost to ancestors if this is a comment with increased cost
  // NOTE: ancestors are ORDER BY id for consistent lock ordering to prevent deadlocks
  if (additionalCost > 0 && old.parentId) {
    await tx.$executeRaw`
      UPDATE "Item"
      SET "commentCost" = "Item"."commentCost" + ${additionalCost}::INTEGER
      FROM (
        SELECT id FROM "Item"
        WHERE path @> (SELECT path FROM "Item" WHERE id = ${parseInt(id)}::INTEGER)
          AND id <> ${parseInt(id)}::INTEGER
        ORDER BY id
      ) AS ancestors
      WHERE "Item".id = ancestors.id`
  }

  await tx.$executeRaw`
    INSERT INTO pgboss.job (name, data, retrylimit, retrybackoff, startafter, keepuntil)
    VALUES ('imgproxy', jsonb_build_object('id', ${id}::INTEGER), 21, true,
              now() + interval '5 seconds', now() + interval '1 day')`

  if (!textUnchanged) {
    await performBotBehavior(tx, args)
  }

  return await getItem(null, { id }, { models: tx, me: { id: old.userId } })
}

// Apply a deferred fee-bearing edit once its fee has been observed. Called by
// worker/rewardsWalletObserver.flipPendingToLive. The pending row is claimed
// (deleted) inside the same transaction that applies the edit, so concurrent or
// replayed flips cannot apply it twice. Returns false when there is no pending
// row, or the edit was dropped because the item is gone or changed after the
// deferral, or its uploads no longer exist — in that case the upload can be
// re-attached for free if it still exists, and the fee stays recorded. A job
// logo that is no longer the author's avatar upload costs only the logo: the
// edit itself still applies.
export async function applyPendingItemUpdate (models, payIn) {
  const pending = await models.pendingItemUpdate.findUnique({ where: { payInId: payIn.id } })
  if (!pending) return false

  const applied = await models.$transaction(async tx => {
    const claimed = await tx.pendingItemUpdate.deleteMany({ where: { id: pending.id } })
    if (claimed.count === 0) return false

    // A dropped edit also drops its fee payIn: the pending row is consumed by
    // the claim above, so abandonFeeItems (which scans PendingItemUpdate rows)
    // would never reach this payIn — leaving it, its MEDIA_UPLOAD beneficiary
    // and the link rows behind forever. The fee WAS observed (this only runs
    // after coverage), so mark the linked uploads paid first — same gate as the
    // observer's shared flip — otherwise deleting the payIn would cascade the
    // UploadPayIn rows away and the payer would lose the upload exemption.
    const drop = async () => {
      await tx.$executeRaw`
        UPDATE "Upload" SET paid = true
        FROM "UploadPayIn"
        WHERE ("UploadPayIn"."payInId" = ${payIn.id}
          OR "UploadPayIn"."payInId" IN (SELECT id FROM "PayIn" WHERE "benefactorId" = ${payIn.id}))
          AND "Upload"."id" = "UploadPayIn"."uploadId"
          AND "Upload"."userId" = (SELECT "userId" FROM "PayIn" WHERE id = ${payIn.id})`
      await tx.payIn.deleteMany({ where: { id: payIn.id } })
      return false
    }

    const item = await tx.item.findUnique({
      where: { id: pending.itemId },
      select: { deletedAt: true, userId: true }
    })
    if (!item || item.deletedAt) {
      logWarn('applyPendingItemUpdate: item missing/deleted; dropped deferred edit', { payInId: payIn.id, itemId: pending.itemId })
      return await drop()
    }
    const args = deserializePayInArgs(pending.args)
    delete args.previousContent
    const uploadIds = args.uploadIds ?? []
    if (uploadIds.length > 0) {
      const existingUploads = await tx.upload.findMany({ where: { id: { in: uploadIds } }, select: { id: true } })
      if (existingUploads.length !== uploadIds.length) {
        // The uploads were reaped or removed while the fee was still payable.
        // Attaching them would violate the ItemUpload FK and, if uncaught, wedge
        // the observer (the cursor only advances on a clean run); drop the edit
        // instead. The fee stays recorded as an observation.
        logWarn('applyPendingItemUpdate: uploads missing; dropped deferred edit', { payInId: payIn.id, itemId: pending.itemId })
        alert('warn', 'deferred edit dropped: uploads missing', `payIn ${payIn.id}, item ${pending.itemId}`, { dedupeKey: `applyPendingItemUpdate-missing-${payIn.id}` })
        return await drop()
      }
    }

    // A job logo (Item.uploadId) is pinned and never swept, so upsertJob binds
    // it to the author's own paid avatar upload at submission. This apply runs
    // long after, from stored arguments: check the same binding against the
    // item's author again and drop only the logo when it no longer holds. The
    // rest of the paid edit is still valid, and a throw here would wedge the
    // observer (its cursor only advances on a clean run). A stored id that is
    // not a 32-bit upload id fails the binding outright and never reaches a
    // lookup.
    if (args.uploadId != null) {
      const logoId = parseUploadId(args.uploadId)
      const logo = logoId === null
        ? null
        : await tx.upload.findFirst({ where: ownedAvatarUploadWhere(logoId, item.userId), select: { id: true } })
      if (!logo) {
        logWarn('applyPendingItemUpdate: logo is not an avatar upload of the item author; dropped logo', { payInId: payIn.id, itemId: pending.itemId })
        alert('warn', 'deferred edit: logo dropped', `payIn ${payIn.id}, item ${pending.itemId}`, { dedupeKey: `applyPendingItemUpdate-logo-${payIn.id}` })
        delete args.uploadId
      } else {
        // the binding was checked on the parsed number; write that number,
        // never the stored value it was parsed from (a numeric string)
        args.uploadId = logoId
      }
    }

    // Quote eligibility is checked at submission. If the quote target was
    // deleted while the fee was pending, still apply the accepted edit.
    try {
      await applyItemUpdate(tx, payIn, args, pending)
    } catch (err) {
      // The item was deleted after the lifecycle read above, while the edit
      // waited for the row lock. The refusal came before any write, so the
      // transaction is still usable for the drop.
      if (!(err instanceof GqlInputError) || ![ITEM_DELETED, ITEM_CHANGED].includes(err.message)) throw err
      logWarn(`applyPendingItemUpdate: ${err.message}; dropped deferred edit`, { payInId: payIn.id, itemId: pending.itemId })
      return await drop()
    }
    return true
  }, { timeout: 10000 })

  if (applied) await onPaidSideEffects(models, payIn.id)
  return applied
}

export async function onPaidSideEffects (models, payInId) {
  const { item } = await models.itemPayIn.findUnique({
    where: { payInId },
    include: {
      item: {
        include: {
          mentions: true,
          itemReferrers: { include: { refereeItem: true } },
          user: true
        }
      }
    }
  })

  // an unpaid item is invisible to everyone but its author, so its edit must
  // not push text to other users; deleted items and bios do not notify
  if (item.feeStatus === 'PENDING_FEE' || item.deletedAt || item.bio) {
    return
  }

  // Only notify for mentions added or refreshed by the edit.
  const mentionUserIds = item.mentions
    .filter(({ createdAt }) => item.updatedAt.getTime() === createdAt.getTime())
    .map(({ userId }) => userId)
    .slice(0, MAX_MENTIONS_PER_ITEM)
  if (mentionUserIds.length > 0) {
    notifyMentions({ models, item, userIds: mentionUserIds }).catch(console.error)
  }

  const quoteId = quotedItemId(item)
  const refereeItems = item.itemReferrers
    .filter(({ refereeItem, createdAt }) => Number(quoteId) !== Number(refereeItem.id) && item.updatedAt.getTime() === createdAt.getTime())
    .map(({ refereeItem }) => refereeItem)
    .slice(0, MAX_ITEM_MENTIONS_PER_ITEM)
  if (refereeItems.length > 0) {
    notifyItemMentions({ models, referrerItem: item, refereeItems }).catch(console.error)
  }
}

export async function describe (models, payInId) {
  const { item } = await models.itemPayIn.findUnique({ where: { payInId }, include: { item: true } })
  return `SN: update ${item.parentId ? `reply #${item.id} to #${item.parentId}` : `post #${item.id}`}`
}

// Hosts of an official AMA post its thread and reply in it free: no fee, no
// turf premium and no free quota used. The decision is made once, when the
// item is priced, and carried with the item's pay-in arguments.

import { randomUUID } from 'node:crypto'
import { AMA_TURF } from '@/lib/constants'
import { GqlInputError } from '@/lib/error'
import { lockTurfRows, pinInTurfIfRoom } from '@/api/turf-pins'
import { scheduleAmaJob } from './jobs'
import { systemAudit } from './audit'
import { POST_CLOSES_AFTER_MIN, POST_OPENS_BEFORE_MIN } from './rules'

// Returns { amaId, thread } when the item is free under an AMA, null when no
// AMA applies. A post that names an AMA it can't be the thread of is refused
// rather than charged.
export async function amaHostWaiver (models, { userId, parentId, amaId, subNames, args = {} }) {
  if (amaId != null) {
    if (!userId) throw new GqlInputError('log in to post an AMA')
    if (parentId) throw new GqlInputError('a reply can\'t be an AMA post')
    if (args.url || args.options?.length || args.bountyPiconeros || args.bio) {
      throw new GqlInputError('an AMA post must be a discussion')
    }
    if (args.moneroWallPricePiconeros != null || args.moneroWallThresholdPiconeros != null || args.moneroWallCoversComments) {
      throw new GqlInputError('an AMA post can\'t have a Monero wall')
    }
    if (subNames?.length !== 1 || String(subNames[0]).toLowerCase() !== AMA_TURF) {
      throw new GqlInputError(`an AMA post goes in ~${AMA_TURF} only`)
    }
    const [ama] = await models.$queryRaw`
      SELECT a.id FROM "Ama" a
      JOIN "AmaHost" h ON h."amaId" = a.id AND h."userId" = ${Number(userId)}::INTEGER
      WHERE a.id = ${Number(amaId)}::INTEGER
        AND a.status = 'ISSUED'
        AND a."itemId" IS NULL
        AND now() >= a."startsAt" - make_interval(mins => ${POST_OPENS_BEFORE_MIN}::INTEGER)
        AND now() < a."endsAt" + make_interval(mins => ${POST_CLOSES_AFTER_MIN}::INTEGER)`
    if (!ama?.id) throw new GqlInputError('this AMA can\'t take a post from you now')
    return { amaId: ama.id, thread: true }
  }
  if (!userId || !parentId) return null
  const [ama] = await models.$queryRaw`
    SELECT a.id FROM "Item" p
    JOIN "Ama" a ON a."itemId" = COALESCE(p."rootId", p.id)
    JOIN "AmaHost" h ON h."amaId" = a.id AND h."userId" = ${Number(userId)}::INTEGER
    WHERE p.id = ${Number(parentId)}::INTEGER
      AND a.status = 'ISSUED'
      AND a."freeUntil" >= now()`
  return ama?.id ? { amaId: ama.id, thread: false } : null
}

// Before the thread is inserted: locks the AMA, then the AMA turf, the order
// cancelling the AMA and deleting its thread lock them in, so concurrent
// threads queue instead of each holding the turf shared and waiting to pin.
// Refuses at once if the AMA already has its thread.
export async function lockAmaForThread (tx, amaId) {
  const [ama] = await tx.$queryRaw`SELECT "itemId" FROM "Ama" WHERE id = ${amaId}::INTEGER FOR UPDATE`
  if (!ama || ama.itemId) throw new GqlInputError('this AMA can\'t take a post from you now')
  await lockTurfRows(tx, [AMA_TURF])
}

// Links a newly created thread to its AMA in the item's own transaction, so
// an AMA gets one thread however many posts race for it, then pins it in the
// AMA turf when asked and there's room. A thread posted after the scheduled
// start starts the AMA then: its end and free-until times move by the same
// amount, so it still runs for its full length. The thread can't be deleted
// while the AMA is issued, so this is the AMA's only thread.
// Expects lockAmaForThread first, so the host check sees any host change
// committed before the lock.
export async function linkAmaThread (tx, { amaId, item }) {
  const [ama] = await tx.$queryRaw`
    WITH posted AS (SELECT created_at AS at FROM "Item" WHERE id = ${item.id}::INTEGER),
      scheduled AS (SELECT "startsAt" AS at FROM "Ama" WHERE id = ${amaId}::INTEGER)
    UPDATE "Ama" a SET
      "itemId" = ${item.id}::INTEGER,
      "startsAt" = GREATEST(a."startsAt", posted.at),
      "endsAt" = a."endsAt" + GREATEST(posted.at - a."startsAt", interval '0'),
      "freeUntil" = a."freeUntil" + GREATEST(posted.at - a."startsAt", interval '0'),
      updated_at = now()
    FROM posted, scheduled
    WHERE a.id = ${amaId}::INTEGER AND a."itemId" IS NULL AND a.status = 'ISSUED'
      AND EXISTS (SELECT 1 FROM "AmaHost" h WHERE h."amaId" = a.id AND h."userId" = ${Number(item.userId)}::INTEGER)
      AND now() >= a."startsAt" - make_interval(mins => ${POST_OPENS_BEFORE_MIN}::INTEGER)
        AND now() < a."endsAt" + make_interval(mins => ${POST_CLOSES_AFTER_MIN}::INTEGER)
    RETURNING a.id, a."pinOnPost", a."startsAt", scheduled.at AS "scheduledStart"`
  if (!ama) throw new GqlInputError('this AMA can\'t take a post from you now')
  const applyId = randomUUID()
  await systemAudit(tx, ama.id, 'itemId', '', item.id, 'a host posted the AMA thread', applyId)
  if (ama.startsAt > ama.scheduledStart) {
    await systemAudit(tx, ama.id, 'startsAt', ama.scheduledStart.toISOString(), ama.startsAt.toISOString(),
      'the AMA post went up after the scheduled start; live until and free until moved by the same amount', applyId)
  }
  if (ama.pinOnPost && item.feeStatus !== 'PENDING_FEE') {
    await pinInTurfIfRoom(tx, { itemId: item.id, subName: AMA_TURF })
  }
  // the reminder pushes only go out once the thread exists: send any that
  // were due while it didn't
  await scheduleAmaJob(tx, 'amaStarting', ama.id, ama.startsAt)
  await scheduleAmaJob(tx, 'amaLive', ama.id, ama.startsAt)
}

// For an item whose pay-in arguments aren't at hand: whether it is an AMA
// thread, or a host's reply still inside the free window.
export async function isAmaFreeItem (tx, { item, userId }) {
  if (!item.parentId) {
    const [row] = await tx.$queryRaw`SELECT 1 FROM "Ama" WHERE "itemId" = ${item.id}::INTEGER`
    return !!row
  }
  return !!(await amaHostWaiver(tx, { userId, parentId: item.parentId }))
}

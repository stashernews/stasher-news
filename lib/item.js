import { COMMENT_DEPTH_LIMIT, COMMENTS_OF_COMMENT_LIMIT, FULL_COMMENTS_THRESHOLD } from './constants'
import { datePivot } from './time'
import { parseQuoteUrl, quoteUrl } from './url'
import { clearItemTurfPins } from '@/api/turf-pins'
import { GqlInputError } from '@/lib/error'

export const defaultCommentSort = (pinned, bio, createdAt) => {
  // pins sort by new
  if (pinned) return 'new'
  // everything else sorts by lit
  return 'lit'
}

// a delete directive preceded by a non word character that isn't a backtick
const deletePattern = /\B@delete\s+in\s+(\d+)\s+(second|minute|hour|day|week|month|year)s?/gi

// Legacy rows can carry NULL subNames (62/187 in the dev DB as of 2026-10-04);
// callers reach this with raw DB rows (item resolvers, worker/imgproxy), so a
// null must read as "not a job", never crash the calling query.
export const isJob = item => item?.subNames?.includes('jobs') ?? false

export function quotedItemId (item) {
  if (!item?.url || item.parentId != null || isJob(item)) return null
  const id = parseQuoteUrl(item.url)
  return id && item.url === quoteUrl(id) ? id : null
}

export function canQuote (item) {
  if (!item || item.deletedAt || item.status === 'STOPPED' || item.feeStatus === 'PENDING_FEE') return false
  if (item.payIn?.payInState && item.payIn.payInState !== 'PAID') return false
  return !(item.bountyPiconeros > 0) || ['FUNDED', 'EXPIRED', 'AWARDED', 'REFUNDED', 'ROLLED_OVER'].includes(item.bountyStatus)
}

const deleteMentionPattern = /\B@delete/i

const reminderPattern = /\B@remindme\s+in\s+(\d+)\s+(second|minute|hour|day|week|month|year)s?/gi

const reminderMentionPattern = /\B@remindme/i

export const hasDeleteMention = (text) => deleteMentionPattern.test(text ?? '')

export const getDeleteCommand = (text) => {
  if (!text) return false
  const matches = [...text.matchAll(deletePattern)]
  const commands = matches?.map(match => ({ number: parseInt(match[1]), unit: match[2] }))
  return commands.length ? commands[commands.length - 1] : undefined
}

export const getDeleteAt = (text) => {
  const command = getDeleteCommand(text)
  if (command) {
    const { number, unit } = command
    return datePivot(new Date(), { [`${unit}s`]: number })
  }
  return null
}

export const getRemindAt = (text) => {
  const command = getReminderCommand(text)
  if (command) {
    const { number, unit } = command
    return datePivot(new Date(), { [`${unit}s`]: number })
  }
  return null
}

export const hasDeleteCommand = (text) => !!getDeleteCommand(text)

export const hasReminderMention = (text) => reminderMentionPattern.test(text ?? '')

export const getReminderCommand = (text) => {
  if (!text) return false
  const matches = [...text.matchAll(reminderPattern)]
  const commands = matches?.map(match => ({ number: parseInt(match[1]), unit: match[2] }))
  return commands.length ? commands[commands.length - 1] : undefined
}

export const hasReminderCommand = (text) => !!getReminderCommand(text)

export const deleteItemByAuthor = async ({ models, id, dbNull }) => {
  // The media map and the tweet preview are Json? columns: a JS null is
  // persisted as JSON null, which is still a non-NULL column value (the
  // backfill migration and the edit path write SQL NULL). This module is
  // browser-shared and cannot import Prisma, so the caller supplies Prisma's
  // DbNull sentinel for them, and the row is cleared in its one UPDATE (the
  // search-index trigger enqueues a job per UPDATE). The sentinel is required:
  // a missing one is refused before anything runs rather than silently
  // writing JSON null.
  if (dbNull == null) {
    throw new TypeError('deleteItemByAuthor requires dbNull (Prisma.DbNull): the media columns must be cleared to SQL NULL')
  }
  // The delete decision and pin cleanup use the row read under the Item lock,
  // not a potentially stale caller-supplied snapshot, so a concurrent
  // pin write (which locks the same Item row first) cannot leave a pinned
  // deleted post behind.
  return await models.$transaction(async tx => {
    // an official AMA this is the thread of is locked first, as cancelling
    // the AMA locks it before the thread; its thread stays while it's issued
    const [ama] = await tx.$queryRaw`SELECT status FROM "Ama" WHERE "itemId" = ${Number(id)}::INTEGER FOR UPDATE`
    if (ama?.status === 'ISSUED') throw new GqlInputError('an official AMA post can\'t be deleted')
    const [current] = await tx.$queryRaw`
      SELECT id, "userId", text, title, url, "pollCost", bio, "feeStatus"
      FROM "Item" WHERE id = ${Number(id)} FOR NO KEY UPDATE`
    if (!current) {
      console.log('attempted to delete an item that does not exist', id)
      return
    }
    // Post-window addendum: a deleted item exposes no
    // addendum and must not accept a late one — null the content/time and bump
    // the revision so any in-flight save conflicts.
    const pinnedSubNames = await tx.$queryRaw`
      SELECT "subName" FROM "ItemSub" WHERE "itemId" = ${Number(id)} AND "pinPosition" IS NOT NULL`
    await clearItemTurfPins(tx, { id: Number(id), subNames: pinnedSubNames.map(row => row.subName) })
    await deleteReminders({ id, userId: Number(current.userId), models: tx })
    const updateData = {
      deletedAt: new Date(),
      addendumText: null,
      addendumUpdatedAt: null,
      addendumRevision: { increment: 1 },
      imgproxyUrls: dbNull,
      xPreview: dbNull
    }
    if (current.text) {
      updateData.text = '*deleted by author*'
    }
    if (current.title) {
      updateData.title = 'deleted by author'
    }
    if (current.url) {
      updateData.url = null
    }
    if (current.pollCost) {
      updateData.pollCost = null
    }
    if (current.feeStatus === 'PENDING_FEE') {
      updateData.noteId = null
    }

    return await tx.item.update({ where: { id: Number(id) }, data: updateData })
  })
}

export const deleteReminders = async ({ id, userId, models }) => {
  await models.$queryRaw`
  DELETE FROM pgboss.job
  WHERE name = 'reminder'
  AND data->>'itemId' = ${id}::TEXT
  AND data->>'userId' = ${userId}::TEXT
  AND state <> 'completed'`
  await models.reminder.deleteMany({
    where: {
      itemId: Number(id),
      userId: Number(userId),
      remindAt: {
        gt: new Date()
      }
    }
  })
}

export const commentSubTreeRootId = (item, root) => {
  const path = item.path.split('.')

  // if this is a limited comment tree, we can't be sure comments at our depth are visible
  // beyond COMMENTS_OF_COMMENT_LIMIT, so COMMENTS_OF_COMMENT_LIMIT is the max depth we can navigate to
  if (item.root?.ncomments > FULL_COMMENTS_THRESHOLD || root?.ncomments > FULL_COMMENTS_THRESHOLD) {
    return path.slice(-COMMENTS_OF_COMMENT_LIMIT)[0]
  }
  return path.slice(-(COMMENT_DEPTH_LIMIT - 1))[0]
}

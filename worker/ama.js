import { AMA_TURF } from '@/lib/constants'
import { notifyAma } from '@/lib/webPush'
import { amaStatus } from '@/lib/ama/rules'
import { scheduleAmaPushes } from '@/lib/ama/jobs'

// Each job carries the AMA start it was scheduled for. Changing the start
// schedules fresh jobs, so a job whose date no longer matches (or whose AMA
// is gone or no longer issued) does nothing.
async function amaFor (models, { amaId, at }, lock) {
  const ama = lock
    ? (await models.$queryRaw`SELECT * FROM "Ama" WHERE id = ${amaId}::int FOR NO KEY UPDATE`)[0]
    : await models.ama.findUnique({ where: { id: amaId } })
  if (!ama || ama.status !== 'ISSUED') return null
  if (ama.startsAt.toISOString() !== at) return null
  return ama
}

const utc = date => `${date.toISOString().slice(0, 16).replace('T', ' ')} UTC`

async function hostIds (models, amaId, only) {
  const rows = await models.amaHost.findMany({
    where: { amaId, ...(only && { userId: { in: only } }) },
    select: { userId: true },
    orderBy: { createdAt: 'asc' }
  })
  return rows.map(r => r.userId)
}

// Tells hosts they're hosting (all of them at issue, or the ones added later),
// whatever the start time is by then.
export async function amaInvite ({ data, models }) {
  const ama = await models.ama.findUnique({ where: { id: data.amaId } })
  if (!ama || amaStatus(ama) === 'ENDED' || ama.status !== 'ISSUED') return
  const url = ama.itemId ? `/items/${ama.itemId}` : `/~${AMA_TURF}/post?type=discussion&amaId=${ama.id}`
  for (const userId of await hostIds(models, ama.id, data.userIds)) {
    await notifyAma(userId, {
      title: `you're hosting an AMA in ~${AMA_TURF}`,
      body: `${ama.title}, live from ${utc(ama.startsAt)}. Your AMA post and your answers in it are free.`,
      tag: `AMA_INVITE-${ama.id}`,
      url
    })
  }
}

async function eligibleRecipients (models, ama, item, name, userId) {
  const reminders = await models.amaReminder.findMany({
    where: { amaId: ama.id, ...(userId != null && { userId }) },
    select: { userId: true }
  })
  const subscribers = name === 'amaLive' && ama.notifyLive
    ? await models.$queryRaw`
        SELECT s."userId" FROM "SubSubscription" s
        WHERE s."subName" = ${AMA_TURF}
          AND s.created_at <= ${ama.startsAt}
          AND (${userId ?? null}::int IS NULL OR s."userId" = ${userId ?? null}::int)
          AND NOT EXISTS (SELECT 1 FROM "Mute" m WHERE m."muterId" = s."userId" AND m."mutedId" = ${item.userId}::int)`
    : []
  const hosts = new Set(await hostIds(models, ama.id))
  return [...new Set([...reminders, ...subscribers].map(row => row.userId))].filter(id => !hosts.has(id))
}

async function pushContext (models, data, name, lock) {
  const ama = await amaFor(models, data, lock)
  const now = new Date()
  const starting = name === 'amaStarting'
  if (!ama?.itemId || (starting ? ama.startsAt <= now : ama.startsAt > now || ama.endsAt <= now)) return

  const item = await models.item.findUnique({ where: { id: ama.itemId }, select: { title: true, userId: true } })
  if (!item) return
  return { ama, item, starting }
}

async function push ({ data, models }, name) {
  const { userId } = data
  if (userId == null) {
    // Take the same lock as toggleAmaReminder before reading recipients, so
    // a reminder accepted just before the start is included even if it commits late.
    return await models.$transaction(async tx => {
      const context = await pushContext(tx, data, name, true)
      if (!context) return
      const { ama, item } = context
      await scheduleAmaPushes(tx, name, ama, await eligibleRecipients(tx, ama, item, name))
    })
  }
  const context = await pushContext(models, data, name)
  if (!context) return
  const { ama, item, starting } = context
  let recipients = await eligibleRecipients(models, ama, item, name, userId)

  // An opt-out before delivery frees the starting slot for a later opt-in.
  // Serialize the final eligibility check with the reminder toggle.
  if (starting && recipients.length === 0) {
    recipients = await models.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM "Ama" WHERE id = ${ama.id}::int FOR NO KEY UPDATE`
      const current = await eligibleRecipients(tx, ama, item, name, userId)
      if (current.length === 0) {
        await tx.$executeRaw`
          DELETE FROM "AmaPushRecipient"
          WHERE "amaId" = ${ama.id}::int AND "startsAt" = ${ama.startsAt}
            AND kind = ${name} AND "userId" = ${userId}::int`
      }
      return current
    })
  }
  if (recipients.length === 0) return

  const firstHost = starting
    ? await models.amaHost.findFirst({
      where: { amaId: ama.id },
      include: { user: { select: { name: true } } },
      orderBy: { createdAt: 'asc' }
    })
    : null
  await notifyAma(userId, {
    title: starting ? `the AMA with @${firstHost?.user.name ?? 'the guest'} starts soon` : `live now in ~${AMA_TURF}`,
    body: item.title ?? ama.title,
    tag: `AMA-${ama.id}`,
    url: `/items/${ama.itemId}`
  }, { retry: true })
}

export const amaStarting = job => push(job, 'amaStarting')
export const amaLive = job => push(job, 'amaLive')

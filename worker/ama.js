import { Prisma } from '@prisma/client'
import { AMA_TURF } from '@/lib/constants'
import { notifyAma } from '@/lib/webPush'
import { amaStatus } from '@/lib/ama/rules'

// Each job carries the AMA start it was scheduled for. Changing the start
// schedules fresh jobs, so a job whose date no longer matches (or whose AMA
// is gone or no longer issued) does nothing.
async function amaFor (models, { amaId, at }) {
  const ama = await models.ama.findUnique({ where: { id: amaId } })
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

// Marks a push as sent for this start time and returns the AMA's thread and
// live setting, or null if it was already sent. Callers read recipients first,
// so a read failure retries; a crash after this marker is written can still
// lose the remaining sends (at-most-once).
async function claim (models, ama, field) {
  const column = Prisma.raw(`"${{ starting: 'startingPushedFor', live: 'livePushedFor' }[field]}"`)
  const [claimed] = await models.$queryRaw`
    UPDATE "Ama" SET ${column} = "startsAt"
    WHERE id = ${ama.id}::INTEGER AND status = 'ISSUED' AND "startsAt" = ${ama.startsAt}
      AND "itemId" IS NOT NULL AND (${column} IS NULL OR ${column} <> "startsAt")
    RETURNING "itemId", "notifyLive"`
  return claimed ?? null
}

// 15 minutes before the scheduled start, to people who asked for a reminder.
// The copy says "soon": the AMA goes live when the guest posts. Only once
// the thread exists, and never after the start.
export async function amaStarting ({ data, models }) {
  const ama = await amaFor(models, data)
  if (!ama?.itemId || ama.startsAt <= new Date()) return
  const [item, reminders, hosts] = await Promise.all([
    models.item.findUnique({ where: { id: ama.itemId }, select: { title: true } }),
    models.amaReminder.findMany({ where: { amaId: ama.id }, select: { userId: true } }),
    models.amaHost.findMany({ where: { amaId: ama.id }, include: { user: { select: { name: true } } }, orderBy: { createdAt: 'asc' } })
  ])
  const claimed = await claim(models, ama, 'starting')
  if (!claimed) return
  const firstHost = hosts[0]
  const hostSet = new Set(hosts.map(h => h.userId))
  for (const { userId } of reminders) {
    if (hostSet.has(userId)) continue
    await notifyAma(userId, {
      title: `the AMA with @${firstHost?.user.name ?? 'the guest'} starts soon`,
      body: item?.title ?? ama.title,
      tag: `AMA-${ama.id}`,
      url: `/items/${claimed.itemId}`
    })
  }
}

// At the start, to reminder holders and, if the AMA asks for it, the turf's
// subscribers from before it went live. Hosts aren't told about their own AMA.
export async function amaLive ({ data, models }) {
  const ama = await amaFor(models, data)
  if (!ama?.itemId || ama.endsAt <= new Date()) return
  const item = await models.item.findUnique({ where: { id: ama.itemId }, select: { title: true, userId: true } })
  const [hosts, reminders, subscribers] = await Promise.all([
    hostIds(models, ama.id),
    models.amaReminder.findMany({ where: { amaId: ama.id }, select: { userId: true } }),
    item
      ? models.$queryRaw`
          SELECT s."userId" FROM "SubSubscription" s
          WHERE s."subName" = ${AMA_TURF}
            AND s.created_at <= ${ama.startsAt}
            AND NOT EXISTS (SELECT 1 FROM "Mute" m WHERE m."muterId" = s."userId" AND m."mutedId" = ${item.userId}::INTEGER)`
      : []
  ])
  const claimed = await claim(models, ama, 'live')
  if (!claimed) return
  const recipients = claimed.notifyLive ? [...reminders, ...subscribers] : reminders
  const hostSet = new Set(hosts)
  const userIds = [...new Set(recipients.map(r => r.userId))].filter(id => !hostSet.has(id))
  for (const userId of userIds) {
    await notifyAma(userId, {
      title: `live now in ~${AMA_TURF}`,
      body: item?.title ?? ama.title,
      tag: `AMA-${ama.id}`,
      url: `/items/${claimed.itemId}`
    })
  }
}

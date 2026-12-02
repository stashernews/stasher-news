// Official AMA operations used by the admin console. Every write runs in one
// transaction and records AdminConfigChange rows (store 'ama') with the
// operator's reason.

import { randomUUID } from 'node:crypto'
import { AmaError, amaAllows, amaStatus, normalizeAma, validateAma } from './rules'
import { scheduleAmaJob } from './jobs'
import { AMA_TURF } from '@/lib/constants'
import { isNeverSeenPendingFee } from '@/lib/territoryVisibility'
import { clearItemTurfPins } from '@/api/turf-pins'

const FIELDS = ['title', 'proofUrl', 'startsAt', 'endsAt', 'freeUntil', 'pinOnPost', 'notifyLive']
// the console's names for the fields, for refusals
const LABELS = { title: 'title', proofUrl: 'proof link', startsAt: 'live from', endsAt: 'live until', freeUntil: 'free until', pinOnPost: 'pin on post', notifyLive: 'notify subscribers' }
const fmt = value => value instanceof Date ? value.toISOString() : value
// Dates within the same minute count as unchanged: the console edits whole
// minutes, and a late thread can leave seconds on the stored times.
const same = (a, b) => a instanceof Date && b instanceof Date
  ? Math.floor(a.getTime() / 60000) === Math.floor(b.getTime() / 60000)
  : (a?.getTime?.() ?? a ?? null) === (b?.getTime?.() ?? b ?? null)

function audit (tx, amaId, field, oldValue, newValue, { reason, actor, applyId }) {
  if (!reason?.trim()) throw new AmaError('a reason is required')
  return tx.adminConfigChange.create({
    data: {
      applyId: applyId ?? randomUUID(),
      actor,
      store: 'ama',
      field,
      targetId: String(amaId),
      oldValue: String(oldValue ?? ''),
      newValue: String(newValue ?? ''),
      reason: reason.trim()
    }
  })
}

// Locks and loads the AMA. The console acts on what it showed the operator:
// an AMA that changed since (another operator, or a late post moving the
// times) is refused rather than acted on.
async function mustLoad (tx, id, expectedVersion) {
  const [row] = await tx.$queryRaw`SELECT id FROM "Ama" WHERE id = ${Number(id)}::INTEGER FOR UPDATE`
  if (!row) throw new AmaError(`no AMA ${id}`)
  const ama = await tx.ama.findUnique({ where: { id: row.id }, include: { hosts: { include: { user: { select: { name: true } } } } } })
  if (expectedVersion !== ama.updatedAt.toISOString()) {
    throw new AmaError('this AMA changed since you opened it; reload it and try again')
  }
  return ama
}

// Usernames to user rows, refusing names that don't exist.
async function resolveHosts (tx, names) {
  const wanted = [...new Set((names ?? []).map(n => String(n).trim().replace(/^@/, '')).filter(Boolean))]
  if (!wanted.length) return []
  const rows = await tx.$queryRaw`SELECT id, name FROM users WHERE lower(name) = ANY(${wanted.map(n => n.toLowerCase())}::text[])`
  const found = new Set(rows.map(r => r.name.toLowerCase()))
  const missing = wanted.filter(n => !found.has(n.toLowerCase()))
  if (missing.length) throw new AmaError(`no user named ${missing.join(', ')}`)
  return rows
}

// With opts.create, creates a draft. Otherwise edits the AMA with input.id:
// the fields and host changes its shown status allows. Returns the edits it
// refused instead of failing on them.
export async function saveAma (models, input, opts) {
  const a = normalizeAma(input)
  const errors = validateAma(a)
  if (errors.length) throw new AmaError(errors.join('; '))
  return models.$transaction(async tx => {
    const hosts = await resolveHosts(tx, input.hosts)
    if (opts.create) {
      if (!hosts.length) throw new AmaError('add at least one host')
      const ama = await tx.ama.create({ data: { ...a, hosts: { create: hosts.map(h => ({ userId: h.id })) } } })
      await audit(tx, ama.id, 'create', null, `DRAFT, hosts ${hosts.map(h => h.name).join(', ')}`, opts)
      return { ama, changed: ['create'], refused: [] }
    }

    // the console sends the whole form, so a stale one would undo changes
    const existing = await mustLoad(tx, input.id, input.expectedVersion)
    const now = new Date()
    const status = amaStatus(existing, now)
    const { fields, actions } = amaAllows(existing, now)
    const changed = []
    const refused = []
    const data = {}
    for (const field of FIELDS) {
      if (same(existing[field], a[field])) continue
      if (!fields.includes(field)) { refused.push(`${LABELS[field]}: can't change while the AMA is ${status.toLowerCase()}`); continue }
      if (existing.status === 'ISSUED') {
        if (field === 'startsAt' && a.startsAt <= now) { refused.push('live from: must be in the future'); continue }
        if ((field === 'endsAt' || field === 'freeUntil') && a[field] <= now) { refused.push(`${LABELS[field]}: can't be earlier than now`); continue }
      }
      data[field] = a[field]
      changed.push(field)
    }
    // the dates after this save, accepted edits applied to the stored ones
    const merged = { ...existing, ...data }
    const mergedErrors = validateAma(merged)
    if (mergedErrors.length) throw new AmaError(mergedErrors.join('; '))

    const current = new Map(existing.hosts.map(h => [h.userId, h.user.name]))
    const wanted = new Map(hosts.map(h => [h.id, h.name]))
    const added = [...wanted].filter(([id]) => !current.has(id))
    const removed = [...current].filter(([id]) => !wanted.has(id))
    const addOk = actions.includes('addHost')
    const removeOk = actions.includes('removeHost')
    if (added.length && !addOk) refused.push(`hosts: can't add a host while the AMA is ${status.toLowerCase()}`)
    if (removed.length && !removeOk) refused.push(`hosts: can't remove a host while the AMA is ${status.toLowerCase()}`)
    const adding = addOk ? added : []
    const removing = removeOk ? removed : []
    if (current.size + adding.length - removing.length < 1) throw new AmaError('an AMA needs at least one host')

    const applyId = opts.applyId ?? randomUUID()
    for (const field of changed) {
      await audit(tx, existing.id, field, fmt(existing[field]), fmt(data[field]), { ...opts, applyId })
    }
    if (adding.length) {
      await tx.amaHost.createMany({ data: adding.map(([userId]) => ({ amaId: existing.id, userId })), skipDuplicates: true })
      await audit(tx, existing.id, 'addHost', null, adding.map(([, name]) => name).join(', '), { ...opts, applyId })
      changed.push('addHost')
    }
    if (removing.length) {
      await tx.amaHost.deleteMany({ where: { amaId: existing.id, userId: { in: removing.map(([id]) => id) } } })
      await audit(tx, existing.id, 'removeHost', removing.map(([, name]) => name).join(', '), null, { ...opts, applyId })
      changed.push('removeHost')
    }
    // host changes count as a change of the AMA's version too
    const ama = changed.length
      ? await tx.ama.update({ where: { id: existing.id }, data: { ...data, updatedAt: new Date() } })
      : existing
    if (ama.status === 'ISSUED') {
      if (data.startsAt) {
        await scheduleAmaJob(tx, 'amaStarting', ama.id, ama.startsAt)
        await scheduleAmaJob(tx, 'amaLive', ama.id, ama.startsAt)
      }
      if (adding.length) await scheduleAmaJob(tx, 'amaInvite', ama.id, ama.startsAt, adding.map(([id]) => id))
    }
    return { ama, changed, refused }
  })
}

// Announces the AMA to its hosts and schedules the reminder and live pushes.
export async function issueAma (models, id, opts) {
  return models.$transaction(async tx => {
    const ama = await mustLoad(tx, id, opts.expectedVersion)
    if (ama.status !== 'DRAFT') throw new AmaError('only a draft can be issued')
    const errors = validateAma(ama)
    if (errors.length) throw new AmaError(errors.join('; '))
    if (ama.startsAt <= new Date()) throw new AmaError('live from must be in the future')
    if (!ama.hosts.length) throw new AmaError('add at least one host')
    const turf = await tx.sub.findUnique({
      where: { name: AMA_TURF },
      select: { name: true, status: true, postTypes: true, billingStatus: true, billingPayIn: { select: { payInType: true } } }
    })
    if (!turf || turf.name !== AMA_TURF || turf.status !== 'ACTIVE' ||
      !turf.postTypes.includes('DISCUSSION') || isNeverSeenPendingFee(turf)) {
      throw new AmaError(`create the ~${AMA_TURF} turf (active, DISCUSSION, not pending its first fee) before issuing an AMA`)
    }
    const issued = await tx.ama.update({ where: { id: ama.id }, data: { status: 'ISSUED', issuedAt: new Date() } })
    await audit(tx, ama.id, 'issue', 'DRAFT', 'ISSUED', opts)
    await scheduleAmaJob(tx, 'amaInvite', ama.id, ama.startsAt)
    await scheduleAmaJob(tx, 'amaStarting', ama.id, ama.startsAt)
    await scheduleAmaJob(tx, 'amaLive', ama.id, ama.startsAt)
    return { ama: issued }
  })
}

// Calls off an AMA that hasn't gone live. A thread already posted stays up
// as a normal post, and hosts reply at the normal price from then on.
export async function cancelAma (models, id, opts) {
  return models.$transaction(async tx => {
    const ama = await mustLoad(tx, id, opts.expectedVersion)
    const status = amaStatus(ama)
    if (status !== 'WAITING' && status !== 'OPEN') throw new AmaError('only an AMA that hasn\'t gone live can be cancelled; delete a draft')
    const cancelled = await tx.ama.update({ where: { id: ama.id }, data: { status: 'CANCELLED' } })
    if (ama.itemId) {
      // the thread becomes a normal post: it gives up its pin
      await tx.$queryRaw`SELECT id FROM "Item" WHERE id = ${ama.itemId}::INTEGER FOR NO KEY UPDATE`
      await clearItemTurfPins(tx, { id: ama.itemId, subNames: [AMA_TURF] })
    }
    await audit(tx, ama.id, 'cancel', status, 'CANCELLED', opts)
    return { ama: cancelled }
  })
}

export async function deleteAma (models, id, opts) {
  return models.$transaction(async tx => {
    const ama = await mustLoad(tx, id, opts.expectedVersion)
    if (ama.itemId) throw new AmaError('an AMA that got a post stays as a record and can\'t be deleted')
    if (!amaAllows(ama).actions.includes('delete')) throw new AmaError('only a draft, cancelled AMA, or AMA whose posting window closed without a post can be deleted')
    await audit(tx, ama.id, 'delete', ama.status, 'deleted', opts)
    await tx.ama.delete({ where: { id: ama.id } })
    return { ama }
  })
}

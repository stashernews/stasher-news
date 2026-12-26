// Admin console reads and actions for official AMAs. The rules live in
// lib/ama/; this file shapes them for the console, turns rule errors into
// AdminErrors and alerts the ops channel after each change.

import { randomUUID } from 'node:crypto'
import { alert } from '@/lib/alert'
import { logError } from '@/lib/logger'
import { AdminError, validateApplyRequest } from './validate'
import { AmaError, amaAllows, amaStatus } from '@/lib/ama/rules'
import { AMA_COUNT_COLUMNS, AMA_COUNT_JOIN } from '@/lib/ama/read'
import { cancelAma, deleteAma, issueAma, saveAma } from '@/lib/ama/manage'

const ACTOR = 'ssh-tunnel'
const iso = date => date?.toISOString() ?? null

async function counts (models, ids) {
  if (!ids.length) return new Map()
  const rows = await models.$queryRaw`
    SELECT a.id,
      (SELECT count(*) FROM "AmaReminder" r WHERE r."amaId" = a.id)::int AS reminders,
      ${AMA_COUNT_COLUMNS}
    FROM "Ama" a
    ${AMA_COUNT_JOIN}
    WHERE a.id = ANY(${ids}::int[])`
  return new Map(rows.map(r => [r.id, r]))
}

function view (ama, c) {
  const { fields, actions } = amaAllows(ama)
  return {
    id: ama.id,
    title: ama.title,
    status: amaStatus(ama),
    startsAt: iso(ama.startsAt),
    endsAt: iso(ama.endsAt),
    freeUntil: iso(ama.freeUntil),
    proofUrl: ama.proofUrl,
    pinOnPost: ama.pinOnPost,
    notifyLive: ama.notifyLive,
    issuedAt: iso(ama.issuedAt),
    itemId: ama.itemId,
    hosts: ama.hosts.map(h => h.user.name),
    reminders: c?.reminders ?? 0,
    questions: c?.questions ?? 0,
    answered: c?.answered ?? 0,
    editable: fields,
    actions,
    version: iso(ama.updatedAt)
  }
}

const INCLUDE = { hosts: { include: { user: { select: { name: true } } }, orderBy: { createdAt: 'asc' } } }

export async function readAdminAmas (models) {
  const amas = await models.ama.findMany({ include: INCLUDE, orderBy: [{ startsAt: 'desc' }, { id: 'desc' }] })
  const byId = await counts(models, amas.map(a => a.id))
  return amas.map(a => view(a, byId.get(a.id)))
}

export async function readAdminAma (models, id) {
  const ama = await models.ama.findUnique({ where: { id: Number(id) }, include: INCLUDE })
  if (!ama) return null
  return view(ama, (await counts(models, [ama.id])).get(ama.id))
}

// Runs one change with a shared audit id, then alerts the ops channel.
async function apply (summary, reason, change) {
  validateApplyRequest({ reason, changes: [{ key: 'ama' }] })
  const applyId = randomUUID()
  let result
  try {
    result = await change({ reason, actor: ACTOR, applyId })
  } catch (error) {
    if (error instanceof AmaError) throw new AdminError('VALIDATION_ERROR', error.message)
    throw error
  }
  const text = typeof summary === 'function' ? summary(result) : summary
  if (text == null) return { result, applyId: '', applied: false, alertDelivered: false, error: null }
  let alertDelivered = false
  try {
    alertDelivered = await alert('warn', 'AMA changed', `${text}. Reason: ${reason.trim()}. Audit: ${applyId}`, { dedupeKey: applyId }) === true
  } catch (err) {
    logError({ applyId, errorClass: err?.name || 'Error' }, 'admin ama alert failed')
  }
  return { result, applyId, applied: true, alertDelivered, error: null }
}

export async function saveAdminAma (models, { input, create, reason }) {
  const { result, ...status } = await apply(
    r => r.changed.length ? `AMA ${r.ama.id} "${r.ama.title}": ${create ? 'created as a draft' : `saved ${r.changed.join(', ')}`}` : null,
    reason, opts => saveAma(models, input, { ...opts, create }))
  return { ...status, id: result.ama.id, refused: result.refused }
}

export async function adminAmaAction (models, { id, action, reason, expectedVersion }) {
  const actions = {
    ISSUE: [r => `AMA ${r.ama.id} "${r.ama.title}": issued, hosts notified`, opts => issueAma(models, id, { ...opts, expectedVersion })],
    CANCEL: [r => `AMA ${r.ama.id} "${r.ama.title}": cancelled`, opts => cancelAma(models, id, { ...opts, expectedVersion })],
    DELETE: [r => `AMA ${r.ama.id} "${r.ama.title}": deleted`, opts => deleteAma(models, id, { ...opts, expectedVersion })]
  }
  if (!actions[action]) throw new AdminError('VALIDATION_ERROR', 'unknown action')
  const { result, ...status } = await apply(actions[action][0], reason, actions[action][1])
  return { ...status, id: result.ama.id }
}

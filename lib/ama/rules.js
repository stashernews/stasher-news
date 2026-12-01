// Rules shared by the admin console, the API and the worker for official AMA
// events. DRAFT and CANCELLED are stored; an issued AMA is waiting, open,
// live or ended depending on the clock and whether its thread exists.

export const MAX_TITLE_LENGTH = 120
export const DEFAULT_GRACE_MS = 30 * 60 * 1000
export const STARTING_NOTICE_MS = 15 * 60 * 1000
// A host can post the thread from 15 minutes before the scheduled start until
// an hour after the scheduled end.
export const POST_OPENS_BEFORE_MIN = 15
export const POST_CLOSES_AFTER_MIN = 60
export const postOpensAt = ama => new Date(new Date(ama.startsAt).getTime() - POST_OPENS_BEFORE_MIN * 60000)
export const postClosesAt = ama => new Date(new Date(ama.endsAt).getTime() + POST_CLOSES_AFTER_MIN * 60000)

export class AmaError extends Error {}

export function amaStatus (ama, now = new Date()) {
  if (ama.status !== 'ISSUED') return ama.status
  // without a thread it waits for the post until the posting window closes
  if (!ama.itemId) return now >= postClosesAt(ama) ? 'ENDED' : 'WAITING'
  if (now >= ama.endsAt) return 'ENDED'
  if (now < ama.startsAt) return 'OPEN'
  return 'LIVE'
}

const toDate = value => value == null || value === '' ? null : new Date(value)

export function normalizeAma (input) {
  const endsAt = toDate(input.endsAt)
  const freeUntil = toDate(input.freeUntil) ?? (endsAt && !Number.isNaN(endsAt.getTime())
    ? new Date(endsAt.getTime() + DEFAULT_GRACE_MS)
    : null)
  const proofUrl = String(input.proofUrl ?? '').trim()
  return {
    title: String(input.title ?? '').trim(),
    startsAt: toDate(input.startsAt),
    endsAt,
    freeUntil,
    proofUrl: proofUrl || null,
    pinOnPost: input.pinOnPost !== false,
    notifyLive: input.notifyLive !== false
  }
}

function isHttpUrl (value) {
  try {
    const url = new URL(value)
    return url.protocol === 'https:' || url.protocol === 'http:'
  } catch {
    return false
  }
}

export function validateAma (a) {
  const errors = []
  const bad = d => !d || Number.isNaN(d.getTime())
  if (!a.title || a.title.length > MAX_TITLE_LENGTH) errors.push(`title must be 1-${MAX_TITLE_LENGTH} characters`)
  if (bad(a.startsAt)) errors.push('live from is missing or invalid')
  if (bad(a.endsAt)) errors.push('live until is missing or invalid')
  if (bad(a.freeUntil)) errors.push('free until is invalid')
  if (!errors.length) {
    if (a.endsAt <= a.startsAt) errors.push('live until must be after live from')
    if (a.freeUntil < a.endsAt) errors.push('free until can\'t be before live until')
  }
  if (a.proofUrl && !isHttpUrl(a.proofUrl)) errors.push('proof link must be an http(s) url')
  return errors
}

// What each shown status allows, for the admin console to enable. The admin
// operations enforce the same table.
const ALLOWS = {
  DRAFT: { fields: ['title', 'proofUrl', 'startsAt', 'endsAt', 'freeUntil', 'pinOnPost', 'notifyLive'], actions: ['issue', 'delete', 'addHost', 'removeHost'] },
  WAITING: { fields: ['title', 'proofUrl', 'startsAt', 'endsAt', 'freeUntil', 'pinOnPost', 'notifyLive'], actions: ['cancel', 'addHost', 'removeHost'] },
  OPEN: { fields: ['title', 'proofUrl', 'startsAt', 'endsAt', 'freeUntil', 'notifyLive'], actions: ['cancel', 'addHost', 'removeHost'] },
  LIVE: { fields: ['title', 'proofUrl', 'endsAt', 'freeUntil'], actions: ['addHost'] },
  ENDED: { fields: [], actions: ['delete'] },
  CANCELLED: { fields: [], actions: ['delete'] }
}

export function amaAllows (ama, now = new Date()) {
  const { fields, actions } = ALLOWS[amaStatus(ama, now)]
  // an AMA that got a post stays as a record
  return { fields: [...fields], actions: actions.filter(a => !(a === 'delete' && ama.itemId)) }
}

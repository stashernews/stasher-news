export const PENDING_NOSTR_CROSSPOST_KEY = 'pending-nostr-crossposts'
export const PENDING_NOSTR_CROSSPOST_MAX_AGE_MS = 26 * 60 * 60 * 1000
export const PENDING_NOSTR_CROSSPOST_CAP = 20
export const PENDING_NOSTR_LINK_MAX_ATTEMPTS = 5
export const PENDING_NOSTR_CROSSPOST_EVENT = 'sn:pending-nostr-crosspost'

const inFlightItemIds = new Set()

function readAll (storage) {
  if (!storage) return []
  try {
    const raw = storage.getItem(PENDING_NOSTR_CROSSPOST_KEY)
    const parsed = raw ? JSON.parse(raw) : []
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

function writeAll (storage, entries) {
  if (!storage) return false
  try {
    storage.setItem(PENDING_NOSTR_CROSSPOST_KEY, JSON.stringify(entries))
    return true
  } catch {
    return false
  }
}

export function getBrowserLocalStorage () {
  if (typeof window === 'undefined') return null
  try {
    return window.localStorage || null
  } catch {
    return null
  }
}

export function notifyPendingCrosspostChanged () {
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') return
  try {
    window.dispatchEvent(new window.Event(PENDING_NOSTR_CROSSPOST_EVENT))
  } catch {}
}

export function recordPendingCrosspost (storage, entry, { now = Date.now() } = {}) {
  if (!storage || !entry?.itemId || !entry?.signedEvent) return false
  const itemId = String(entry.itemId)
  const userId = String(entry.userId ?? '')
  const existing = readAll(storage).filter(e =>
    String(e.itemId) !== itemId &&
    (now - Number(e.at || 0)) < PENDING_NOSTR_CROSSPOST_MAX_AGE_MS
  )
  const next = [
    ...existing,
    {
      itemId,
      userId,
      signedEvent: entry.signedEvent,
      relays: Array.isArray(entry.relays) ? entry.relays : [],
      noteId: entry.noteId || null,
      published: Boolean(entry.published),
      linkAttempts: Number(entry.linkAttempts || 0),
      at: now
    }
  ].slice(-PENDING_NOSTR_CROSSPOST_CAP)
  const saved = writeAll(storage, next)
  if (saved) notifyPendingCrosspostChanged()
  return saved
}

export function markPendingCrosspostPublished (storage, itemId, noteId) {
  if (!storage || itemId == null) return null
  const target = String(itemId)
  const all = readAll(storage)
  const index = all.findIndex(e => String(e.itemId) === target)
  if (index === -1) return null
  const existing = all[index]
  const updated = {
    ...existing,
    published: true,
    noteId: noteId || existing.noteId || null,
    linkAttempts: Number(existing.linkAttempts || 0) + 1
  }
  const next = [...all]
  next[index] = updated
  return writeAll(storage, next) ? updated : null
}

export function readPendingCrossposts (storage, userId, { now = Date.now() } = {}) {
  const all = readAll(storage)
  const fresh = all.filter(e => (now - Number(e.at || 0)) < PENDING_NOSTR_CROSSPOST_MAX_AGE_MS)
  if (fresh.length !== all.length) {
    writeAll(storage, fresh)
  }
  if (userId == null) return fresh
  return fresh.filter(e => String(e.userId) === String(userId))
}

export function removePendingCrosspost (storage, itemId) {
  if (!storage || itemId == null) return
  const target = String(itemId)
  const next = readAll(storage).filter(e => String(e.itemId) !== target)
  writeAll(storage, next)
}

export function getPendingCrosspost (storage, itemId, userId, options) {
  const target = String(itemId)
  return readPendingCrossposts(storage, userId, options).find(e => String(e.itemId) === target) || null
}

export function claimInFlightCrosspost (itemId) {
  const key = String(itemId)
  if (inFlightItemIds.has(key)) return false
  inFlightItemIds.add(key)
  return true
}

export function releaseInFlightCrosspost (itemId) {
  inFlightItemIds.delete(String(itemId))
}

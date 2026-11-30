import { isUniqueViolation } from '@/lib/error'
import { alert } from '@/lib/alert'

// Fixed classification for a failed claim write, the same shape as
// rawLookupCategory: only well-known typed codes are surfaced — Prisma's
// transaction and connection codes, and the Postgres SQLSTATEs a Serializable
// claim transaction raises (a raw statement reports its SQLSTATE in meta.code,
// under P2010) — and everything else collapses to CLAIM_WRITE_FAILED, so
// arbitrary exception text (SQL, bound values, connection strings) never
// reaches operator alerts.
export const CLAIM_WRITE_ERROR_CATEGORIES = new Set([
  'P2034', // the transaction failed due to a write conflict or a deadlock
  'P2028', // transaction API error (expired, closed, or failed to commit)
  'P2024', // timed out fetching a connection from the pool
  'P1001', 'P1008', 'P1017', // cannot reach the database; operations timed out; connection closed
  '40001', '40P01', '55P03' // serialization failure; deadlock detected; lock not available
])
export function claimWriteCategory (err) {
  for (const code of [err?.code, err?.meta?.code, err?.cause?.code]) {
    if (CLAIM_WRITE_ERROR_CATEGORIES.has(code)) return code
  }
  return 'CLAIM_WRITE_FAILED'
}

// Is the hash credited to another tip? The fact the DETECTED claim's catch
// folds on: an ObservedTip row carrying the hash under a different id, the
// same predicate as the claim's NOT EXISTS guard.
export async function hashCreditedToAnotherTip (models, tipId, txHash) {
  const row = await models.observedTip.findFirst({
    where: { txHash, id: { not: tipId } },
    select: { id: true }
  })
  return row != null
}

export const RECEIPT_WRITE_FAILED = 'TIP_RECEIPT_WRITE_FAILED'

function collision (tipId, txHash) {
  alert('warn', 'tip txHash collision refused',
    `tip ${tipId} receipt replayed tx ${txHash} already credited to another tip — no-op`,
    { dedupeKey: `tip-collision-${txHash}` })
  return { recorded: false, reason: 'collision' }
}

function writeFailed (tipId) {
  alert('warn', 'tip receipt record failed',
    `tip ${tipId}: ${RECEIPT_WRITE_FAILED} — receipt not recorded; not claimed this run`,
    { dedupeKey: 'tip-receipt-record-failed' })
  return { recorded: false, reason: 'write-failed' }
}

function receiptOf (row) {
  return {
    txHash: row.txHash ?? null,
    height: row.height ?? null,
    piconeros: row.piconeros ?? null,
    amountVerifiedAt: row.amountVerifiedAt ?? null
  }
}

function sameHash (a, b) {
  return a != null && b != null && String(a).toLowerCase() === String(b).toLowerCase()
}

// Strictly stronger evidence, per the stored receipt contract: an amount stamp
// that was missing, or a height that was missing, may be added — never removed,
// and never the stored amount (the amount is bound to the hash and stands).
function strongerEvidence (stored, next) {
  const amountAdded = stored.amountVerifiedAt == null && next.amountVerifiedAt != null
  const heightAdded = stored.height == null && next.height != null
  return amountAdded || heightAdded
}

// Record a verified receipt for a PENDING tip in its own committed write,
// before claiming a verified payment. The write carries the duplicate-txHash
// guard, so the receipt can never steal another tip's hash; a failed claim
// afterwards leaves this writing intact and the reconciler retries the credit
// from the stored values alone.
//
// The stored receipt is the single source of truth. The row is locked in the
// recording transaction, and the decision is made against its CURRENT values:
// the first verified receipt wins. A different hash is never a replacement; the
// same hash is only upgraded with strictly stronger evidence (a newly non-null
// amount stamp or height). An upgrade stores the verified amount the stamp
// vouches for, together with the height and the stamp, so a provisional
// callback amount can never get stamped as verified. Every caller must claim
// with `receipt.receipt`, not with its own candidate tuple.
//
// `allowUpgrade` (default true) gates the same-hash upgrade. The reconciler's
// verified evidence owns it; the webhook passes false, so a callback can only
// make the FIRST record and never rewrites a receipt that committed after its
// pre-read — an existing receipt is returned unchanged.
//
// Return contract:
//   { recorded: true, receipt }                       — newly recorded
//   { recorded: true, upgraded: true, receipt }       — stronger evidence stored
//                                                       (verified amount/stamp/height)
//   { recorded: true, existing: true, receipt }       — stored receipt wins
//   { recorded: false, reason: 'terminal', state }    — no longer PENDING
//   { recorded: false, reason: 'collision' }          — another tip owns the hash
//   { recorded: false, reason: 'unverified' }         — insufficient evidence for a new receipt
//   { recorded: false, reason: 'write-failed' }       — DB error; safe to retry
//
// A 0-row insert is classified by fact, never by error text: the row is PENDING
// and free, so ask which row owns the hash. A txHash unique violation is the
// one error that can also mean the collision, so it asks the same question.
export async function recordTipReceipt ({ models, tipId, txHash, height = null, piconeros, amountVerifiedAt = null, allowUpgrade = true }) {
  const next = {
    txHash: txHash ?? null,
    height: height ?? null,
    piconeros,
    amountVerifiedAt: amountVerifiedAt ?? null
  }

  let result
  try {
    result = await models.$transaction(async tx => {
      // Lock the row: the receipt decision and every write below read from this
      // snapshot, so a concurrent claim/receipt writer cannot interleave.
      const [row] = await tx.$queryRaw`
        SELECT id, state, "receiptRecordedAt", "txHash", height, piconeros, "amountVerifiedAt"
        FROM "ObservedTip"
        WHERE id = ${tipId}
        FOR UPDATE`
      if (!row || row.state !== 'PENDING') {
        return { recorded: false, reason: 'terminal', state: row?.state ?? null }
      }

      if (row.receiptRecordedAt != null) {
        const stored = receiptOf(row)
        if (!allowUpgrade || !sameHash(stored.txHash, next.txHash) || !strongerEvidence(stored, next)) {
          // The first verified receipt wins: a different hash is never a
          // replacement, weaker evidence never downgrades the stored tuple, and
          // a caller without the upgrade right (the webhook) never modifies it.
          return { recorded: true, existing: true, receipt: stored }
        }
        // Strictly stronger: add what was missing, never drop a stored value.
        // The upgrade carries verified evidence (the webhook cannot upgrade at
        // all — allowUpgrade is false there), so it stores the verified amount
        // together with the stamp: the tuple the stamp vouches for is the one
        // bound to the hash, and the confirm-time chain check compares that
        // amount instead of excluding a genuine tip as a mismatch. A
        // height-only record (no stamp) never touches the amount.
        const upgraded = {
          txHash: next.txHash,
          height: next.height ?? stored.height,
          piconeros: next.amountVerifiedAt != null ? next.piconeros : stored.piconeros,
          amountVerifiedAt: next.amountVerifiedAt ?? stored.amountVerifiedAt
        }
        const affected = await tx.$executeRaw`
          UPDATE "ObservedTip"
          SET height = ${upgraded.height}, piconeros = ${upgraded.piconeros},
              "amountVerifiedAt" = ${upgraded.amountVerifiedAt}
          WHERE id = ${tipId} AND state = 'PENDING'
            AND "txHash" = ${next.txHash} AND "receiptRecordedAt" IS NOT NULL`
        if (affected > 0) return { recorded: true, upgraded: true, receipt: upgraded }
        return writeFailed(tipId)
      }

      if (!next.txHash || next.amountVerifiedAt == null || next.piconeros == null || next.piconeros <= 0n) {
        return { recorded: false, reason: 'unverified' }
      }

      const affected = await tx.$executeRaw`
        UPDATE "ObservedTip"
        SET "receiptRecordedAt" = NOW(), "txHash" = ${next.txHash}, height = ${next.height},
            piconeros = ${next.piconeros}, "amountVerifiedAt" = ${next.amountVerifiedAt}
        WHERE id = ${tipId} AND state = 'PENDING'
          AND "receiptRecordedAt" IS NULL
          AND NOT EXISTS (
            SELECT 1 FROM "ObservedTip" o
            WHERE o."txHash" = ${next.txHash} AND o.id <> ${tipId}
          )`
      if (affected > 0) return { recorded: true, receipt: next }
      // Linked and PENDING without a receipt, so only the duplicate-hash guard
      // can have matched nothing. Ask the fact outside this transaction.
      return { classify: 'collision' }
    })
  } catch (err) {
    if (isUniqueViolation(err)) {
      try {
        if (await hashCreditedToAnotherTip(models, tipId, next.txHash)) return collision(tipId, next.txHash)
      } catch {}
    }
    return writeFailed(tipId)
  }

  if (result.classify === 'collision') {
    try {
      if (await hashCreditedToAnotherTip(models, tipId, next.txHash)) return collision(tipId, next.txHash)
    } catch {
      return writeFailed(tipId)
    }
    // PENDING and the hash is free, yet the guarded write matched nothing: a
    // transient state, treated like a failed write (nothing is claimed).
    return writeFailed(tipId)
  }
  return result
}

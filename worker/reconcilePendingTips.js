import { Prisma } from '@prisma/client'
import { lwsClient } from '@/api/monero/lwsClient'
import { daemonClient } from '@/api/monero/daemonClient'
import { decryptViewKey } from '@/api/monero/viewkey'
import { createReconciliationCheckpoint, scanRawPaymentIds, prioritizeRecentTransactions } from '@/worker/reconciliationScan'
import { getReconciliationRawReader } from '@/worker/reconciliationRawTransactions'
import { applyTipDetected } from '@/api/monero/ranking'
import { parsePiconeros } from '@/api/monero/receiptVerification'
import { shouldExcludeTip, resolveItemSubName } from '@/api/monero/selfTip'
import { claimWriteCategory, hashCreditedToAnotherTip, recordTipReceipt } from '@/api/monero/tipReceipt'
import { RECONCILE_PENDING_AGE_MS, PENDING_EXPIRY_MS, PENDING_EXPIRY_BACKSTOP_MS, CHAIN_TIP_MAX_AGE_MS } from '@/lib/constants'
import { alert } from '@/lib/alert'
import { moneroPendingTips, moneroTipsRecoveredTotal, moneroTipsExpiredTotal } from '@/lib/metrics'

// reconcilePendingTips — recover tips stranded in PENDING by a missed 0-conf webhook.
//
// A tip is PENDING from initiateTip until the lws 0-conf callback flips it DETECTED. If
// that callback is lost (app downtime, network), confirmFinalizer will NEVER mature it
// (it only scans DETECTED rows). This job, every 2 min (cron-owned —
// pgboss.schedule row reconcilePendingTips, */2 * * * *), finds PENDING tips
// older than RECONCILE_PENDING_AGE_MS, re-scans the author account via lws
// get_address_txs, and if the payment_id is on chain, performs the same PENDING->DETECTED
// transition the webhook receiver would have (atomic claim + applyTipDetected). Tips that
// were never paid are marked EXPIRED after PENDING_EXPIRY_MS once the lws scan is
// current with the chain tip (Pass 3), or at PENDING_EXPIRY_BACKSTOP_MS
// regardless. Expiry does not delete anything: it bounds the PENDING pool, not
// table growth.
//
// PROOF OUTLIVES A FAILED CLAIM. A proven tip's credit can be lost when the
// claim write fails (serialization, ranking apply, connection): the claim
// transaction rolls back to PENDING, and a later run may not be able to obtain
// the same evidence again (monerod runs with --prune-blockchain; the raw
// reader's cache does not survive a restart). The verified receipt is therefore
// written durably first (receiptRecordedAt + txHash/height/piconeros/
// amountVerifiedAt), before claiming a verified payment. A non-null
// receiptRecordedAt means the receipt is committed: no expiry path may touch
// the row, and the next run retries the credit from the stored values alone.
// That immunity is conditional on the write: a receipt write that FAILS leaves
// no marker (the receipt-write failure window), so nothing is durable yet and a
// later expiry can still take the row.
//
// Three outcomes stay distinct. NO EVIDENCE (daemon/view-key failure, a
// partial raw response) is "not established now": it defers the expiry decision
// for tips younger than the backstop, and the backstop still expires them (a
// PENDING tip with no recorded receipt is not protected from expiry by an
// evidence failure). KNOWN EVIDENCE (a verified receipt) is retried from that
// receipt and the stored marker keeps every expiry path off it — provided the
// receipt write committed. A FAILED WRITE after the evidence is known is
// neither an evidence failure nor an expiry reason for the current run: the tip
// keeps its state, is held out in memory, and the next run finishes the credit
// from a committed receipt; without one, it is back to the ordinary evidence
// and expiry rules. Claims are isolated per tip, so one failed write no longer
// stops the next tip or the next account.
//
// Race safety: a tip could be recovered here AND by a belated webhook at the same instant.
// The recovery uses an atomic conditional UPDATE (... WHERE state = 'PENDING') inside a
// Serializable transaction: exactly one flipper wins (rowCount > 0) and only it applies the
// ranking delta — so the tip is never double-counted. This is the same idempotency contract
// the webhook receiver relies on, made race-proof via the conditional claim.
//
// get_address_txs returns the full history when sinceBlockHash is null, so this re-scan is
// exhaustive for the account (the job is infrequent + state-filtered to PENDING, so the
// cost is bounded by the number of accounts with stranded tips, not all accounts).
//
// WRONG-PID FALLBACK (mainnet incident 2026-09-12):
// monero-lws decrypts a tx's encrypted payment id ONCE — with the derivation of the
// FIRST registered account that matches an output — and stores those bytes on every
// matching account's row. When both sender and recipient are lws-registered (payer
// change output) and the sender scans first (a reorg reset re-sorts accounts into
// exactly that order), the recipient's row carries the SENDER-side decryption: the
// webhook never fires and the pid-keyed match finds nothing. For unmatched PENDING
// tips, the fallback fetches the raw txs from monerod and decrypts the encrypted
// pid with the RECIPIENT's view key (api/monero/pidDecrypt.js) — the same ECDH
// the sender's wallet used — then claims through the identical state machine. A
// fallback match is cryptographic proof of payment: only the view-key holder can
// compute the mask. Daemon/view-key failures never abort the run and DEFER the
// expiry decision for that account's unmatched tips younger than the backstop
// (a paid tip must not be expired because a lookup was down); past the backstop
// — and for any PENDING tip with no recorded receipt — the backstop still
// expires it, and the next 2-min run retries in the meantime. INCOMPLETE
// raw evidence defers just the same: a response missing candidate hashes is
// "not established now", never proof of nonpayment — proven matches still
// claim, the unmatched remainder stays PENDING (until the backstop).
//
// Two failures of the account pass itself are kept apart too. A scan that
// FAILS (lws down after its retries, an undecryptable view key) never aborts
// the run: that account is simply not scanned this run, only its tips past the
// backstop expire, and the other accounts proceed. A claim WRITE that fails
// (serialization, apply, connection) once a tip is proven is handled per tip:
// its receipt is already recorded, so it keeps its state and the next run
// retries it, while the account's other unmatched tips (which have no receipt)
// still reach expiry.

// Alert tiers: recoveries ARE missed webhooks (unpaid checkouts can never be
// recovered — nothing on chain to find), so the operator page fires on the
// post-scan recovered count, never on the raw PENDING pool. Small batches are
// a blip (deploy window with exhausted lws retries); large batches mean a
// systemic webhook outage. Wrong-pid fallback recoveries page separately:
// they mean lws's stored rows are corrupt, not that webhooks were missed.
const RECONCILE_RECOVERED_WARN = Number(process.env.RECONCILE_RECOVERED_WARN) || 1
const RECONCILE_RECOVERED_CRITICAL = Number(process.env.RECONCILE_RECOVERED_CRITICAL) || 10

// An account's scan counts as current when lws has scanned to within this many
// blocks of the cached monerod chain tip (normal scanner lag is 0-1 blocks).
const SCAN_LAG_TOLERANCE_BLOCKS = 3

// Fixed classification for raw-lookup failures. Only the reader's typed codes
// are surfaced; every other failure (transport/HTTP/RPC/view-key) collapses to
// RAW_LOOKUP_FAILED, so arbitrary exception text — which can embed view-key
// material or raw payloads — never reaches operator alerts.
const RAW_LOOKUP_ERROR_CATEGORIES = new Set([
  'DAEMON_TIMEOUT',
  'RAW_SCAN_BUDGET_EXHAUSTED',
  'RAW_EVIDENCE_RESPONSE_INVALID'
])

function rawLookupCategory (err) {
  return err && RAW_LOOKUP_ERROR_CATEGORIES.has(err.code) ? err.code : 'RAW_LOOKUP_FAILED'
}

// Fixed classification for a failed claim write lives in tipReceipt.js with
// the receipt writer: the same categorisation is used by the webhook's claim
// failure path, so arbitrary exception text never reaches operator alerts.

// Fixed classification for a failed account scan. The lws client's errors are
// class-typed rather than code-typed, so the class names it assigns are the
// codes; every other failure (the view-key envelope, response validation, a
// non-error rejection) collapses to LWS_SCAN_FAILED. Never the raw text.
const SCAN_ERROR_CATEGORIES = new Map([
  ['LwsHttpError', 'LWS_HTTP_ERROR'],
  ['LwsTimeoutError', 'LWS_TIMEOUT'],
  ['LwsNetworkError', 'LWS_NETWORK_ERROR']
])
function scanFailureCategory (err) {
  return SCAN_ERROR_CATEGORIES.get(err?.name) ?? 'LWS_SCAN_FAILED'
}

// Alert with a fixed category, never raw database error text.
function alertClaimWriteFailure (err, tipId) {
  alert('warn', 'tip claim write failed',
    `${claimWriteCategory(err)} — tip ${tipId}: next run retries`,
    { dedupeKey: 'tip-claim-write-failed' })
}

// The atomic PENDING claim shared by the pid-keyed pass and the raw-decrypt
// fallback: DETECTED or EXCLUDED, exactly-once vs the webhook and each other.
async function claimTip ({ models, apply, tip, tx, amount, direct, isExcluded }) {
  const collisionNoop = () => {
    alert('warn', 'tip txHash collision refused',
      `tip ${tip.id} recovery replayed tx ${tx.hash} already credited to another tip — no-op`,
      { dedupeKey: `tip-collision-${tx.hash}` })
    return { recovered: false, excluded: false, collision: true }
  }

  try {
    if (isExcluded) {
      // Direct self-tips are excluded regardless of the transaction. A
      // transaction-specific exclusion requires a hash this tip can claim.
      let excluded = false
      await models.$transaction(async (txdb) => {
        // Atomic conditional claim: only the first flipper (us or the
        // webhook) wins. EXCLUDED is terminal — no apply, no streaks. The
        // receiptRecordedAt IS NULL anchor: a receipted row already passed the
        // self-send check when the receipt was written, so a stale snapshot
        // (the row is not actually un-receipted) cannot terminalize it.
        const claimed = await txdb.$executeRaw`
          UPDATE "ObservedTip"
          SET state = 'EXCLUDED', "exclusionReason" = ${direct ? 'DIRECT_SELF_TIP' : 'SELF_SEND'}::"TipExclusionReason",
              "txHash" = CASE WHEN EXISTS (
                SELECT 1 FROM "ObservedTip" o
                WHERE o."txHash" = ${tx.hash} AND o.id <> ${tip.id}
              ) THEN "txHash" ELSE ${tx.hash} END,
              height = ${tx.height ?? null}, piconeros = ${amount}, confirmations = 0
          WHERE id = ${tip.id} AND state = 'PENDING' AND "receiptRecordedAt" IS NULL
            AND (${direct} OR NOT EXISTS (
              SELECT 1 FROM "ObservedTip" o
              WHERE o."txHash" = ${tx.hash} AND o.id <> ${tip.id}
            ))`
        if (claimed > 0) {
          const subName = await resolveItemSubName(tip.postId, txdb)
          await txdb.abuseSignal.create({
            data: {
              kind: direct ? 'SELF_TIP_EXCLUDED' : 'SELF_SEND_EXCLUDED',
              subjectUserId: tip.post?.userId,
              actorUserId: tip.tipperId ?? null,
              tipId: tip.id,
              postId: tip.postId,
              subName,
              piconeros: amount,
              txHash: tx.hash,
              paymentId: tip.paymentId,
              details: direct
                ? undefined
                : { note: 'amount recorded as lws reported it (change-output inflation possible)' }
            }
          })
          excluded = true
        }
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable })
      if (!excluded && !direct && await hashCreditedToAnotherTip(models, tip.id, tx.hash)) return collisionNoop()
      return { excluded }
    }
    // Claim the recorded hash without rewriting its receipt. Rank by the
    // amount returned by UPDATE, which may have changed since the caller read it.
    // paidAt is the recovery time: later than the payment after a missed
    // webhook, never earlier.
    let recovered = false
    await models.$transaction(async (txdb) => {
      const claimed = await txdb.$queryRaw`
        UPDATE "ObservedTip"
        SET state = 'DETECTED', confirmations = 0, "paidAt" = NOW()
        WHERE id = ${tip.id} AND state = 'PENDING'
          AND "receiptRecordedAt" IS NOT NULL
          AND "txHash" = ${tx.hash}
          AND NOT EXISTS (
            SELECT 1 FROM "ObservedTip" o
            WHERE o."txHash" = ${tx.hash} AND o.id <> ${tip.id}
          )
        RETURNING "piconeros"`
      if (claimed.length > 0) {
        const rankDelta = await apply(tip.postId, tip.tipperId, claimed[0].piconeros, txdb)
        await txdb.$executeRaw`
          UPDATE "ObservedTip" SET "rankPiconeros" = ${rankDelta}
          WHERE id = ${tip.id} AND state = 'DETECTED'`
        recovered = true
      }
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable })
    return { recovered }
  } catch (err) {
    if (isExcluded && direct) throw err
    // Ranking and abuse-signal writes can also violate uniqueness. A
    // concurrent hash claim may instead fail with a serialization error.
    // Check ownership rather than inferring a collision from the error.
    let collision
    try {
      collision = await hashCreditedToAnotherTip(models, tip.id, tx.hash)
    } catch {
      throw err
    }
    if (collision) return collisionNoop()
    throw err
  }
}

// One account's wrong-pid pass: match unmatched PENDING tips against the
// recipient-side decryption of every scanned tx's encrypted pid. Returns claim
// counts + the set of tip ids THIS pass claimed (so the caller does not expire
// them) + the ids of proven tips whose receipt write failed (also never
// expired) + `complete`: every candidate hash had usable raw evidence right
// now. THROWS on daemon/view-key failure so the caller can defer the expiry
// decision for tips younger than the backstop (a paid tip must never be expired
// because a lookup failed; a PENDING tip with no receipt is still expired at the
// backstop). Claim failures are NOT thrown: they are per tip, and the receipt
// written before the claim makes the credit durable for the next run.
async function recoverByRawDecrypt ({ models, apply, rawReader, account, transactions, tips, incompleteTipIds, checkpoint }) {
  const pendingByPid = new Map()
  for (const tip of tips) {
    const pid = String(tip.paymentId).toLowerCase()
    if (!pendingByPid.has(pid)) pendingByPid.set(pid, new Set())
    pendingByPid.get(pid).add(tip)
  }
  const rowByHash = new Map()
  for (const row of prioritizeRecentTransactions(transactions || [], tips)) {
    if (!row.hash) continue
    const h = String(row.hash).toLowerCase()
    if (!rowByHash.has(h)) rowByHash.set(h, row)
  }
  // Candidate txs: scan rows whose served pid matches none of OUR pending
  // pids (a row whose pid matched was handled by the pid-keyed pass above).
  const candidateHashes = []
  for (const [h, row] of rowByHash) {
    if (!pendingByPid.has(String(row.payment_id ?? '').toLowerCase())) candidateHashes.push(h)
  }
  // Zero candidates is a COMPLETE pass: there is nothing this account could
  // still prove. No RPC, no deferral — the caller's expiry pass runs.
  if (!candidateHashes.length) {
    return { recovered: 0, excluded: 0, claimedTipIds: new Set(), protectedTipIds: new Set(), complete: true }
  }

  const startedAt = Date.now()
  const { raws, missingHashes, stats } = await rawReader.read(candidateHashes)
  // Safe acquisition summary: counts + elapsed only, never hashes/keys/payloads.
  console.log(`reconcilePendingTips: raw acquisition summary account=${account.id} requested=${stats.requested} cached=${stats.cached} fetched=${stats.fetched} missing=${missingHashes.length} batches=${stats.batches} retries=${stats.retries} elapsedMs=${Date.now() - startedAt}`)
  // Only decrypt when there is evidence to decrypt: an all-missing response
  // is classified as INCOMPLETE (defer), regardless of the view-key envelope
  // — with zero raws there is nothing a view key could prove.
  const viewKeyHex = raws.length > 0 ? decryptViewKey(account.viewKey) : null

  let recovered = 0
  let excluded = 0
  const claimedTipIds = new Set()
  const protectedTipIds = new Set()
  // Try each candidate in scan order. Keep looking after a hash collision,
  // but stop decrypting once every tip has a disposition for this run.
  for await (const { raw, pids } of scanRawPaymentIds(raws, viewKeyHex, checkpoint)) {
    const row = rowByHash.get(String(raw.hash).toLowerCase())
    if (!row) continue
    for (const pid of new Set(pids)) {
      const pending = pendingByPid.get(pid)
      if (!pending) continue
      for (const tip of pending) {
        if (await tryCandidate(tip, row)) pending.delete(tip)
      }
      if (!pending.size) pendingByPid.delete(pid)
    }
    if (!pendingByPid.size) break
  }
  // A partial response still yields every positively proven claim above.
  const complete = claimedTipIds.size === tips.length || missingHashes.length === 0
  return { recovered, excluded, claimedTipIds, protectedTipIds, complete }

  async function tryCandidate (tip, row) {
    const amount = parsePiconeros(row.piconeros)
    const direct = tip.tipperId != null && tip.tipperId === tip.post?.userId
    const isExcluded = shouldExcludeTip({ tipperId: tip.tipperId, postUserId: tip.post?.userId, account, tx: row })
    if (isExcluded) {
      try {
        const out = await claimTip({ models, apply, tip, tx: row, amount: amount ?? tip.piconeros, direct, isExcluded: true })
        if (out.collision) return false
        if (out.excluded) {
          excluded += 1
          claimedTipIds.add(tip.id)
        } else {
          // A concurrent receipt can block a stale exclusion.
          protectedTipIds.add(tip.id)
        }
      } catch (err) {
        alertClaimWriteFailure(err, tip.id)
        // No receipt was written. Retry with fresh evidence next run.
        protectedTipIds.add(tip.id)
      }
      return true
    }
    if (amount == null) {
      incompleteTipIds.add(tip.id)
      return false
    }

    const receipt = await recordTipReceipt({
      models, tipId: tip.id, txHash: row.hash, height: row.height ?? null, piconeros: amount, amountVerifiedAt: new Date()
    })
    if (receipt.reason === 'collision') return false
    // Keep proven tips out of expiry this pass even if the receipt write failed.
    if (receipt.recorded || receipt.reason === 'write-failed') protectedTipIds.add(tip.id)
    if (!receipt.recorded) return true

    const effective = receipt.receipt
    try {
      const out = await claimTip({
        models,
        apply,
        tip,
        tx: { hash: effective.txHash, height: effective.height, piconeros: effective.piconeros },
        amount: effective.piconeros,
        direct,
        isExcluded: false
      })
      if (out.recovered) recovered += 1
      if (out.excluded) excluded += 1
      if (out.recovered || out.excluded) claimedTipIds.add(tip.id)
    } catch (err) {
      alertClaimWriteFailure(err, tip.id)
    }
    return true
  }
}

export async function runReconcilePendingTipsOnce ({
  models, lwsClient: client = lwsClient, apply = applyTipDetected, daemonClient: daemon = null, rawReader = null,
  checkpoint = createReconciliationCheckpoint()
}) {
  // Injected reader wins; otherwise the shared per-daemon reader; with neither
  // the raw pass keeps its legacy no-op (existing core callers/tests).
  const reader = rawReader ?? (daemon ? getReconciliationRawReader(daemon) : null)
  const now = Date.now()
  const reconcileBefore = new Date(now - RECONCILE_PENDING_AGE_MS)
  const expireBefore = new Date(now - PENDING_EXPIRY_MS)
  const backstopBefore = new Date(now - PENDING_EXPIRY_BACKSTOP_MS)

  // The monerod tip cached by confirmFinalizer; null when missing or older than
  // CHAIN_TIP_MAX_AGE_MS. Read once per run, only if a tip is old enough to expire.
  let chainTip
  async function freshChainTip () {
    if (chainTip === undefined) {
      const row = await models.chainState.findUnique({ where: { id: 1 } })
      const fresh = row && now - new Date(row.updatedAt).getTime() < CHAIN_TIP_MAX_AGE_MS
      chainTip = fresh ? row.chainHeight : null
    }
    return chainTip
  }

  const eligible = await models.observedTip.findMany({
    where: { state: 'PENDING', detectedAt: { lt: reconcileBefore } },
    include: { post: { select: { userId: true } } }
  })
  moneroPendingTips.set(eligible.length)
  if (eligible.length === 0) return { recovered: 0, expired: 0, excluded: 0, pidFallback: 0 }

  // Group stranded tips by the author account whose address lws must scan.
  const byAccount = new Map()
  for (const tip of eligible) {
    if (!byAccount.has(tip.recipientAccountId)) byAccount.set(tip.recipientAccountId, [])
    byAccount.get(tip.recipientAccountId).push(tip)
  }
  const accounts = await models.moneroAccount.findMany({
    where: { id: { in: [...byAccount.keys()] } },
    include: { viewKey: true, subaddresses: { select: { majorIndex: true, minorIndex: true } } }
  })

  let recovered = 0
  let expired = 0
  let excluded = 0
  let pidFallback = 0
  for (const account of accounts) {
    const pause = checkpoint()
    if (pause) await pause
    const tips = byAccount.get(account.id) || []
    // A recorded receipt is retried BEFORE the scan: it needs no fresh
    // evidence, so it works even when the account is unscannable or the scan
    // fails. A successful claim counts as a recovery; a write failure alerts
    // and leaves the receipt for the next run.
    const recordedTips = tips.filter(tip => tip.receiptRecordedAt != null)
    for (const tip of recordedTips) {
      const direct = tip.tipperId != null && tip.tipperId === tip.post?.userId
      let out
      try {
        out = await claimTip({
          models,
          apply,
          tip,
          tx: { hash: tip.txHash, height: tip.height, piconeros: tip.piconeros },
          amount: tip.piconeros,
          direct,
          isExcluded: false
        })
      } catch (err) {
        alertClaimWriteFailure(err, tip.id)
        continue
      }
      if (out.recovered) recovered += 1
      if (out.excluded) excluded += 1
    }
    // Tips whose receipt is durable are never scanned or expired: they were
    // settled above (claimed, or left for the next run). When that leaves
    // nothing to scan, the account needs no lws call at all (receipt-only
    // accounts are retried entirely from their stored proof).
    const pendingTips = tips.filter(tip => tip.receiptRecordedAt == null)
    if (pendingTips.length === 0) continue
    // Unregistered/soft-deleted accounts (view key wiped, status INACTIVE) can't be
    // scanned — walletLogin throws on a missing viewKey relation, which would abort
    // the entire run and strand every other account's tips. Skip the scan but still
    // expire this account's tips below (byPid stays empty, so each tip falls to expiry).
    const unscannable = !account.viewKey || account.status !== 'ACTIVE'
    const byPid = new Map()
    let scanTxs = []
    let scannedHeight = null
    let scanFailed = false
    if (!unscannable) {
      // A scan that FAILS (lws down after its retries, an undecryptable view
      // key, a malformed response) must not abort the run either, for the same
      // reason: accounts later in the loop would be neither recovered nor
      // expired on every run for as long as it lasts. The account is simply
      // not scanned this run — no pid-keyed claims, no raw fallback below
      // (nothing was fetched to decrypt) — and only its tips past the backstop
      // expire, exactly like a scan that lags the chain tip. Younger tips stay
      // PENDING for the next run.
      try {
        const resp = await client.getAddressTxs(account, 0, null)
        scanTxs = resp.transactions || []
        scannedHeight = resp.scanned_block_height
        for (const tx of scanTxs) {
          if (!tx.payment_id) continue
          const pid = String(tx.payment_id).toLowerCase()
          // every tx serving this pid, in scan order: the pid-keyed pass
          // prefers the last-seen one but must try the others when it loses
          if (!byPid.has(pid)) byPid.set(pid, [])
          byPid.get(pid).push(tx)
        }
      } catch (err) {
        scanFailed = true
        // nothing from the failed scan may be used
        scanTxs = []
        scannedHeight = null
        byPid.clear()
        alert('warn', 'lws account scan failed',
          `${scanFailureCategory(err)} — account ${account.id} not scanned this run; tips younger than the backstop stay PENDING`,
          { dedupeKey: 'reconcile-scan-failed' })
      }
    }

    // Pass 1 — pid-keyed claims. Every scanned tx serving a tip's payment id
    // is tried, last-seen first, until one recovers or excludes the tip. The
    // verified receipt is recorded before each claim; a failed claim is
    // isolated to its tip (the receipt stands, the next tip proceeds).
    const unmatched = []
    const protectedTipIds = new Set()
    const incompleteTipIds = new Set()
    for (const tip of pendingTips) {
      const serving = byPid.get(String(tip.paymentId).toLowerCase())
      if (!serving) {
        unmatched.push(tip)
        continue
      }
      // Last-seen first (today's preference, kept), stopping at the first tx
      // that recovers or excludes the tip: a later tx whose hash is already
      // credited to another tip must not hide an earlier one that is free.
      // The amount, the self-send verdict and the hash are each per tx — but
      // the CLAIM always runs with the effective receipt recordTipReceipt
      // returns, never with this candidate's own tuple.
      let out = null
      let stopTip = false
      for (let i = serving.length - 1; i >= 0; i--) {
        const tx = serving[i]
        const amount = parsePiconeros(tx.piconeros)
        const direct = tip.tipperId != null && tip.tipperId === tip.post?.userId
        const isExcluded = shouldExcludeTip({
          tipperId: tip.tipperId,
          postUserId: tip.post?.userId,
          account,
          tx
        })
        if (isExcluded) {
          // An exclusion is terminal and writes no receipt. A recorded receipt
          // means the tip already passed this check when it was recorded: the
          // claim's receiptRecordedAt IS NULL guard then matches 0 rows, so the
          // row is left for the receipt retry pass instead of being expired.
          try {
            out = await claimTip({ models, apply, tip, tx, amount: amount ?? tip.piconeros, direct, isExcluded: true })
          } catch (err) {
            alertClaimWriteFailure(err, tip.id)
            stopTip = true
            break
          }
          if (out.collision) continue
          if (out.excluded) break
          protectedTipIds.add(tip.id)
          stopTip = true
          break
        }
        if (!tx.hash || amount == null) {
          incompleteTipIds.add(tip.id)
          continue
        }
        // Record before claiming: a failed claim below rolls back to PENDING,
        // and a later run may not be able to re-derive the same evidence.
        const receipt = await recordTipReceipt({
          models, tipId: tip.id, txHash: tx.hash, height: tx.height ?? null, piconeros: amount, amountVerifiedAt: new Date()
        })
        if (receipt.reason === 'collision') continue
        if (!receipt.recorded) { stopTip = true; break }
        protectedTipIds.add(tip.id)
        // The stored receipt is the single source of truth. It can be the tip's
        // FIRST verified receipt (this candidate) or an earlier/different-hash
        // one that won; either way the claim uses it.
        const effective = receipt.receipt
        try {
          out = await claimTip({
            models,
            apply,
            tip,
            tx: { hash: effective.txHash, height: effective.height, piconeros: effective.piconeros },
            amount: effective.piconeros,
            direct,
            isExcluded: false
          })
        } catch (err) {
          // Per-tip isolation: the receipt stands; this tip is retried next
          // run, and the next tip and account proceed.
          alertClaimWriteFailure(err, tip.id)
          stopTip = true
          break
        }
        if (out.recovered || out.excluded) break
        // The effective receipt is for a different hash than this candidate:
        // never try the remaining candidates, claim the stored receipt once.
        if (String(effective.txHash) !== String(tx.hash)) break
      }
      if (stopTip) {
        protectedTipIds.add(tip.id)
        continue
      }
      if (out?.recovered) recovered += 1
      if (out?.excluded) excluded += 1
      // A match that neither recovered nor was excluded (every tx serving its
      // pid lost its hash: 0 rows under the duplicate-hash guard, or a
      // collision the database confirmed, folded to a no-op) is unpaid as far
      // as this run can tell. It must reach the raw fallback and the expiry
      // pass like any other unmatched tip, or it would stay PENDING — and
      // hold its per-post cap — forever. Pass 2 then skips these same-id txs
      // rightly: each was tried with its own hash. A tip whose receipt was
      // recorded is never expired, even if its claim lost.
      if (!out?.recovered && !out?.excluded && !protectedTipIds.has(tip.id)) unmatched.push(tip)
    }

    // Pass 2 — wrong-pid raw-decrypt fallback for the unmatched remainder
    // (no reader/daemon -> legacy no-op; nothing to decrypt when the scan
    // failed). A failure to OBTAIN evidence, or a PARTIAL evidence response,
    // defers this account's expiry decisions for tips younger than the
    // backstop to the next run (anti-strand), never aborts the job. A failed
    // claim WRITE is isolated per tip: the proof was recorded first, so only
    // that tip is held back and the other unmatched tips still reach expiry.
    let fallbackClaimed = new Set()
    let fallbackProtected = new Set()
    // Past the backstop a PENDING tip expires regardless of the evidence
    // state (PENDING_EXPIRY_BACKSTOP_MS contract), so a lookup that never
    // completes cannot hold the account in the deferred state. A recorded
    // receipt is the one exception: no expiry path may touch it.
    const expirePastBackstop = async (pending) => {
      let n = 0
      for (const tip of pending) {
        if (tip.receiptRecordedAt != null) continue
        if (tip.detectedAt >= backstopBefore) continue
        const res = await models.observedTip.updateMany({
          where: { id: tip.id, state: 'PENDING', receiptRecordedAt: null },
          data: { state: 'EXPIRED' }
        })
        n += res && typeof res.count === 'number' ? res.count : 1
      }
      return n
    }
    if (unmatched.length && reader && !unscannable && !scanFailed) {
      let incomplete = false
      let failed = false
      try {
        const out = await recoverByRawDecrypt({
          models, apply, rawReader: reader, account, transactions: scanTxs, tips: unmatched, incompleteTipIds, checkpoint
        })
        recovered += out.recovered
        excluded += out.excluded
        pidFallback += out.recovered + out.excluded
        fallbackClaimed = out.claimedTipIds
        fallbackProtected = out.protectedTipIds
        incomplete = !out.complete
      } catch (err) {
        failed = true
        alert('warn', 'lws raw-decrypt fallback failed',
          `${rawLookupCategory(err)} — tips younger than the backstop stay PENDING on account ${account.id}; next run retries`,
          { dedupeKey: 'lws-pid-fallback-error' })
      }
      if (incomplete || failed) {
        if (incomplete) {
          alert('warn', 'lws raw-decrypt fallback incomplete',
            `account ${account.id}: raw evidence unavailable; tips younger than the backstop stay PENDING`,
            { dedupeKey: `lws-pid-fallback-incomplete-${account.id}` })
        }
        // Past the backstop a tip expires regardless of the evidence state; the
        // remainder (younger than the backstop) is deferred to the next run.
        // This runs OUTSIDE the raw-lookup try so a DB error during expiry is
        // not misclassified as a raw-lookup failure.
        expired += await expirePastBackstop(unmatched.filter(tip =>
          !fallbackClaimed.has(tip.id) && !fallbackProtected.has(tip.id) && tip.receiptRecordedAt == null))
        continue
      }
    }

    // Pass 3 — expire the still-unmatched, now past PENDING_EXPIRY_MS. A payment
    // missing from the scan proves nonpayment only once lws has scanned up to the
    // chain tip. While it lags (stalled scanner, monerod unreachable, an account
    // catching up), or when the scan failed this run (scannedHeight stays null,
    // so the account arrives here exactly like a lagging one), expiry waits, up
    // to PENDING_EXPIRY_BACKSTOP_MS. Unscannable accounts can never be scanned
    // again, so their tips expire on time. A recorded receipt is never expired:
    // the in-memory filter and the conditional UPDATE's receiptRecordedAt: null
    // both enforce it (the stored marker is what holds even when the row is stale).
    const due = unmatched.filter(tip =>
      !fallbackClaimed.has(tip.id) && !fallbackProtected.has(tip.id) &&
      tip.receiptRecordedAt == null && tip.detectedAt < expireBefore)
    let scanCurrent = true
    if (due.length && !unscannable) {
      const height = await freshChainTip()
      scanCurrent = height != null && Number.isFinite(scannedHeight) &&
        scannedHeight >= height - SCAN_LAG_TOLERANCE_BLOCKS
      // a failed scan already raised its own, accurate alert; the lag alert
      // would only repeat it with a misleading "scanned unknown"
      if (!scanCurrent && !scanFailed) {
        alert('warn', 'tip expiry deferred: lws scan behind chain tip',
          `account ${account.id}: lws scanned ${scannedHeight ?? 'unknown'}, chain tip ${height ?? 'unknown or stale'}; ${due.length} unpaid tip(s) kept PENDING`,
          { dedupeKey: 'reconcile-expiry-scan-lag' })
      }
    }
    for (const tip of due) {
      if ((!scanCurrent || incompleteTipIds.has(tip.id)) && tip.detectedAt >= backstopBefore) continue
      const res = await models.observedTip.updateMany({
        where: { id: tip.id, state: 'PENDING', receiptRecordedAt: null },
        data: { state: 'EXPIRED' }
      })
      // count what the conditional update affected, as expirePastBackstop
      // does: the webhook may have won the race (0 rows)
      expired += res && typeof res.count === 'number' ? res.count : 1
    }
  }
  moneroTipsRecoveredTotal.inc(recovered)
  moneroTipsExpiredTotal.inc(expired)
  if (recovered >= RECONCILE_RECOVERED_WARN) {
    const level = recovered >= RECONCILE_RECOVERED_CRITICAL ? 'critical' : 'warn'
    alert(level, 'missed tip webhooks',
      `${recovered} tips recovered by reconciliation scan — webhooks missed`,
      { dedupeKey: 'missed-tip-webhooks' })
  }
  if (pidFallback > 0) {
    alert('warn', 'lws payment-id misattribution recovered',
      `${pidFallback} tip(s) recovered by raw-decrypt fallback — lws is serving wrong payment ids for multi-account txs`,
      { dedupeKey: 'lws-pid-misattribution' })
  }
  return { recovered, expired, excluded, pidFallback }
}

export async function reconcilePendingTips ({ models }) {
  // Recurrence is cron-owned (pgboss.schedule row reconcilePendingTips); no
  // self-requeue.
  const out = await runReconcilePendingTipsOnce({ models, daemonClient })
  if (out.recovered || out.expired || out.excluded) {
    console.log(`reconcilePendingTips: recovered ${out.recovered}, expired ${out.expired}, excluded ${out.excluded}`)
  }
}

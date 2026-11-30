/* eslint-env jest */
import { randomBytes } from 'node:crypto'
import { ed25519 } from '@noble/curves/ed25519'
import { runReconcilePendingTipsOnce } from '@/worker/reconcilePendingTips'
import { RECONCILE_PENDING_AGE_MS } from '@/lib/constants'
import { alert } from '@/lib/alert'
import { moneroTipsRecoveredTotal, moneroTipsExpiredTotal } from '@/lib/metrics'
import { encryptViewKey } from '@/api/monero/viewkey'
import { maskFromTxPubKey, xorWithMask } from '@/api/monero/pidDecrypt'
import { createDaemonClient } from '@/api/monero/daemonClient'
import { LwsHttpError } from '@/api/monero/lwsClient'
import { createReconciliationRawReader } from '@/worker/reconciliationRawTransactions'
import { chainMismatch } from '@/api/monero/selfTip'

// lib/alert is mocked so operator pages are assertable without a network side
// effect (reverseStaleDetections.test.js pattern).
jest.mock(`${process.cwd()}/lib/alert`, () => ({
  alert: jest.fn()
}))

// The raw-decrypt fallback fixtures encrypt a recipient view key, which
// requires VIEWKEY_MASTER_KEY. CI doesn't set one — provide a dummy (32
// bytes, base64) so ensureLoaded() succeeds; these tests assert the
// recovery flow, not key material (lwsClient.test.js pattern).
process.env.VIEWKEY_MASTER_KEY = Buffer.from('a'.repeat(32)).toString('base64')

beforeEach(() => { jest.clearAllMocks() })

const STALE = new Date(Date.now() - (RECONCILE_PENDING_AGE_MS + 60_000))
const FRESH = new Date()
// confirmFinalizer's cached monerod tip. Expiry requires the lws scan to have
// reached it, so expiry tests serve scanned_block_height at or above it.
const CHAIN_TIP = { findUnique: async () => ({ chainHeight: 110, updatedAt: new Date() }) }

function tip (overrides) {
  return {
    id: 1n,
    postId: 42,
    paymentId: 'aabbccdd11223344',
    recipientAccountId: 7,
    piconeros: 1000000000n,
    detectedAt: STALE,
    state: 'PENDING',
    post: { userId: 5 },
    ...overrides
  }
}

function tips (n, overrides = {}) {
  return Array.from({ length: n }, (_, i) => tip({ id: BigInt(i + 1), ...overrides }))
}

// The receipt writer locks the ObservedTip row before deciding. Tests that
// predate that lock use transaction stubs that only answer $executeRaw; inject
// the database's answer (a PENDING row with no receipt yet) so the real writer
// and the real worker still run. The DETECTED claim now returns the row's
// stored amount through $queryRaw ... RETURNING "piconeros"; the same fallback
// answers it with the fixture amount. A test with its own $queryRaw (or its own
// receipted row) is left untouched.
async function runWithReceiptLock (opts) {
  const models = opts.models
  if (models && typeof models.$transaction === 'function') {
    const transaction = models.$transaction
    models.$transaction = async (fn, ...rest) => transaction(async (tx) => {
      if (tx && typeof tx.$queryRaw !== 'function') {
        tx.$queryRaw = async (...args) => {
          const q = args[0]
          const sql = Array.isArray(q) ? q.join('') : q.text
          if (sql.includes('FOR UPDATE')) return [{ id: null, state: 'PENDING', receiptRecordedAt: null }]
          if (sql.includes('UPDATE "ObservedTip"') && sql.includes('RETURNING "piconeros"')) {
            return [{ piconeros: 1000000000n }]
          }
          return []
        }
      }
      return fn(tx)
    }, ...rest)
  }
  return await runReconcilePendingTipsOnce(opts)
}

test('recovers a PENDING tip whose payment_id appears in the lws re-scan (PENDING->DETECTED + applyTipDetected)', async () => {
  const t = tip({ id: 1n })
  const account = { id: 7, address: 'ADDR', status: 'ACTIVE', viewKey: { ciphertext: Buffer.alloc(0) } }
  const lws = {
    getAddressTxs: async () => ({
      transactions: [
        { hash: 'deadbeef', height: 100, payment_id: 'AABBCCDD11223344', piconeros: 1000000000n }
      ],
      blockchain_height: 110
    })
  }
  let applied = null
  // Capture the txdb raw SQL (the exclusion tests' idiom) so the rank-delta
  // persistence UPDATE is assertable.
  const execs = []
  const models = {
    observedTip: {
      findMany: async () => [t],
      // the raw claim UPDATE returns 1 row affected (recovered)
      $executeRaw: async () => {}
    },
    moneroAccount: { findMany: async () => [account] },
    $transaction: async (fn) => {
      // emulate the serializable tx: the raw UPDATE claims 1 row, then apply runs
      const txdb = {
        $executeRaw: async (...args) => {
          const q = args[0]
          execs.push({ sql: Array.isArray(q) ? q.join('') : q.text, vals: [...args].slice(1).flat() })
          return 1
        },
        observedTip: { update: async () => {} }
      }
      return await fn(txdb)
    }
  }
  // applyTipDetected is imported by the worker from ranking.js; spy via its effect by
  // stubbing the module is heavier — instead assert the recovery count + that $transaction ran.
  const out = await runWithReceiptLock({ models, lwsClient: lws, apply: async () => { applied = true; return 700000000n } })
  expect(out.recovered).toBe(1)
  expect(applied).toBe(true)
  // The applied rank delta is persisted on the tip row (exact reorg reversal).
  const rankSet = execs.find(e => e.sql.includes('"rankPiconeros"'))
  expect(rankSet).toBeDefined()
  expect(rankSet.vals).toContain(700000000n)
})

test.each([[8, 0], [25, 1]])('a scan match without an amount at age %sh expires %s tips without granting credit', async (hours, expired) => {
  const pending = tip({ id: 1n, piconeros: 500n, detectedAt: new Date(Date.now() - hours * HOUR_MS) })
  const updateMany = jest.fn(async () => ({ count: 1 }))
  const transaction = jest.fn(async fn => fn({ $executeRaw: async () => 1 }))
  const models = {
    observedTip: { findMany: async () => [pending], updateMany },
    chainState: CHAIN_TIP,
    moneroAccount: { findMany: async () => [{ id: 7, address: 'ADDR', status: 'ACTIVE', viewKey: {} }] },
    $transaction: transaction
  }
  const lwsClient = {
    getAddressTxs: async () => ({
      transactions: [{ hash: 'deadbeef', height: 100, payment_id: pending.paymentId }],
      blockchain_height: 110,
      scanned_block_height: 110
    })
  }
  const apply = jest.fn()
  const result = await runWithReceiptLock({ models, lwsClient, apply })
  expect(apply).not.toHaveBeenCalled()
  expect(transaction).not.toHaveBeenCalled()
  expect(result.expired).toBe(expired)
})

test('the DETECTED recovery claim is a receipt state transition (no tuple write) and stamps paidAt', async () => {
  const t = tip({ id: 1n })
  const account = { id: 7, address: 'ADDR', status: 'ACTIVE', viewKey: { ciphertext: Buffer.alloc(0) } }
  const lws = {
    getAddressTxs: async () => ({
      transactions: [
        { hash: 'deadbeef', height: 100, payment_id: 'AABBCCDD11223344', piconeros: 1000000000n }
      ],
      blockchain_height: 110
    })
  }
  const execs = []
  const models = {
    observedTip: { findMany: async () => [t] },
    moneroAccount: { findMany: async () => [account] },
    $transaction: async (fn) => {
      return await fn({
        $executeRaw: async (...args) => {
          const q = args[0]
          execs.push({ sql: Array.isArray(q) ? q.join('') : q.text, vals: [...args].slice(1).flat() })
          return 1
        },
        $queryRaw: async (...args) => {
          const sql = Array.isArray(args[0]) ? args[0].join('') : args[0].text
          if (sql.includes('FOR UPDATE')) return [{ id: null, state: 'PENDING', receiptRecordedAt: null }]
          execs.push({ sql, vals: [...args].slice(1).flat() })
          return sql.includes('RETURNING "piconeros"') ? [{ piconeros: 1000000000n }] : []
        }
      })
    }
  }
  const out = await runWithReceiptLock({ models, lwsClient: lws, apply: async () => 700000000n })
  expect(out.recovered).toBe(1)
  // The verified stamp belongs to the receipt write that precedes the claim.
  const receipt = execs.find(e => e.sql.includes('"receiptRecordedAt" = NOW()'))
  expect(receipt).toBeDefined()
  expect(receipt.vals).toContainEqual(expect.any(Date))
  // The claim only moves the recorded receipt's state: the tuple it already
  // wrote stays exactly as stored, whatever the caller's snapshot was.
  const detected = execs.find(e => e.sql.includes("state = 'DETECTED'") && e.sql.includes("state = 'PENDING'"))
  expect(detected).toBeDefined()
  expect(detected.sql).toContain('"receiptRecordedAt" IS NOT NULL')
  expect(detected.sql).toContain('"txHash" =')
  expect(detected.sql).toContain('RETURNING "piconeros"')
  expect(detected.sql).not.toContain('height =')
  expect(detected.sql).not.toContain('piconeros =')
  expect(detected.sql).not.toContain('"amountVerifiedAt" =')
  // Curator timing ranks by paidAt; detectedAt is the invoice time.
  expect(detected.sql).toContain('"paidAt" = NOW()')
})

test('the DETECTED recovery claim carries the duplicate-txHash guard (NOT EXISTS, global unique)', async () => {
  // Review follow-up: one tx = one credit (the global ObservedTip.txHash
  // unique). A hash already credited to another tip must lose the claim here
  // (0 rows) instead of violating the unique — the tip stays PENDING and
  // expires at PENDING_EXPIRY_MS like any never-paid tip (the webhook's
  // detection claim guards the same class).
  const t = tip({ id: 1n })
  const account = { id: 7, address: 'ADDR', status: 'ACTIVE', viewKey: { ciphertext: Buffer.alloc(0) } }
  const lws = {
    getAddressTxs: async () => ({
      transactions: [{ hash: 'deadbeef', height: 100, payment_id: 'AABBCCDD11223344', piconeros: 1000000000n }],
      blockchain_height: 110
    })
  }
  const execs = []
  const models = {
    observedTip: { findMany: async () => [t] },
    moneroAccount: { findMany: async () => [account] },
    $transaction: async (fn) => {
      return await fn({
        $executeRaw: async (...args) => {
          const q = args[0]
          execs.push({ sql: Array.isArray(q) ? q.join('') : q.text, vals: [...args].slice(1).flat() })
          return 1
        },
        $queryRaw: async (...args) => {
          const sql = Array.isArray(args[0]) ? args[0].join('') : args[0].text
          if (sql.includes('FOR UPDATE')) return [{ id: null, state: 'PENDING', receiptRecordedAt: null }]
          execs.push({ sql, vals: [...args].slice(1).flat() })
          return sql.includes('RETURNING "piconeros"') ? [{ piconeros: 1000000000n }] : []
        }
      })
    }
  }
  await runWithReceiptLock({ models, lwsClient: lws, apply: async () => 700000000n })
  const detected = execs.find(e => e.sql.includes("state = 'DETECTED'") && e.sql.includes("state = 'PENDING'"))
  expect(detected).toBeDefined()
  expect(detected.sql).toContain('NOT EXISTS')
  expect(detected.sql).toContain('o."txHash"')
  expect(detected.sql).toContain('o.id <>')
})

test('a direct self-tip can be excluded even when the candidate hash is taken', async () => {
  // The exclusion's effect is load-bearing (no ranking credit, AbuseSignal —
  // which keeps its own txHash copy); the row's txHash is informational. A
  // hash already credited to another tip is simply not re-stored, so the
  // claim can never violate the global unique.
  const t = tip({ id: 12n, tipperId: 5, post: { userId: 5 } })
  const account = { id: 7, address: 'ADDR', status: 'ACTIVE', viewKey: {}, subaddresses: [] }
  const lws = {
    getAddressTxs: async () => ({
      transactions: [{ hash: 'deadbeef', height: 100, payment_id: 'AABBCCDD11223344', piconeros: 1000000000n, spent_outputs: [] }],
      blockchain_height: 110
    })
  }
  const execs = []
  const models = {
    observedTip: { findMany: async () => [t] },
    moneroAccount: { findMany: async () => [account] },
    $transaction: async (fn) => {
      return await fn({
        $executeRaw: async (...args) => {
          const q = args[0]
          execs.push({ sql: Array.isArray(q) ? q.join('') : q.text, vals: [...args].slice(1).flat() })
          return 1
        },
        $queryRaw: async (...args) => {
          const sql = Array.isArray(args[0]) ? args[0].join('') : args[0].text
          return sql.includes('FOR UPDATE') ? [{ id: null, state: 'PENDING', receiptRecordedAt: null }] : [{ subName: null }]
        },
        abuseSignal: { create: async () => {} }
      })
    }
  }
  const out = await runWithReceiptLock({ models, lwsClient: lws, apply: async () => {} })
  expect(out.excluded).toBe(1)
  const excluded = execs.find(e => e.sql.includes("state = 'EXCLUDED'") && e.sql.includes("state = 'PENDING'"))
  expect(excluded).toBeDefined()
  expect(excluded.sql).toContain('CASE WHEN EXISTS')
  expect(excluded.sql).toContain('o."txHash"')
  expect(excluded.sql).toContain('o.id <>')
})

test('a unique-violation on the claim is folded into a clean no-op (deduped alert, tip not credited)', async () => {
  // Two claims can race despite the NOT EXISTS check. Confirm that another
  // tip owns the hash before treating a uniqueness error as a collision.
  const t = tip({ id: 1n })
  const account = { id: 7, address: 'ADDR', status: 'ACTIVE', viewKey: { ciphertext: Buffer.alloc(0) } }
  const lws = {
    getAddressTxs: async () => ({
      transactions: [{ hash: 'deadbeef', height: 100, payment_id: 'AABBCCDD11223344', piconeros: 1000000000n }],
      blockchain_height: 110
    })
  }
  let applied = false
  const findFirst = jest.fn(async () => ({ id: 2n })) // the hash is credited to another tip
  const models = {
    observedTip: { findMany: async () => [t], findFirst },
    moneroAccount: { findMany: async () => [account] },
    $transaction: async (fn) => {
      return await fn({
        $executeRaw: async () => 1,
        $queryRaw: async (...args) => {
          const sql = Array.isArray(args[0]) ? args[0].join('') : args[0].text
          if (sql.includes("state = 'DETECTED'")) {
            throw Object.assign(new Error('Unique constraint failed on the fields: (`txHash`)'), { code: 'P2002' })
          }
          return sql.includes('FOR UPDATE') ? [{ id: null, state: 'PENDING', receiptRecordedAt: null }] : []
        }
      })
    }
  }
  const out = await runWithReceiptLock({ models, lwsClient: lws, apply: async () => { applied = true } })
  expect(out).toEqual({ recovered: 0, expired: 0, excluded: 0, pidFallback: 0 })
  expect(applied).toBe(false)
  // the fold asked for the fact: an ObservedTip row with this hash under another id
  expect(findFirst).toHaveBeenCalledWith({ where: { txHash: 'deadbeef', id: { not: 1n } }, select: { id: true } })
  expect(alert).toHaveBeenCalledWith('warn', 'tip txHash collision refused',
    expect.stringContaining('deadbeef'),
    expect.objectContaining({ dedupeKey: 'tip-collision-deadbeef' }))
})

test('a non-unique claim error is isolated per tip: the run resolves, the alert fires, the receipt is recorded, and the next tip is processed', async () => {
  const first = tip({ id: 1n })
  const second = tip({ id: 2n })
  const account = { id: 7, address: 'ADDR', status: 'ACTIVE', viewKey: { ciphertext: Buffer.alloc(0) } }
  const lws = {
    getAddressTxs: async () => ({
      transactions: [{ hash: 'deadbeef', height: 100, payment_id: 'AABBCCDD11223344', piconeros: 1000000000n }],
      blockchain_height: 110
    })
  }
  const execs = []
  let claims = 0
  const updateMany = jest.fn(async () => ({ count: 1 }))
  const models = {
    observedTip: { findMany: async () => [first, second], updateMany },
    moneroAccount: { findMany: async () => [account] },
    $transaction: async (fn) => {
      return await fn({
        $executeRaw: async (...args) => {
          const sql = Array.isArray(args[0]) ? args[0].join('') : args[0].text
          execs.push(sql)
          return 1
        },
        $queryRaw: async (...args) => {
          const sql = Array.isArray(args[0]) ? args[0].join('') : args[0].text
          if (sql.includes('FOR UPDATE')) return [{ id: null, state: 'PENDING', receiptRecordedAt: null }]
          if (!sql.includes("SET state = 'DETECTED'")) return []
          claims += 1
          if (claims === 1) throw new Error('connection reset')
          return [{ piconeros: 1000000000n }]
        }
      })
    }
  }
  const out = await runWithReceiptLock({ models, lwsClient: lws, apply: async () => 700000000n })
  expect(out).toEqual({ recovered: 1, expired: 0, excluded: 0, pidFallback: 0 })
  // the next tip was still processed
  expect(claims).toBe(2)
  // the failed tip's receipt was recorded before its claim
  expect(execs.filter(sql => sql.includes('"receiptRecordedAt" = NOW()'))).toHaveLength(2)
  expect(alert).toHaveBeenCalledWith('warn', 'tip claim write failed',
    expect.stringContaining('CLAIM_WRITE_FAILED'), { dedupeKey: 'tip-claim-write-failed' })
  expect(alertText()).not.toContain('connection reset')
  expect(updateMany).not.toHaveBeenCalled()
})

test('expires a PENDING tip with no matching payment after PENDING_EXPIRY_MS (-> EXPIRED)', async () => {
  const expiredDate = new Date(Date.now() - (8 * 24 * 60 * 60 * 1000))
  const t = tip({ id: 2n, detectedAt: expiredDate })
  const account = { id: 7, address: 'ADDR', status: 'ACTIVE', viewKey: {} }
  const lws = { getAddressTxs: async () => ({ transactions: [], blockchain_height: 110, scanned_block_height: 110 }) }
  let expiredWhere = null
  const models = {
    observedTip: {
      findMany: async () => [t],
      updateMany: async ({ where }) => { expiredWhere = where; return { count: 1 } }
    },
    moneroAccount: { findMany: async () => [account] },
    chainState: CHAIN_TIP,
    $transaction: async () => {}
  }
  const out = await runWithReceiptLock({ models, lwsClient: lws, apply: async () => {} })
  expect(out.expired).toBe(1)
  expect(expiredWhere).toEqual({ id: 2n, state: 'PENDING', receiptRecordedAt: null })
})

test('expires a PENDING tip older than 6h (PENDING_EXPIRY_MS default)', async () => {
  // 7 hours is past the 6h default, so the unpaid invoice expires.
  const expiredDate = new Date(Date.now() - (7 * 60 * 60 * 1000))
  const t = tip({ id: 5n, detectedAt: expiredDate })
  const account = { id: 7, address: 'ADDR', status: 'ACTIVE', viewKey: {} }
  const lws = { getAddressTxs: async () => ({ transactions: [], blockchain_height: 110, scanned_block_height: 110 }) }
  let expiredWhere = null
  const models = {
    observedTip: {
      findMany: async () => [t],
      updateMany: async ({ where }) => { expiredWhere = where; return { count: 1 } }
    },
    moneroAccount: { findMany: async () => [account] },
    chainState: CHAIN_TIP,
    $transaction: async () => {}
  }
  const out = await runWithReceiptLock({ models, lwsClient: lws, apply: async () => {} })
  expect(out.expired).toBe(1)
  expect(expiredWhere).toEqual({ id: 5n, state: 'PENDING', receiptRecordedAt: null })
})

const HOUR_MS = 60 * 60 * 1000
test.each([
  ['the lws scan lags the chain tip', { scanned: 100, chainAgeMs: 0, tipAgeMs: 7 * HOUR_MS, expired: 0 }],
  ['the chain tip is stale (monerod unreachable)', { scanned: 110, chainAgeMs: 20 * 60_000, tipAgeMs: 7 * HOUR_MS, expired: 0 }],
  ['lws reports no scanned height', { scanned: undefined, chainAgeMs: 0, tipAgeMs: 7 * HOUR_MS, expired: 0 }],
  ['the scan lags but the tip is past the 24h backstop', { scanned: 100, chainAgeMs: 0, tipAgeMs: 25 * HOUR_MS, expired: 1 }]
])('an unpaid tip past 6h stays PENDING while nonpayment is unproven: %s', async (_, c) => {
  const t = tip({ id: 70n, detectedAt: new Date(Date.now() - c.tipAgeMs) })
  const account = { id: 7, address: 'ADDR', status: 'ACTIVE', viewKey: {}, subaddresses: [] }
  const lws = { getAddressTxs: async () => ({ transactions: [], blockchain_height: 110, scanned_block_height: c.scanned }) }
  const updateMany = jest.fn(async () => ({ count: 1 }))
  const models = {
    observedTip: { findMany: async () => [t], updateMany },
    moneroAccount: { findMany: async () => [account] },
    chainState: { findUnique: async () => ({ chainHeight: 110, updatedAt: new Date(Date.now() - c.chainAgeMs) }) },
    $transaction: async () => {}
  }
  const out = await runWithReceiptLock({ models, lwsClient: lws, apply: async () => {} })
  expect(out.expired).toBe(c.expired)
  expect(updateMany).toHaveBeenCalledTimes(c.expired)
  expect(alert).toHaveBeenCalledWith('warn', 'tip expiry deferred: lws scan behind chain tip',
    expect.any(String), { dedupeKey: 'reconcile-expiry-scan-lag' })
})
test('never calls lws for an account without a viewKey, but still expires its PENDING tips (soft-deleted account)', async () => {
  const expiredDate = new Date(Date.now() - (8 * 24 * 60 * 60 * 1000))
  const t = tip({ id: 4n, detectedAt: expiredDate })
  // Soft-deleted account: viewKey wiped + status INACTIVE (unregisterMoneroAccount).
  // Scanning it would throw in lws walletLogin and abort the whole run.
  const account = { id: 7, address: 'ADDR', viewKey: null, status: 'INACTIVE' }
  const lws = { getAddressTxs: jest.fn() }
  let expiredWhere = null
  const models = {
    observedTip: {
      findMany: async () => [t],
      updateMany: async ({ where }) => { expiredWhere = where; return { count: 1 } }
    },
    moneroAccount: { findMany: async () => [account] },
    $transaction: async () => {}
  }
  const out = await runWithReceiptLock({ models, lwsClient: lws, apply: async () => {} })
  expect(lws.getAddressTxs).not.toHaveBeenCalled()
  expect(out).toEqual({ recovered: 0, expired: 1, excluded: 0, pidFallback: 0 })
  expect(expiredWhere).toEqual({ id: 4n, state: 'PENDING', receiptRecordedAt: null })
})

test('does NOT touch fresh PENDING tips (younger than RECONCILE_PENDING_AGE_MS)', async () => {
  const t = tip({ id: 3n, detectedAt: FRESH })
  const models = {
    observedTip: { findMany: async () => [t], updateMany: async () => ({ count: 0 }) },
    moneroAccount: { findMany: async () => [] },
    $transaction: async () => {}
  }
  const out = await runWithReceiptLock({ models, lwsClient: { getAddressTxs: async () => ({ transactions: [] }) }, apply: async () => {} })
  expect(out).toEqual({ recovered: 0, expired: 0, excluded: 0, pidFallback: 0 })
})

test('recovers a PENDING direct self-tip as EXCLUDED (no apply, AbuseSignal written)', async () => {
  const t = tip({ id: 10n, tipperId: 5, post: { userId: 5 } }) // tipper === author
  const account = { id: 7, address: 'ADDR', status: 'ACTIVE', viewKey: {}, subaddresses: [] }
  const lws = {
    getAddressTxs: async () => ({
      transactions: [{ hash: 'deadbeef', height: 100, payment_id: 'AABBCCDD11223344', piconeros: 1000000000n, spent_outputs: [] }],
      blockchain_height: 110
    })
  }
  let applied = false
  let signalData = null
  // Capture BOTH the SQL text and the bound values: the exclusionReason is a
  // tagged-template BIND PARAM, so it never appears in the SQL text — only in
  // the call's trailing arguments.
  const execs = []
  const models = {
    observedTip: { findMany: async () => [t] },
    moneroAccount: { findMany: async () => [account] },
    $transaction: async (fn) => {
      const txdb = {
        $executeRaw: async (...args) => {
          const q = args[0]
          execs.push({ sql: Array.isArray(q) ? q.join('') : q.text, vals: [...args].slice(1).flat() })
          return 1
        },
        $queryRaw: async (...args) => {
          const sql = Array.isArray(args[0]) ? args[0].join('') : args[0].text
          return sql.includes('FOR UPDATE') ? [{ id: null, state: 'PENDING', receiptRecordedAt: null }] : [{ subName: null }]
        },
        abuseSignal: { create: async ({ data }) => { signalData = data } }
      }
      return await fn(txdb)
    }
  }
  const out = await runWithReceiptLock({ models, lwsClient: lws, apply: async () => { applied = true } })
  expect(out.excluded).toBe(1)
  expect(out.recovered).toBe(0)
  expect(applied).toBe(false)
  const excluded = execs.find(e => e.sql.includes("state = 'EXCLUDED'") && e.sql.includes("state = 'PENDING'"))
  expect(excluded).toBeDefined()
  expect(excluded.sql).toContain('"TipExclusionReason"')
  expect(excluded.vals).toContain('DIRECT_SELF_TIP')
  expect(signalData).toMatchObject({ kind: 'SELF_TIP_EXCLUDED', subjectUserId: 5, actorUserId: 5, tipId: 10n, postId: 42 })
})

test.each([
  ['closing self-send', '1000000000', true],
  ['own-index decoy without closure', '999999999', false]
])('%s: pending recovery excludes only on closure', async (_, candidateAmount, excluded) => {
  const t = tip({ id: 11n, tipperId: null, post: { userId: 5 } })
  const account = { id: 7, address: 'ADDR', status: 'ACTIVE', viewKey: {}, subaddresses: [] }
  const lws = {
    getAddressTxs: async () => ({
      transactions: [{ hash: 'deadbeef', height: 100, payment_id: 'AABBCCDD11223344', piconeros: 1000000000n, fee: 0n, spent_outputs: [{ amount: candidateAmount, sender: { maj_i: 0, min_i: 0 } }] }],
      blockchain_height: 110
    })
  }
  let applied = false
  let signalData = null
  const models = {
    observedTip: { findMany: async () => [t] },
    moneroAccount: { findMany: async () => [account] },
    $transaction: async (fn) => {
      const txdb = {
        $executeRaw: async () => 1,
        $queryRaw: async (...args) => {
          const sql = Array.isArray(args[0]) ? args[0].join('') : args[0].text
          return sql.includes('FOR UPDATE') ? [{ id: null, state: 'PENDING', receiptRecordedAt: null }] : [{ subName: 'stasher' }]
        },
        abuseSignal: { create: async ({ data }) => { signalData = data } }
      }
      return await fn(txdb)
    }
  }
  const out = await runWithReceiptLock({ models, lwsClient: lws, apply: async () => { applied = true } })
  expect(out.recovered).toBe(excluded ? 0 : 1)
  expect(out.excluded).toBe(excluded ? 1 : 0)
  expect(applied).toBe(!excluded)
  if (excluded) {
    expect(signalData).toMatchObject({ kind: 'SELF_SEND_EXCLUDED', subName: 'stasher' })
  } else {
    expect(signalData).toBe(null)
  }
})

test('a normal recovered tip still detects (exclusion check passes it through)', async () => {
  const t = tip({ id: 12n, tipperId: 6, post: { userId: 5 } })
  const account = { id: 7, address: 'ADDR', status: 'ACTIVE', viewKey: {}, subaddresses: [] }
  const lws = {
    getAddressTxs: async () => ({
      transactions: [{ hash: 'deadbeef', height: 100, payment_id: 'AABBCCDD11223344', piconeros: 1000000000n, spent_outputs: [{ sender: { maj_i: 4, min_i: 2 } }] }],
      blockchain_height: 110
    })
  }
  let applied = false
  const models = {
    observedTip: { findMany: async () => [t] },
    moneroAccount: { findMany: async () => [account] },
    $transaction: async (fn) => {
      return await fn({ $executeRaw: async () => 1 })
    }
  }
  const out = await runWithReceiptLock({ models, lwsClient: lws, apply: async () => { applied = true; return 700000000n } })
  expect(out.recovered).toBe(1)
  expect(out.excluded).toBe(0)
  expect(applied).toBe(true)
})

test('does NOT alert on a large pool of unpaid young tips (cry-wolf regression pin)', async () => {
  // 12 abandoned checkouts past reconcile age but inside the 6h expiry window:
  // nothing on chain, so nothing is recovered — no alert may fire.
  const t = tips(12)
  const account = { id: 7, address: 'ADDR', status: 'ACTIVE', viewKey: {}, subaddresses: [] }
  const lws = { getAddressTxs: async () => ({ transactions: [], blockchain_height: 110 }) }
  const models = {
    observedTip: { findMany: async () => t, updateMany: async () => ({ count: 0 }) },
    moneroAccount: { findMany: async () => [account] },
    $transaction: async () => {}
  }
  const out = await runWithReceiptLock({ models, lwsClient: lws, apply: async () => {} })
  expect(out).toEqual({ recovered: 0, expired: 0, excluded: 0, pidFallback: 0 })
  expect(alert).not.toHaveBeenCalled()
})

test('fires a warn alert when a small batch of tips is recovered (missed webhooks)', async () => {
  const t = tips(1)
  const account = { id: 7, address: 'ADDR', status: 'ACTIVE', viewKey: {}, subaddresses: [] }
  const lws = {
    getAddressTxs: async () => ({
      transactions: [{ hash: 'deadbeef', height: 100, payment_id: 'AABBCCDD11223344', piconeros: 1000000000n, spent_outputs: [{ sender: { maj_i: 4, min_i: 2 } }] }],
      blockchain_height: 110
    })
  }
  const models = {
    observedTip: { findMany: async () => t },
    moneroAccount: { findMany: async () => [account] },
    $transaction: async (fn) => { return await fn({ $executeRaw: async () => 1 }) }
  }
  const out = await runWithReceiptLock({ models, lwsClient: lws, apply: async () => 700000000n })
  expect(out.recovered).toBe(1)
  expect(alert).toHaveBeenCalledTimes(1)
  expect(alert).toHaveBeenCalledWith('warn', 'missed tip webhooks',
    expect.stringContaining('1 tips recovered by reconciliation scan'),
    { dedupeKey: 'missed-tip-webhooks' })
  expect(alert).not.toHaveBeenCalledWith('critical', expect.any(String), expect.any(String), expect.anything())
})

test('fires a critical alert when a large batch of tips is recovered (webhook outage)', async () => {
  // All 10 tips share the default paymentId; one matching tx recovers all 10
  // (each claim UPDATE returns 1, so recovered = 10 = CRITICAL threshold).
  const t = tips(10)
  const account = { id: 7, address: 'ADDR', status: 'ACTIVE', viewKey: {}, subaddresses: [] }
  const lws = {
    getAddressTxs: async () => ({
      transactions: [{ hash: 'deadbeef', height: 100, payment_id: 'AABBCCDD11223344', piconeros: 1000000000n, spent_outputs: [{ sender: { maj_i: 4, min_i: 2 } }] }],
      blockchain_height: 110
    })
  }
  const models = {
    observedTip: { findMany: async () => t },
    moneroAccount: { findMany: async () => [account] },
    $transaction: async (fn) => { return await fn({ $executeRaw: async () => 1 }) }
  }
  const out = await runWithReceiptLock({ models, lwsClient: lws, apply: async () => 700000000n })
  expect(out.recovered).toBe(10)
  expect(alert).toHaveBeenCalledWith('critical', 'missed tip webhooks',
    expect.stringContaining('10 tips recovered by reconciliation scan'),
    { dedupeKey: 'missed-tip-webhooks' })
})

test('run counters tick monero_tips_recovered_total / monero_tips_expired_total', async () => {
  moneroTipsRecoveredTotal.reset()
  moneroTipsExpiredTotal.reset()
  // One recoverable tip + one unpaid tip past the 6h expiry window
  // (unpaid = its paymentId is absent from the lws scan).
  const t = [
    tip({ id: 20n }),
    tip({ id: 21n, paymentId: 'ffffffffffffffff', detectedAt: new Date(Date.now() - (2 * 24 * 60 * 60 * 1000)) })
  ]
  const account = { id: 7, address: 'ADDR', status: 'ACTIVE', viewKey: {}, subaddresses: [] }
  const lws = {
    getAddressTxs: async () => ({
      transactions: [{ hash: 'deadbeef', height: 100, payment_id: 'AABBCCDD11223344', piconeros: 1000000000n, spent_outputs: [{ sender: { maj_i: 4, min_i: 2 } }] }],
      blockchain_height: 110,
      scanned_block_height: 110
    })
  }
  const models = {
    observedTip: { findMany: async () => t, updateMany: async () => ({ count: 1 }) },
    moneroAccount: { findMany: async () => [account] },
    chainState: CHAIN_TIP,
    $transaction: async (fn) => { return await fn({ $executeRaw: async () => 1 }) }
  }
  const out = await runWithReceiptLock({ models, lwsClient: lws, apply: async () => 700000000n })
  expect(out).toEqual({ recovered: 1, expired: 1, excluded: 0, pidFallback: 0 })
  expect((await moneroTipsRecoveredTotal.get()).values[0].value).toBe(1)
  expect((await moneroTipsExpiredTotal.get()).values[0].value).toBe(1)
})

// ---------------------------------------------------------------------------
// Wrong-pid fallback (lws shared-derivation pid misattribution; see
// internal incident notes). When both sender and recipient are
// lws-registered and the sender scans a tx first, lws stores/serves the
// SENDER-side pid decryption for the recipient's row: webhooks never fire and
// the primary pid-keyed reconcile match above finds nothing. The fallback
// fetches the raw tx from monerod and decrypts the encrypted pid with the
// RECIPIENT's view key (pidDecrypt.js), recovering the tip without lws.
// ---------------------------------------------------------------------------

const L_ORDER = ed25519.CURVE.n
const G_BASE = ed25519.ExtendedPoint.BASE

function randomScalarHexLE () {
  // wallet-grade scalar 1 <= s < l (Monero sc_check rejects >= l), LE hex
  const b = randomBytes(31)
  const bytes = Buffer.concat([b, Buffer.alloc(1)])
  let v = 0n
  for (let i = 31; i >= 0; i--) v = (v << 8n) | BigInt(bytes[i])
  v = (v % (L_ORDER - 2n)) + 1n
  const out = Buffer.alloc(32)
  let x = v
  for (let i = 0; i < 32; i++) {
    out[i] = Number(x & 0xffn)
    x >>= 8n
  }
  return out.toString('hex')
}

// Build the fixture for a two-account tip whose lws row carries the WRONG pid:
//  - viewKey envelope for a random recipient view key `a`
//  - raw tx extra whose encrypted pid decrypts (under 8*a*R) to `pidHex`
//  - a daemon fake serving that extra for `txHash`
function wrongPidFixture ({ pidHex, txHash, spentOutputs = [{ sender: { maj_i: 4, min_i: 2 } }], viewKeyHex = randomScalarHexLE() }) {
  const rHex = randomScalarHexLE()
  const R = G_BASE.multiply(BigInt('0x' + Buffer.from(rHex, 'hex').reverse().toString('hex').padStart(64, '0')))
  const RBytes = Buffer.from(R.toRawBytes())
  const mask = maskFromTxPubKey(RBytes, viewKeyHex)
  const stored = xorWithMask(Buffer.from(pidHex, 'hex'), mask)
  const extra = Buffer.concat([
    Buffer.from([0x01, ...RBytes]),
    Buffer.from([0x02, 9, 0x01, ...stored])
  ])
  return {
    account: (over = {}) => ({ id: 7, address: 'ADDR', status: 'ACTIVE', subaddresses: [], ...over }),
    viewKey: encryptViewKey(viewKeyHex),
    // a second tx for the same account must be encrypted under the same key
    viewKeyHex,
    daemon: { getTransactions: async () => [{ hash: txHash, extra }] },
    extra
  }
}

test('fallback recovers a PENDING tip when lws serves the sender-side pid (raw-decrypt with recipient view key)', async () => {
  const realPid = '661bf254912cb9f7' // the issued pid (HMAC-minted)
  const servedPid = 'd048685749d57220' // what lws stored (sender derivation)
  const t = tip({ id: 30n, paymentId: realPid, tipperId: 6 })
  const fx = wrongPidFixture({ pidHex: realPid, txHash: 'b9c84119f7275b39' })
  const account = fx.account({ viewKey: fx.viewKey })
  const lws = {
    getAddressTxs: async () => ({
      transactions: [{ hash: 'b9c84119f7275b39', height: 3216990, payment_id: servedPid, piconeros: 1000000000n, spent_outputs: [{ sender: { maj_i: 4, min_i: 2 } }] }],
      blockchain_height: 3217000
    })
  }
  const execs = []
  let applied = false
  const models = {
    observedTip: { findMany: async () => [t], updateMany: async () => ({ count: 0 }) },
    moneroAccount: { findMany: async () => [account] },
    $transaction: async (fn) => {
      return await fn({
        $executeRaw: async (...args) => {
          const q = args[0]
          execs.push({ sql: Array.isArray(q) ? q.join('') : q.text, vals: [...args].slice(1).flat() })
          return 1
        },
        $queryRaw: async (...args) => {
          const sql = Array.isArray(args[0]) ? args[0].join('') : args[0].text
          if (sql.includes('FOR UPDATE')) return [{ id: null, state: 'PENDING', receiptRecordedAt: null }]
          if (sql.includes('RETURNING "piconeros"')) {
            execs.push({ sql, vals: [...args].slice(1).flat() })
            return [{ piconeros: 1000000000n }]
          }
          return [{ subName: null }]
        },
        abuseSignal: { create: async () => {} }
      })
    }
  }
  const out = await runWithReceiptLock({
    models, lwsClient: lws, daemonClient: fx.daemon, apply: async () => { applied = true; return 700000000n }
  })
  expect(out).toEqual({ recovered: 1, expired: 0, excluded: 0, pidFallback: 1 })
  expect(applied).toBe(true)
  const detected = execs.find(e => e.sql.includes("state = 'DETECTED'"))
  expect(detected).toBeDefined()
  expect(detected.vals).toContain('b9c84119f7275b39')
  expect(detected.sql).toContain('"paidAt" = NOW()')
  expect(alert).toHaveBeenCalledWith('warn', 'lws payment-id misattribution recovered',
    expect.stringContaining('1 tip(s) recovered by raw-decrypt fallback'),
    expect.objectContaining({ dedupeKey: 'lws-pid-misattribution' }))
})

test('raw recovery yields before processing the remaining history', async () => {
  const t = tip({ paymentId: '661bf254912cb9f7', tipperId: 6 })
  const fx = wrongPidFixture({ pidHex: t.paymentId, txHash: 'paid' })
  let heartbeat = false
  const checkpoint = () => new Promise(resolve => setImmediate(() => { heartbeat = true; resolve() }))
  const models = {
    observedTip: { findMany: async () => [t], updateMany: jest.fn() },
    moneroAccount: { findMany: async () => [fx.account({ viewKey: fx.viewKey })] },
    $transaction: async fn => fn({ $executeRaw: async () => 1 })
  }
  const out = await runWithReceiptLock({
    models,
    checkpoint,
    lwsClient: { getAddressTxs: async () => ({ transactions: [{ hash: 'paid', payment_id: 'wrong', timestamp: '2020-01-01T00:00:00Z', piconeros: 1n }] }) },
    daemonClient: fx.daemon,
    apply: async () => { expect(heartbeat).toBe(true); return 1n }
  })
  expect(out.recovered).toBe(1)
  expect(models.observedTip.updateMany).not.toHaveBeenCalled()
})

test('fallback recovery goes through the self-send exclusion check (spent_outputs honored)', async () => {
  const realPid = 'a0211a0a2c1217c6'
  const servedPid = '871967eaeb0fa5e4'
  const t = tip({ id: 31n, paymentId: realPid, tipperId: null }) // anon tip
  const fx = wrongPidFixture({ pidHex: realPid, txHash: '780e241fe18f0543' })
  const account = fx.account({ viewKey: fx.viewKey })
  const lws = {
    getAddressTxs: async () => ({
      // self-send: a spent output owned by the recipient's own primary (0,0)
      transactions: [{ hash: '780e241fe18f0543', height: 3216991, payment_id: servedPid, piconeros: 1000000000n, fee: 0n, spent_outputs: [{ amount: '1000000000', sender: { maj_i: 0, min_i: 0 } }] }],
      blockchain_height: 3217000
    })
  }
  let signalData = null
  let applied = false
  const models = {
    observedTip: { findMany: async () => [t], updateMany: async () => ({ count: 0 }) },
    moneroAccount: { findMany: async () => [account] },
    $transaction: async (fn) => {
      return await fn({
        $executeRaw: async () => 1,
        $queryRaw: async (...args) => {
          const sql = Array.isArray(args[0]) ? args[0].join('') : args[0].text
          return sql.includes('FOR UPDATE') ? [{ id: null, state: 'PENDING', receiptRecordedAt: null }] : [{ subName: 'stasher' }]
        },
        abuseSignal: { create: async ({ data }) => { signalData = data } }
      })
    }
  }
  const out = await runWithReceiptLock({
    models, lwsClient: lws, daemonClient: fx.daemon, apply: async () => { applied = true; return 0n }
  })
  expect(out).toEqual({ recovered: 0, expired: 0, excluded: 1, pidFallback: 1 })
  expect(applied).toBe(false)
  expect(signalData).toMatchObject({ kind: 'SELF_SEND_EXCLUDED', paymentId: realPid })
})

test('daemon failure during the fallback does NOT expire unmatched tips (anti-strand)', async () => {
  // 7 hours old (younger than the 24h backstop), unmatched, and the raw-tx
  // fetch fails: expiring now would strand a possibly-paid tip; the next run
  // retries.
  const t = tip({ id: 32n, detectedAt: new Date(Date.now() - 7 * HOUR_MS) })
  const fx = wrongPidFixture({ pidHex: t.paymentId, txHash: 'deadbeef' })
  const account = fx.account({ viewKey: fx.viewKey })
  const lws = {
    getAddressTxs: async () => ({
      transactions: [{ hash: 'deadbeef', height: 100, payment_id: 'd048685749d57220', piconeros: 1000000000n, spent_outputs: [] }],
      blockchain_height: 110
    })
  }
  let expiredWhere = null
  const models = {
    observedTip: { findMany: async () => [t], updateMany: async ({ where }) => { expiredWhere = where; return { count: 1 } } },
    moneroAccount: { findMany: async () => [account] },
    $transaction: async () => {}
  }
  const daemon = {
    getTransactions: async () => { throw new Error('monerod get_transactions unavailable') }
  }
  const out = await runWithReceiptLock({ models, lwsClient: lws, daemonClient: daemon, apply: async () => {} })
  expect(out).toEqual({ recovered: 0, expired: 0, excluded: 0, pidFallback: 0 })
  expect(expiredWhere).toBeNull()
  // Fixed category only — the transport message (which can embed view-key or
  // payload material for other failure classes) never reaches the alert.
  expect(alert).toHaveBeenCalledWith('warn', 'lws raw-decrypt fallback failed',
    expect.stringContaining('RAW_LOOKUP_FAILED'),
    expect.objectContaining({ dedupeKey: 'lws-pid-fallback-error' }))
  expect(alert.mock.calls.map(args => args.join(' ')).join('\n')).not.toContain('monerod get_transactions unavailable')
})

test('a DB error while expiring past the backstop is not misclassified as a raw-lookup failure', async () => {
  // The raw-decrypt fallback returns INCOMPLETE evidence (no throw), so the
  // incomplete branch runs; expirePastBackstop then throws a DB error while
  // writing the EXPIRED transition. That error must propagate as-is — it must
  // NOT be re-caught and re-alerted as a raw-lookup failure.
  const t = tip({ id: 90n, paymentId: 'ffffffffffffffff', detectedAt: new Date(Date.now() - 25 * HOUR_MS) })
  const account = { id: 7, address: 'ADDR', status: 'ACTIVE', viewKey: {}, subaddresses: [] }
  const lws = {
    getAddressTxs: async () => ({
      transactions: [{ hash: 'cafebabe', height: 100, payment_id: 'd048685749d57220', piconeros: 1n, spent_outputs: [] }],
      blockchain_height: 110
    })
  }
  const models = {
    observedTip: {
      findMany: async () => [t],
      updateMany: async () => { throw new Error('db error during expiry') }
    },
    moneroAccount: { findMany: async () => [account] },
    $transaction: async () => {}
  }
  const rawReader = {
    read: async () => ({ raws: [], missingHashes: ['cafebabe'], stats: { requested: 1, cached: 0, fetched: 0, batches: 1, retries: 0 } })
  }
  await expect(runWithReceiptLock({ models, lwsClient: lws, rawReader, apply: async () => {} }))
    .rejects.toThrow('db error during expiry')
  // the incomplete branch alerted, but the DB error was not re-reported as a
  // raw-lookup failure
  expect(alert).toHaveBeenCalledWith('warn', 'lws raw-decrypt fallback incomplete', expect.any(String), expect.objectContaining({ dedupeKey: 'lws-pid-fallback-incomplete-7' }))
  expect(alert).not.toHaveBeenCalledWith('warn', 'lws raw-decrypt fallback failed', expect.any(String), expect.anything())
})

test('an unpaid tip past the 24h backstop expires even when the raw lookup fails', async () => {
  const t = tip({ id: 64n, detectedAt: new Date(Date.now() - 25 * HOUR_MS) })
  const fx = wrongPidFixture({ pidHex: t.paymentId, txHash: 'deadbeef' })
  const account = fx.account({ viewKey: fx.viewKey })
  const lws = {
    getAddressTxs: async () => ({
      transactions: [{ hash: 'deadbeef', height: 100, payment_id: 'd048685749d57220', piconeros: 1000000000n, spent_outputs: [] }],
      blockchain_height: 110
    })
  }
  let expiredWhere = null
  const models = {
    observedTip: { findMany: async () => [t], updateMany: async ({ where }) => { expiredWhere = where; return { count: 1 } } },
    moneroAccount: { findMany: async () => [account] },
    $transaction: async () => {}
  }
  const daemon = { getTransactions: async () => { throw new Error('monerod get_transactions unavailable') } }
  const out = await runWithReceiptLock({ models, lwsClient: lws, daemonClient: daemon, apply: async () => {} })
  expect(out.expired).toBe(1)
  expect(expiredWhere).toEqual({ id: 64n, state: 'PENDING', receiptRecordedAt: null })
  expect(alert).toHaveBeenCalledWith('warn', 'lws raw-decrypt fallback failed', expect.any(String), { dedupeKey: 'lws-pid-fallback-error' })
})

test.each([
  ['DAEMON_TIMEOUT', 'DAEMON_TIMEOUT'],
  ['RAW_SCAN_BUDGET_EXHAUSTED', 'RAW_SCAN_BUDGET_EXHAUSTED'],
  ['RAW_EVIDENCE_RESPONSE_INVALID', 'RAW_EVIDENCE_RESPONSE_INVALID'],
  ['SOME_UNKNOWN_CODE', 'RAW_LOOKUP_FAILED']
])('fallback failure alert surfaces only the fixed category for %s', async (code, expected) => {
  const t = tip({ id: 43n, detectedAt: new Date(Date.now() - 7 * HOUR_MS) })
  const account = { id: 7, address: 'ADDR', status: 'ACTIVE', viewKey: {}, subaddresses: [] }
  const lws = {
    getAddressTxs: async () => ({
      transactions: [{ hash: 'cafebabe', height: 100, payment_id: 'd048685749d57220', piconeros: 1000000000n, spent_outputs: [] }],
      blockchain_height: 110
    })
  }
  let expiredWhere = null
  const models = {
    observedTip: { findMany: async () => [t], updateMany: async ({ where }) => { expiredWhere = where; return { count: 1 } } },
    moneroAccount: { findMany: async () => [account] },
    $transaction: async () => {}
  }
  const rawReader = {
    read: async () => {
      throw Object.assign(new Error(`sensitive-detail-${code}`), { code })
    }
  }
  const out = await runWithReceiptLock({ models, lwsClient: lws, rawReader, apply: async () => {} })
  expect(out).toEqual({ recovered: 0, expired: 0, excluded: 0, pidFallback: 0 })
  expect(expiredWhere).toBeNull()
  expect(alert).toHaveBeenCalledWith('warn', 'lws raw-decrypt fallback failed',
    expect.stringContaining(expected), { dedupeKey: 'lws-pid-fallback-error' })
  const alerted = alert.mock.calls.map(args => args.join(' ')).join('\n')
  expect(alerted).not.toContain('sensitive-detail-')
  if (code !== expected) expect(alerted).not.toContain(code)
})

test('fallback that runs clean still expires genuinely unpaid tips', async () => {
  const t = tip({ id: 33n, paymentId: 'ffffffffffffffff', detectedAt: new Date(Date.now() - (2 * 24 * 60 * 60 * 1000)) })
  const fx = wrongPidFixture({ pidHex: '0000000000000000', txHash: 'cafebabe' })
  const account = fx.account({ viewKey: fx.viewKey })
  const lws = {
    getAddressTxs: async () => ({
      // one tx on the account whose (wrong) pid matches nothing we issued
      transactions: [{ hash: 'cafebabe', height: 100, payment_id: 'd048685749d57220', piconeros: 1000000000n, spent_outputs: [] }],
      blockchain_height: 110,
      scanned_block_height: 110
    })
  }
  let expiredWhere = null
  const models = {
    observedTip: { findMany: async () => [t], updateMany: async ({ where }) => { expiredWhere = where; return { count: 1 } } },
    moneroAccount: { findMany: async () => [account] },
    chainState: CHAIN_TIP,
    $transaction: async () => {}
  }
  const out = await runWithReceiptLock({ models, lwsClient: lws, daemonClient: fx.daemon, apply: async () => {} })
  expect(out).toEqual({ recovered: 0, expired: 1, excluded: 0, pidFallback: 0 })
  expect(expiredWhere).toEqual({ id: 33n, state: 'PENDING', receiptRecordedAt: null })
})

test('a partial raw response recovers a proven tip but defers expiry of the unmatched remainder', async () => {
  // One candidate hash is answered, the other is missing. The proven tip is
  // recovered (missing evidence never blocks a cryptographic match), but the
  // still-unmatched expired-age tip must NOT be expired from a partial read.
  const realPid = '661bf254912cb9f7'
  const servedPid = 'd048685749d57220'
  const txHash = 'b9c84119f7275b39'
  const missingHash = 'cccc000000000000000000000000000000000000000000000000000000000000'
  const recoverable = tip({ id: 46n, paymentId: realPid, tipperId: 6 })
  const unpaid = tip({ id: 47n, paymentId: 'ffffffffffffffff', detectedAt: new Date(Date.now() - 7 * HOUR_MS) })
  const fx = wrongPidFixture({ pidHex: realPid, txHash })
  const account = fx.account({ viewKey: fx.viewKey })
  const lws = {
    getAddressTxs: async () => ({
      transactions: [
        { hash: txHash, height: 3216990, payment_id: servedPid, piconeros: 1000000000n, spent_outputs: [{ sender: { maj_i: 4, min_i: 2 } }] },
        { hash: missingHash, height: 100, payment_id: servedPid, piconeros: 1n, spent_outputs: [] }
      ],
      blockchain_height: 3217000
    })
  }
  let expiredWhere = null
  const models = {
    observedTip: {
      findMany: async () => [recoverable, unpaid],
      updateMany: async ({ where }) => { expiredWhere = where; return { count: 1 } }
    },
    moneroAccount: { findMany: async () => [account] },
    $transaction: async (fn) => { return await fn({ $executeRaw: async () => 1 }) }
  }
  const daemon = { getTransactions: async () => [{ hash: txHash, extra: fx.extra }] }
  const rawReader = createReconciliationRawReader({ daemon, sleep: async () => {}, random: () => 0 })
  const out = await runWithReceiptLock({ models, lwsClient: lws, rawReader, apply: async () => 700000000n })
  expect(out).toEqual({ recovered: 1, expired: 0, excluded: 0, pidFallback: 1 })
  expect(expiredWhere).toBeNull()
  expect(alert).toHaveBeenCalledWith(
    'warn', 'lws raw-decrypt fallback incomplete', expect.any(String),
    expect.objectContaining({ dedupeKey: 'lws-pid-fallback-incomplete-7' })
  )
})

test('an unpaid tip past the 24h backstop expires on a partial raw response, a proven tip still stands', async () => {
  const realPid = '661bf254912cb9f7'
  const txHash = 'b9c84119f7275b39'
  const recoverable = tip({ id: 65n, paymentId: realPid, tipperId: 6 })
  const unpaid = tip({ id: 66n, paymentId: 'ffffffffffffffff', detectedAt: new Date(Date.now() - 25 * HOUR_MS) })
  const fx = wrongPidFixture({ pidHex: realPid, txHash })
  const account = fx.account({ viewKey: fx.viewKey })
  const lws = {
    getAddressTxs: async () => ({
      transactions: [
        { hash: txHash, height: 3216990, payment_id: 'd048685749d57220', piconeros: 1000000000n, spent_outputs: [{ sender: { maj_i: 4, min_i: 2 } }] },
        { hash: 'cccc000000000000000000000000000000000000000000000000000000000000', height: 100, payment_id: 'd048685749d57220', piconeros: 1n, spent_outputs: [] }
      ],
      blockchain_height: 3217000
    })
  }
  const expired = []
  const models = {
    observedTip: { findMany: async () => [recoverable, unpaid], updateMany: async ({ where }) => { expired.push(where); return { count: 1 } } },
    moneroAccount: { findMany: async () => [account] },
    $transaction: async (fn) => { return await fn({ $executeRaw: async () => 1 }) }
  }
  const rawReader = createReconciliationRawReader({ daemon: { getTransactions: async () => [{ hash: txHash, extra: fx.extra }] }, sleep: async () => {}, random: () => 0 })
  const out = await runWithReceiptLock({ models, lwsClient: lws, rawReader, apply: async () => 700000000n })
  expect(out.recovered).toBe(1)
  expect(out.expired).toBe(1)
  expect(expired).toEqual([{ id: 66n, state: 'PENDING', receiptRecordedAt: null }])
})

test('zero raw candidates is a complete pass with no RPC (unpaid tips still expire)', async () => {
  const t = tip({ id: 52n, paymentId: 'ffffffffffffffff', detectedAt: new Date(Date.now() - (2 * 24 * 60 * 60 * 1000)) })
  const account = { id: 7, address: 'ADDR', status: 'ACTIVE', viewKey: {}, subaddresses: [] }
  const lws = { getAddressTxs: async () => ({ transactions: [], blockchain_height: 110, scanned_block_height: 110 }) }
  let expiredWhere = null
  const models = {
    observedTip: {
      findMany: async () => [t],
      updateMany: async ({ where }) => { expiredWhere = where; return { count: 1 } }
    },
    moneroAccount: { findMany: async () => [account] },
    chainState: CHAIN_TIP,
    $transaction: async () => {}
  }
  const rawReader = { read: jest.fn(async () => { throw new Error('must not be called') }) }
  const out = await runWithReceiptLock({ models, lwsClient: lws, rawReader, apply: async () => {} })
  expect(out).toEqual({ recovered: 0, expired: 1, excluded: 0, pidFallback: 0 })
  expect(expiredWhere).toEqual({ id: 52n, state: 'PENDING', receiptRecordedAt: null })
  expect(rawReader.read).not.toHaveBeenCalled()
})

test('account-local freshness: a warm reader re-joins cached raw bytes to the CURRENT lws row', async () => {
  // The reader caches only the public `extra` bytes. Height/amount/spent
  // metadata must keep coming from the fresh lws scan row, or a stale amount
  // could be credited (or a fresh self-send missed).
  const realPid = '661bf254912cb9f7'
  const servedPid = 'd048685749d57220'
  const txHash = 'b9c84119f7275b39'
  const fx = wrongPidFixture({ pidHex: realPid, txHash })
  const account = fx.account({ viewKey: fx.viewKey })
  const daemon = { getTransactions: jest.fn(async () => [{ hash: txHash, extra: fx.extra }]) }
  const rawReader = createReconciliationRawReader({ daemon, sleep: async () => {}, random: () => 0 })
  const row = over => ({
    hash: txHash,
    height: 100,
    payment_id: servedPid,
    piconeros: 1000000000n,
    spent_outputs: [{ sender: { maj_i: 4, min_i: 2 } }],
    ...over
  })

  // Run 1 (cold): reads and caches the raw bytes. Nothing matches; complete
  // evidence lets the decoy's stale unpaid tip expire.
  const decoy = tip({ id: 48n, paymentId: 'ffffffffffffffff', detectedAt: new Date(Date.now() - (2 * 24 * 60 * 60 * 1000)) })
  const models1 = {
    observedTip: { findMany: async () => [decoy], updateMany: async () => ({ count: 1 }) },
    moneroAccount: { findMany: async () => [account] },
    chainState: CHAIN_TIP,
    $transaction: async () => {}
  }
  const first = await runWithReceiptLock({
    models: models1,
    lwsClient: { getAddressTxs: async () => ({ transactions: [row()], blockchain_height: 110, scanned_block_height: 110 }) },
    rawReader,
    apply: async () => {}
  })
  expect(first).toEqual({ recovered: 0, expired: 1, excluded: 0, pidFallback: 0 })
  expect(daemon.getTransactions).toHaveBeenCalledTimes(1)

  // Run 2 (warm): lws serves CHANGED height/amount for the same tx; the claim
  // must bind the fresh row, not any remembered metadata.
  const fresh = tip({ id: 49n, paymentId: realPid, tipperId: 6 })
  const execs = []
  const models2 = {
    observedTip: { findMany: async () => [fresh], updateMany: async () => ({ count: 0 }) },
    moneroAccount: { findMany: async () => [account] },
    chainState: CHAIN_TIP,
    $transaction: async (fn) => {
      return await fn({
        $executeRaw: async (...args) => {
          const q = args[0]
          execs.push({ sql: Array.isArray(q) ? q.join('') : q.text, vals: [...args].slice(1).flat() })
          return 1
        },
        $queryRaw: async (...args) => {
          const sql = Array.isArray(args[0]) ? args[0].join('') : args[0].text
          if (sql.includes('FOR UPDATE')) return [{ id: null, state: 'PENDING', receiptRecordedAt: null }]
          execs.push({ sql, vals: [...args].slice(1).flat() })
          return sql.includes('RETURNING "piconeros"') ? [{ piconeros: 2500000000n }] : []
        }
      })
    }
  }
  const lws2 = { getAddressTxs: async () => ({ transactions: [row({ height: 222, piconeros: 2500000000n })], blockchain_height: 300, scanned_block_height: 300 }) }
  const second = await runWithReceiptLock({ models: models2, lwsClient: lws2, rawReader, apply: async () => 700000000n })
  expect(second).toEqual({ recovered: 1, expired: 0, excluded: 0, pidFallback: 1 })
  expect(daemon.getTransactions).toHaveBeenCalledTimes(1) // warm cache: no second RPC
  const detected = execs.find(e => e.sql.includes("state = 'DETECTED'") && e.sql.includes("state = 'PENDING'"))
  expect(detected).toBeDefined()
  // The fresh lws row's height/amount are bound by the receipt write, which is
  // what the claim then transitions; the claim never rewrites the tuple.
  const receipt = execs.find(e => e.sql.includes('"receiptRecordedAt" = NOW()'))
  expect(receipt).toBeDefined()
  expect(receipt.vals).toContain(222)
  expect(receipt.vals).toContain(2500000000n)
  expect(detected.vals).toContain(txHash)
  expect(detected.sql).not.toContain('height =')
  expect(detected.sql).not.toContain('piconeros =')

  // Restart: a new reader starts cold and refetches; the safety verdict is
  // unchanged, only the RPC count moves.
  const restarted = createReconciliationRawReader({ daemon, sleep: async () => {}, random: () => 0 })
  const third = await runWithReceiptLock({ models: models2, lwsClient: lws2, rawReader: restarted, apply: async () => 700000000n })
  expect(third).toEqual({ recovered: 1, expired: 0, excluded: 0, pidFallback: 1 })
  expect(daemon.getTransactions).toHaveBeenCalledTimes(2)
})

test('a hash removed from the current lws scan cannot mint a receipt from cached raw bytes', async () => {
  const realPid = '661bf254912cb9f7'
  const servedPid = 'd048685749d57220'
  const txHash = 'b9c84119f7275b39'
  const fx = wrongPidFixture({ pidHex: realPid, txHash })
  const account = fx.account({ viewKey: fx.viewKey })
  const daemon = { getTransactions: jest.fn(async () => [{ hash: txHash, extra: fx.extra }]) }
  const rawReader = createReconciliationRawReader({ daemon, sleep: async () => {}, random: () => 0 })
  const read = jest.spyOn(rawReader, 'read')

  // Run 1: the current scan anchors the tx, so its extra enters the cache.
  const decoy = tip({ id: 60n, paymentId: 'ffffffffffffffff', detectedAt: new Date(Date.now() - (2 * 24 * 60 * 60 * 1000)) })
  const models1 = {
    observedTip: { findMany: async () => [decoy], updateMany: async () => ({ count: 1 }) },
    moneroAccount: { findMany: async () => [account] },
    chainState: CHAIN_TIP,
    $transaction: async () => {}
  }
  const lws1 = {
    getAddressTxs: async () => ({
      transactions: [{ hash: txHash, height: 3216990, payment_id: servedPid, piconeros: 1000000000n, spent_outputs: [] }],
      blockchain_height: 3217000,
      scanned_block_height: 3217000
    })
  }
  const first = await runWithReceiptLock({ models: models1, lwsClient: lws1, rawReader, apply: async () => {} })
  expect(first).toEqual({ recovered: 0, expired: 1, excluded: 0, pidFallback: 0 })
  expect(read).toHaveBeenCalledTimes(1)

  // Run 2: lws no longer serves the row. The cached extra still decrypts to
  // realPid, but with no current row to anchor it, no receipt may be built.
  const trap = tip({ id: 61n, paymentId: realPid })
  const claimed = []
  const models2 = {
    observedTip: { findMany: async () => [trap], updateMany: async () => ({ count: 0 }) },
    moneroAccount: { findMany: async () => [account] },
    chainState: CHAIN_TIP,
    $transaction: async () => {}
  }
  const lws2 = { getAddressTxs: async () => ({ transactions: [], blockchain_height: 3217000, scanned_block_height: 3217000 }) }
  const second = await runWithReceiptLock({
    models: models2, lwsClient: lws2, rawReader, apply: async () => { claimed.push(trap.id) }
  })
  expect(second).toEqual({ recovered: 0, expired: 0, excluded: 0, pidFallback: 0 })
  expect(claimed).toEqual([])
  expect(read).toHaveBeenCalledTimes(1) // zero candidates: the cache is never re-read
  expect(daemon.getTransactions).toHaveBeenCalledTimes(1) // only the warming read
})

test('raw acquisition summary logs counts only — no hashes, keys, or payloads', async () => {
  const realPid = '661bf254912cb9f7'
  const servedPid = 'd048685749d57220'
  const txHash = 'b9c84119f7275b39'
  const missingHash = 'cccc000000000000000000000000000000000000000000000000000000000000'
  const t = tip({ id: 45n, paymentId: realPid, tipperId: 6 })
  const fx = wrongPidFixture({ pidHex: realPid, txHash })
  const account = fx.account({ viewKey: fx.viewKey })
  const lws = {
    getAddressTxs: async () => ({
      transactions: [
        { hash: txHash, height: 3216990, payment_id: servedPid, piconeros: 1000000000n, spent_outputs: [{ sender: { maj_i: 4, min_i: 2 } }] },
        { hash: missingHash, height: 100, payment_id: servedPid, piconeros: 1n, spent_outputs: [] }
      ],
      blockchain_height: 3217000
    })
  }
  const daemon = { getTransactions: async () => [{ hash: txHash, extra: fx.extra }] }
  const rawReader = createReconciliationRawReader({ daemon, sleep: async () => {}, random: () => 0 })
  const models = {
    observedTip: { findMany: async () => [t], updateMany: async () => ({ count: 0 }) },
    moneroAccount: { findMany: async () => [account] },
    $transaction: async (fn) => { return await fn({ $executeRaw: async () => 1 }) }
  }
  const log = jest.spyOn(console, 'log').mockImplementation(() => {})
  try {
    const out = await runWithReceiptLock({ models, lwsClient: lws, rawReader, apply: async () => 700000000n })
    expect(out).toEqual({ recovered: 1, expired: 0, excluded: 0, pidFallback: 1 })
    const logged = log.mock.calls.map(args => args.join(' ')).join('\n')
    expect(logged).toContain('requested=2')
    expect(logged).toContain('fetched=1')
    expect(logged).toContain('missing=1')
    expect(logged).not.toContain(txHash)
    expect(logged).not.toContain(missingHash)
    expect(logged).not.toContain(servedPid)
    expect(logged).not.toContain(realPid)
  } finally {
    log.mockRestore()
  }
})

test('fallback is skipped entirely when no daemon is injected (legacy callers keep today\'s behavior)', async () => {
  const t = tip({ id: 34n, detectedAt: new Date(Date.now() - (2 * 24 * 60 * 60 * 1000)) })
  const account = { id: 7, address: 'ADDR', status: 'ACTIVE', viewKey: {}, subaddresses: [] }
  const lws = { getAddressTxs: async () => ({ transactions: [], blockchain_height: 110, scanned_block_height: 110 }) }
  let expiredWhere = null
  const models = {
    observedTip: { findMany: async () => [t], updateMany: async ({ where }) => { expiredWhere = where; return { count: 1 } } },
    moneroAccount: { findMany: async () => [account] },
    chainState: CHAIN_TIP,
    $transaction: async () => {}
  }
  const out = await runWithReceiptLock({ models, lwsClient: lws, apply: async () => {} })
  expect(out).toEqual({ recovered: 0, expired: 1, excluded: 0, pidFallback: 0 })
  expect(expiredWhere).toEqual({ id: 34n, state: 'PENDING', receiptRecordedAt: null })
})

test('chunked fallback recovers a wrong-pid tip on an account with >100 transactions (no silent cap failure)', async () => {
  const realPid = '661bf254912cb9f7'
  const servedPid = 'd048685749d57220'
  const txHash = 'aaaa000000000000000000000000000000000000000000000000000000000000'
  const t = tip({
    id: 40n,
    paymentId: realPid,
    tipperId: 6,
    detectedAt: new Date(Date.now() - (2 * 24 * 60 * 60 * 1000))
  })
  const fx = wrongPidFixture({ pidHex: realPid, txHash })
  const account = fx.account({ viewKey: fx.viewKey })
  // 153 unrelated historical txs + the misattributed one = 154 candidates:
  // over monerod restricted mode's 100-hash cap, so the pre-fix client sent
  // ONE oversized request and got a silent [] -> the tip expired (2026-09-15).
  const history = Array.from({ length: 153 }, (_, i) => ({
    hash: 'bbbb' + i.toString(16).padStart(60, '0'),
    height: 100 + i,
    payment_id: 'ffff' + i.toString(16).padStart(12, '0'),
    piconeros: 1000000000n,
    spent_outputs: []
  }))
  history.push({
    hash: txHash,
    height: 3216990,
    payment_id: servedPid,
    piconeros: 1000000000n,
    spent_outputs: [{ sender: { maj_i: 4, min_i: 2 } }]
  })
  const lws = {
    getAddressTxs: async () => ({ transactions: history, blockchain_height: 3217000 })
  }
  const requests = []
  const transport = async (url, { body }) => {
    const { txs_hashes: batch } = JSON.parse(body)
    requests.push(batch.length)
    if (batch.length > 100) {
      // the pre-fix cap response shape: HTTP 200, status message, NO txs array
      return { status: 200, ok: true, text: async () => JSON.stringify({ status: 'Too many transactions requested in restricted mode' }) }
    }
    return {
      status: 200,
      ok: true,
      text: async () => JSON.stringify({
        status: 'OK',
        // Genuine full evidence: every requested hash is answered (empty extra
        // for the unrelated history), so this run is COMPLETE. An omission
        // here would make the fixture silently incomplete and unable to assert
        // exhaustive expiry safety.
        txs: batch.map(h => ({
          tx_hash: h,
          as_json: JSON.stringify({ extra: h === txHash ? Array.from(fx.extra) : [] })
        }))
      })
    }
  }
  const daemon = createDaemonClient({ daemonUrl: 'http://monerod:38081', transport })
  // Fresh reader: module-level singleton cache state must not hide requests.
  const rawReader = createReconciliationRawReader({ daemon, sleep: async () => {}, random: () => 0 })
  let expiredWhere = null
  let applied = false
  const models = {
    observedTip: {
      findMany: async () => [t],
      updateMany: async ({ where }) => { expiredWhere = where; return { count: 1 } }
    },
    moneroAccount: { findMany: async () => [account] },
    $transaction: async (fn) => { return await fn({ $executeRaw: async () => 1 }) }
  }
  const out = await runWithReceiptLock({
    models,
    lwsClient: lws,
    rawReader,
    apply: async () => { applied = true; return 700000000n }
  })
  expect(out).toEqual({ recovered: 1, expired: 0, excluded: 0, pidFallback: 1 })
  expect(applied).toBe(true)
  expect(expiredWhere).toBeNull()
  // acceptance criterion: no /get_transactions request exceeds the 100-hash cap
  expect(requests.every(n => n <= 100)).toBe(true)
  expect(requests).toEqual([50, 50, 50, 4])
})

test('a non-empty candidate list with zero raw evidence is incomplete: expiry deferred, no updateMany', async () => {
  // A non-empty candidate list answered with NO usable raw records is the
  // exact shape a lookup failure takes (restricted-cap [] or a shrunken
  // response). Missing evidence is not proof of nonpayment: the tip must stay
  // PENDING and the next 2-min run retries — never expire on incomplete data.
  const t = tip({
    id: 41n,
    paymentId: 'ffffffffffffffff',
    detectedAt: new Date(Date.now() - 7 * HOUR_MS)
  })
  const account = { id: 7, address: 'ADDR', status: 'ACTIVE', viewKey: {}, subaddresses: [] }
  const lws = {
    getAddressTxs: async () => ({
      transactions: [{ hash: 'cafebabe', height: 100, payment_id: 'd048685749d57220', piconeros: 1000000000n, spent_outputs: [] }],
      blockchain_height: 110
    })
  }
  let expiredWhere = null
  const models = {
    observedTip: {
      findMany: async () => [t],
      updateMany: async ({ where }) => { expiredWhere = where; return { count: 1 } }
    },
    moneroAccount: { findMany: async () => [account] },
    $transaction: async () => {}
  }
  const daemon = { getTransactions: async () => [] }
  const rawReader = createReconciliationRawReader({ daemon, sleep: async () => {}, random: () => 0 })
  const out = await runWithReceiptLock({ models, lwsClient: lws, rawReader, apply: async () => {} })
  expect(out).toEqual({ recovered: 0, expired: 0, excluded: 0, pidFallback: 0 })
  expect(expiredWhere).toBeNull()
  expect(alert).toHaveBeenCalledWith(
    'warn', 'lws raw-decrypt fallback incomplete', expect.any(String),
    expect.objectContaining({ dedupeKey: 'lws-pid-fallback-incomplete-7' })
  )
})

test('a malformed raw extra is missing evidence: expiry deferred, then refetched once corrected', async () => {
  // End-to-end: '01zz' used to be silently truncated by
  // Buffer.from(hex) into [0x01], so the daemonClient returned a "valid"
  // Buffer, the reader counted the hash as available, the pass reported
  // COMPLETE, and an unmatched, expired-age tip was EXPIRED off a malformed
  // acquisition — and the malformed bytes then served from cache. After the
  // fix the record is omitted (hash missing -> incomplete -> deferral), and a
  // later read with corrected bytes must hit the RPC again.
  const realPid = '661bf254912cb9f7'
  const servedPid = 'd048685749d57220'
  const txHash = 'b9c84119f7275b39'
  const t = tip({
    id: 50n,
    paymentId: realPid,
    tipperId: 6,
    detectedAt: new Date(Date.now() - 7 * HOUR_MS)
  })
  const fx = wrongPidFixture({ pidHex: realPid, txHash })
  const account = fx.account({ viewKey: fx.viewKey })
  const lws = {
    getAddressTxs: async () => ({
      transactions: [{ hash: txHash, height: 3216990, payment_id: servedPid, piconeros: 1000000000n, spent_outputs: [{ sender: { maj_i: 4, min_i: 2 } }] }],
      blockchain_height: 3217000
    })
  }
  const requestedHashes = []
  let malformed = true
  const transport = async (url, { body }) => {
    const { txs_hashes: batch } = JSON.parse(body)
    requestedHashes.push(...batch)
    return {
      status: 200,
      ok: true,
      text: async () => JSON.stringify({
        status: 'OK',
        txs: batch.map(h => ({
          tx_hash: h,
          as_json: JSON.stringify({ extra: malformed ? '01zz' : Array.from(fx.extra) })
        }))
      })
    }
  }
  const daemon = createDaemonClient({ daemonUrl: 'http://monerod:38081', transport })
  const rawReader = createReconciliationRawReader({ daemon, sleep: async () => {}, random: () => 0 })
  const expiredWheres = []
  const models = {
    observedTip: {
      findMany: async () => [t],
      updateMany: async ({ where }) => { expiredWheres.push(where); return { count: 1 } }
    },
    moneroAccount: { findMany: async () => [account] },
    $transaction: async (fn) => {
      return await fn({
        $executeRaw: async () => 1,
        $queryRaw: async (...args) => {
          const sql = Array.isArray(args[0]) ? args[0].join('') : args[0].text
          return sql.includes('FOR UPDATE') ? [{ id: t.id, state: 'PENDING', receiptRecordedAt: null }] : [{ subName: null }]
        },
        abuseSignal: { create: async () => {} }
      })
    }
  }

  const first = await runWithReceiptLock({
    models, lwsClient: lws, rawReader, apply: async () => { throw new Error('must not apply') }
  })
  expect(first).toEqual({ recovered: 0, expired: 0, excluded: 0, pidFallback: 0 })
  expect(expiredWheres).toEqual([]) // no EXPIRED updateMany off malformed evidence
  expect(alert).toHaveBeenCalledWith(
    'warn', 'lws raw-decrypt fallback incomplete', expect.any(String),
    expect.objectContaining({ dedupeKey: 'lws-pid-fallback-incomplete-7' })
  )
  expect(requestedHashes).toEqual([txHash])

  // Corrected acquisition: the malformed response warmed nothing, so the same
  // hash is fetched again and now recovers the tip.
  malformed = false
  const second = await runWithReceiptLock({
    models, lwsClient: lws, rawReader, apply: async () => 700000000n
  })
  expect(second).toEqual({ recovered: 1, expired: 0, excluded: 0, pidFallback: 1 })
  expect(requestedHashes).toEqual([txHash, txHash])
  expect(expiredWheres).toEqual([])
})

// The claim transaction of the stub models: `claim` answers the claim
// statement (the value a real transaction returns as rows affected). It is
// the one that SETS state = 'DETECTED'; the rankPiconeros update that follows
// a won claim only reads that state.
const claimTransaction = (claim) => async (fn) => {
  return await fn({
    // The receipt writer's row lock: every test tip reaches the claim through a
    // PENDING row with no receipt yet unless it overrides `$queryRaw`. The
    // DETECTED claim returns the row's stored amount through
    // $queryRaw ... RETURNING "piconeros"; `claim` answers it (1/0 legacy
    // forms are normalised to rows).
    $queryRaw: async (...args) => {
      const sql = Array.isArray(args[0]) ? args[0].join('') : args[0].text
      if (sql.includes('FOR UPDATE')) return [{ id: null, state: 'PENDING', receiptRecordedAt: null }]
      if (!sql.includes('RETURNING "piconeros"')) return []
      const rows = claim()
      return Array.isArray(rows) ? rows : (rows > 0 ? [{ piconeros: 1000000000n }] : [])
    },
    $executeRaw: async () => 1
  })
}
// The shape Prisma 5.20 reports when Postgres aborts a raw statement with a
// serialization failure (rewardsDistributor.dynamicBudget.test.js).
const serializationFailure = () => Object.assign(
  new Error('could not serialize access due to concurrent update'), { code: 'P2010', meta: { code: '40001' } })
const alertText = () => alert.mock.calls.map(args => args.join(' ')).join('\n')

// One recoverable wrong-pid tip and one unpaid tip, both past the 24h backstop,
// on one account, answered by a partial raw response (the partial-response
// fixture above).
function provenAndUnpaid () {
  const realPid = '661bf254912cb9f7'
  const txHash = 'b9c84119f7275b39'
  const pastBackstop = new Date(Date.now() - 25 * HOUR_MS)
  const recoverable = tip({ id: 67n, paymentId: realPid, tipperId: 6, detectedAt: pastBackstop })
  const unpaid = tip({ id: 68n, paymentId: 'ffffffffffffffff', detectedAt: pastBackstop })
  const fx = wrongPidFixture({ pidHex: realPid, txHash })
  return {
    recoverable,
    unpaid,
    txHash,
    account: fx.account({ viewKey: fx.viewKey }),
    lws: {
      getAddressTxs: async () => ({
        transactions: [
          { hash: txHash, height: 3216990, payment_id: 'd048685749d57220', piconeros: 1000000000n, spent_outputs: [{ sender: { maj_i: 4, min_i: 2 } }] },
          { hash: 'cccc000000000000000000000000000000000000000000000000000000000000', height: 100, payment_id: 'd048685749d57220', piconeros: 1n, spent_outputs: [] }
        ],
        blockchain_height: 3217000
      })
    },
    rawReader: createReconciliationRawReader({ daemon: { getTransactions: async () => [{ hash: txHash, extra: fx.extra }] }, sleep: async () => {}, random: () => 0 })
  }
}

test('a proven tip keeps its receipt when its claim write fails, while the unpaid sibling still expires', async () => {
  const { recoverable, unpaid, account, lws, rawReader } = provenAndUnpaid()
  const updateMany = jest.fn(async () => ({ count: 1 }))
  const models = {
    observedTip: { findMany: async () => [recoverable, unpaid], updateMany },
    moneroAccount: { findMany: async () => [account] },
    $transaction: claimTransaction(() => { throw serializationFailure() })
  }
  const out = await runWithReceiptLock({ models, lwsClient: lws, rawReader, apply: async () => 700000000n })
  expect(out).toEqual({ recovered: 0, expired: 1, excluded: 0, pidFallback: 0 })
  // the proven tip keeps its state + receipt; only the unpaid sibling expires
  expect(updateMany).toHaveBeenCalledTimes(1)
  expect(updateMany).toHaveBeenCalledWith({
    where: { id: 68n, state: 'PENDING', receiptRecordedAt: null },
    data: { state: 'EXPIRED' }
  })
  expect(alert).toHaveBeenCalledWith('warn', 'tip claim write failed',
    expect.stringContaining('40001'), { dedupeKey: 'tip-claim-write-failed' })
  // fixed category only: neither the driver's text nor the evidence-failure
  // title may stand in for it
  expect(alertText()).not.toContain('could not serialize access')
  expect(alert).not.toHaveBeenCalledWith('warn', 'lws raw-decrypt fallback failed', expect.any(String), expect.anything())
})

test('control: the same fixture with the claim succeeding recovers the proven tip and expires only the unpaid one', async () => {
  const { recoverable, unpaid, account, lws, rawReader } = provenAndUnpaid()
  const expired = []
  const models = {
    observedTip: { findMany: async () => [recoverable, unpaid], updateMany: async ({ where }) => { expired.push(where); return { count: 1 } } },
    moneroAccount: { findMany: async () => [account] },
    $transaction: claimTransaction(() => 1)
  }
  const out = await runWithReceiptLock({ models, lwsClient: lws, rawReader, apply: async () => 700000000n })
  expect(out).toEqual({ recovered: 1, expired: 1, excluded: 0, pidFallback: 1 })
  expect(expired).toEqual([{ id: 68n, state: 'PENDING', receiptRecordedAt: null }])
})

test.each([
  ['a write conflict', Object.assign(new Error('Transaction failed due to a write conflict'), { code: 'P2034' }), 'P2034'],
  ['a raw serialization failure', serializationFailure(), '40001'],
  ['a raw deadlock', Object.assign(new Error('deadlock detected'), { code: 'P2010', meta: { code: '40P01' } }), '40P01'],
  ['a transaction API error', Object.assign(new Error('Transaction API error: transaction already closed'), { code: 'P2028' }), 'P2028'],
  ['an unknown error', new Error('connection reset'), 'CLAIM_WRITE_FAILED'],
  ['a non-error rejection', 'boom', 'CLAIM_WRITE_FAILED']
])('the claim-write alert surfaces only the fixed category for %s', async (_, claimError, category) => {
  const { recoverable, unpaid, account, lws, rawReader } = provenAndUnpaid()
  const updateMany = jest.fn(async () => ({ count: 1 }))
  const models = {
    observedTip: { findMany: async () => [recoverable, unpaid], updateMany },
    moneroAccount: { findMany: async () => [account] },
    $transaction: claimTransaction(() => { throw claimError })
  }
  const out = await runWithReceiptLock({ models, lwsClient: lws, rawReader, apply: async () => 700000000n })
  expect(out.expired).toBe(1)
  expect(updateMany).toHaveBeenCalledTimes(1)
  expect(updateMany).toHaveBeenCalledWith({
    where: { id: 68n, state: 'PENDING', receiptRecordedAt: null },
    data: { state: 'EXPIRED' }
  })
  expect(alert).toHaveBeenCalledWith('warn', 'tip claim write failed', expect.stringContaining(category), { dedupeKey: 'tip-claim-write-failed' })
  expect(alertText()).not.toContain('write conflict')
  expect(alertText()).not.toContain('deadlock detected')
  expect(alertText()).not.toContain('already closed')
  expect(alertText()).not.toContain('connection reset')
  expect(alertText()).not.toContain('boom')
})

test('claims that already succeeded before the failure keep their state and are still counted', async () => {
  // Two proven tips: the first claim commits, the second claim's write fails.
  const pastBackstop = new Date(Date.now() - 25 * HOUR_MS)
  const pidA = '1111111111111111'
  const pidB = '2222222222222222'
  const hashA = 'aaaa000000000000000000000000000000000000000000000000000000000000'
  const hashB = 'bbbb000000000000000000000000000000000000000000000000000000000000'
  const provenA = tip({ id: 71n, paymentId: pidA, tipperId: 6, detectedAt: pastBackstop })
  const provenB = tip({ id: 72n, paymentId: pidB, tipperId: 6, detectedAt: pastBackstop })
  const unpaid = tip({ id: 73n, paymentId: 'ffffffffffffffff', detectedAt: pastBackstop })
  const fxA = wrongPidFixture({ pidHex: pidA, txHash: hashA })
  const fxB = wrongPidFixture({ pidHex: pidB, txHash: hashB, viewKeyHex: fxA.viewKeyHex })
  const account = fxA.account({ viewKey: fxA.viewKey })
  const lws = {
    getAddressTxs: async () => ({
      transactions: [
        { hash: hashA, height: 3216990, payment_id: 'd048685749d57220', piconeros: 1000000000n, spent_outputs: [{ sender: { maj_i: 4, min_i: 2 } }] },
        { hash: hashB, height: 3216991, payment_id: 'eeeeeeeeeeeeeeee', piconeros: 1000000000n, spent_outputs: [{ sender: { maj_i: 4, min_i: 2 } }] }
      ],
      blockchain_height: 3217000
    })
  }
  const rawReader = createReconciliationRawReader({
    daemon: { getTransactions: async () => [{ hash: hashA, extra: fxA.extra }, { hash: hashB, extra: fxB.extra }] },
    sleep: async () => {},
    random: () => 0
  })
  let claims = 0
  const updateMany = jest.fn(async () => ({ count: 1 }))
  const models = {
    observedTip: {
      findMany: async () => [provenA, provenB, unpaid],
      updateMany
    },
    moneroAccount: { findMany: async () => [account] },
    chainState: CHAIN_TIP,
    // the first tip's claim commits; the second tip's claim write fails
    $transaction: claimTransaction(() => { if (++claims === 1) return 1; throw serializationFailure() })
  }
  const out = await runWithReceiptLock({ models, lwsClient: lws, rawReader, apply: async () => 700000000n })
  // the first claim is a real recovery (a missed webhook): it must be counted;
  // the failed one keeps its receipt; the unpaid sibling still expires
  expect(out).toEqual({ recovered: 1, expired: 1, excluded: 0, pidFallback: 1 })
  expect(updateMany).toHaveBeenCalledTimes(1)
  expect(updateMany).toHaveBeenCalledWith({
    where: { id: 73n, state: 'PENDING', receiptRecordedAt: null },
    data: { state: 'EXPIRED' }
  })
  expect(alert).toHaveBeenCalledWith('warn', 'tip claim write failed', expect.any(String), { dedupeKey: 'tip-claim-write-failed' })
})

test('a scan failure on one account does not abort the run and does not defeat the backstop', async () => {
  const broken = { id: 7, address: 'ADDR7', status: 'ACTIVE', viewKey: {}, subaddresses: [] }
  const healthy = { id: 8, address: 'ADDR8', status: 'ACTIVE', viewKey: {}, subaddresses: [] }
  const tips = [
    tip({ id: 80n, recipientAccountId: 7, detectedAt: new Date(Date.now() - 25 * HOUR_MS) }), // unpaid, past the backstop
    tip({ id: 81n, recipientAccountId: 7, paymentId: 'ffffffffffffffff', detectedAt: new Date(Date.now() - 7 * HOUR_MS) }), // unpaid, younger
    tip({ id: 82n, recipientAccountId: 8, paymentId: 'aabbccdd11223344' }) // paid: the pid-keyed pass recovers it
  ]
  const lws = {
    getAddressTxs: jest.fn(async (account) => {
      if (account.id === 7) throw new Error('monero-lws https://0.0.0.0:8443/get_address_txs network error (ECONNREFUSED)')
      return {
        transactions: [{ hash: 'deadbeef', height: 100, payment_id: 'AABBCCDD11223344', piconeros: 1000000000n, spent_outputs: [{ sender: { maj_i: 4, min_i: 2 } }] }],
        blockchain_height: 110,
        scanned_block_height: 110
      }
    })
  }
  const expired = []
  const models = {
    observedTip: { findMany: async () => tips, updateMany: async ({ where }) => { expired.push(where); return { count: 1 } } },
    moneroAccount: { findMany: async () => [broken, healthy] },
    chainState: CHAIN_TIP,
    $transaction: claimTransaction(() => 1)
  }
  const rawReader = { read: jest.fn(async () => { throw new Error('nothing was scanned, so nothing may be decrypted') }) }
  const out = await runWithReceiptLock({ models, lwsClient: lws, rawReader, apply: async () => 700000000n })
  expect(out).toEqual({ recovered: 1, expired: 1, excluded: 0, pidFallback: 0 })
  // on the broken account the 25-hour tip expires and the 7-hour tip stays PENDING
  expect(expired).toEqual([{ id: 80n, state: 'PENDING', receiptRecordedAt: null }])
  expect(rawReader.read).not.toHaveBeenCalled()
  expect(alert).toHaveBeenCalledWith('warn', 'lws account scan failed',
    expect.stringContaining('LWS_SCAN_FAILED'), { dedupeKey: 'reconcile-scan-failed' })
  expect(alertText()).not.toContain('ECONNREFUSED')
  // the scan-failure alert is not doubled by a "scanned unknown" lag alert
  expect(alert).not.toHaveBeenCalledWith('warn', 'tip expiry deferred: lws scan behind chain tip', expect.any(String), expect.anything())
})

test.each([
  ['an HTTP error', new LwsHttpError('https://0.0.0.0:8443/get_address_txs', 503), 'LWS_HTTP_ERROR'],
  ['a timeout', Object.assign(new Error('monero-lws timed out after 15000ms'), { name: 'LwsTimeoutError' }), 'LWS_TIMEOUT'],
  ['a network error', Object.assign(new Error('monero-lws network error'), { name: 'LwsNetworkError' }), 'LWS_NETWORK_ERROR'],
  ['an undecryptable view key', new Error('error:1C800064:Provider routines::bad decrypt'), 'LWS_SCAN_FAILED'],
  ['a non-error rejection', 'boom', 'LWS_SCAN_FAILED']
])('the scan-failure alert surfaces only the fixed category for %s', async (_, scanError, category) => {
  const t = tip({ id: 84n, detectedAt: new Date(Date.now() - 7 * HOUR_MS) })
  const account = { id: 7, address: 'ADDR', status: 'ACTIVE', viewKey: {}, subaddresses: [] }
  const models = {
    observedTip: { findMany: async () => [t], updateMany: jest.fn(async () => ({ count: 1 })) },
    moneroAccount: { findMany: async () => [account] },
    chainState: CHAIN_TIP,
    $transaction: async () => {}
  }
  const out = await runWithReceiptLock({ models, lwsClient: { getAddressTxs: async () => { throw scanError } }, apply: async () => {} })
  expect(out).toEqual({ recovered: 0, expired: 0, excluded: 0, pidFallback: 0 })
  expect(models.observedTip.updateMany).not.toHaveBeenCalled()
  expect(alert).toHaveBeenCalledWith('warn', 'lws account scan failed', expect.stringContaining(category), { dedupeKey: 'reconcile-scan-failed' })
  expect(alertText()).not.toContain('timed out')
  expect(alertText()).not.toContain('bad decrypt')
  expect(alertText()).not.toContain('boom')
})

// The duplicate-hash guard can make a pid-keyed claim a no-op: 0 rows when the
// hash is already credited to another tip, or the concurrent-race collision.
// Such a tip is unpaid as far as this run can tell and must reach the raw
// fallback and the expiry pass like any other unmatched tip.
test.each([
  // label, how the claim loses, tip age, scanned height, raw evidence, expected expired
  ['a 0-row claim, 25 hours old, scan current', 'zero rows', 25 * HOUR_MS, 110, 'complete', 1],
  ['a 0-row claim, 25 hours old, scan behind the chain tip', 'zero rows', 25 * HOUR_MS, 100, 'complete', 1],
  ['a 0-row claim, 7 hours old, scan behind the chain tip', 'zero rows', 7 * HOUR_MS, 100, 'complete', 0],
  ['a 0-row claim, 7 hours old, scan current', 'zero rows', 7 * HOUR_MS, 110, 'complete', 1],
  ['the collision no-op, 25 hours old, scan current', 'collision', 25 * HOUR_MS, 110, 'complete', 1],
  ['a 0-row claim, 7 hours old, incomplete raw evidence', 'zero rows', 7 * HOUR_MS, 110, 'incomplete', 0],
  ['a 0-row claim, 25 hours old, incomplete raw evidence', 'zero rows', 25 * HOUR_MS, 110, 'incomplete', 1]
])('a pid-keyed match that loses its hash is treated like any other unpaid tip: %s', async (_, loses, ageMs, scanned, evidence, expired) => {
  const t = tip({ id: 83n, detectedAt: new Date(Date.now() - ageMs) })
  // a real envelope: the complete-evidence rows hand the fallback a raw
  const account = { id: 7, address: 'ADDR', status: 'ACTIVE', viewKey: encryptViewKey(randomScalarHexLE()), subaddresses: [] }
  const lws = {
    getAddressTxs: async () => ({
      transactions: [
        { hash: 'deadbeef', height: 100, payment_id: 'AABBCCDD11223344', piconeros: 1000000000n, spent_outputs: [{ sender: { maj_i: 4, min_i: 2 } }] },
        // an unrelated tx: the raw fallback's only candidate
        { hash: 'cafebabe', height: 101, payment_id: 'd048685749d57220', piconeros: 1n, spent_outputs: [] }
      ],
      blockchain_height: 110,
      scanned_block_height: scanned
    })
  }
  const updateMany = jest.fn(async () => ({ count: 1 }))
  // The database's facts for a hash already credited elsewhere: the receipt
  // write's NOT EXISTS matches 0 rows, the row is still PENDING, and the hash
  // belongs to another tip.
  const findFirst = jest.fn(async ({ where }) =>
    where.txHash != null ? OTHER_TIP : { id: t.id, state: 'PENDING' })
  const models = {
    observedTip: { findMany: async () => [t], updateMany, findFirst },
    moneroAccount: { findMany: async () => [account] },
    chainState: CHAIN_TIP,
    $transaction: async (fn) => {
      return await fn({
        $executeRaw: async (...args) => {
          const sql = Array.isArray(args[0]) ? args[0].join('') : args[0].text
          if (sql.includes('"receiptRecordedAt" = NOW()')) return 0
          if (sql.includes("SET state = 'DETECTED'")) {
            if (loses === 'collision') throw Object.assign(new Error('Unique constraint failed on the fields: (`txHash`)'), { code: 'P2002' })
            return 0
          }
          return 1
        }
      })
    }
  }
  const rawReader = {
    read: jest.fn(async () => (evidence === 'complete'
      ? { raws: [{ hash: 'cafebabe', extra: Buffer.alloc(0) }], missingHashes: [], stats: { requested: 1, cached: 0, fetched: 1, batches: 1, retries: 0 } }
      : { raws: [], missingHashes: ['cafebabe'], stats: { requested: 1, cached: 0, fetched: 0, batches: 1, retries: 0 } }))
  }
  const out = await runWithReceiptLock({ models, lwsClient: lws, rawReader, apply: async () => {} })
  expect(out).toEqual({ recovered: 0, expired, excluded: 0, pidFallback: 0 })
  expect(updateMany).toHaveBeenCalledTimes(expired)
  // it went through the raw fallback like any other unmatched tip
  expect(rawReader.read).toHaveBeenCalledTimes(1)
})

test('a scan whose response cannot be read is a failed scan: nothing from it is used', async () => {
  const pastBackstop = new Date(Date.now() - 25 * HOUR_MS)
  const paid = tip({ id: 85n, detectedAt: pastBackstop }) // its pid matches the first served row
  const unpaid = tip({ id: 86n, paymentId: 'ffffffffffffffff', detectedAt: pastBackstop })
  const account = { id: 7, address: 'ADDR', status: 'ACTIVE', viewKey: {}, subaddresses: [] }
  // the row loop throws on the malformed second row, after the first was indexed
  const lws = {
    getAddressTxs: async () => ({
      transactions: [
        { hash: 'deadbeef', height: 100, payment_id: 'AABBCCDD11223344', piconeros: 1000000000n, spent_outputs: [] },
        null
      ],
      blockchain_height: 110,
      scanned_block_height: 110
    })
  }
  const expired = []
  const models = {
    observedTip: { findMany: async () => [paid, unpaid], updateMany: async ({ where }) => { expired.push(where); return { count: 1 } } },
    moneroAccount: { findMany: async () => [account] },
    chainState: CHAIN_TIP,
    $transaction: claimTransaction(() => 1)
  }
  const out = await runWithReceiptLock({ models, lwsClient: lws, apply: async () => 700000000n })
  // the account was not scanned, so the match is not claimed; the backstop
  // still expires both past-backstop tips, whatever the evidence state
  expect(out).toEqual({ recovered: 0, expired: 2, excluded: 0, pidFallback: 0 })
  expect(expired).toEqual([{ id: 85n, state: 'PENDING', receiptRecordedAt: null }, { id: 86n, state: 'PENDING', receiptRecordedAt: null }])
  expect(alert).toHaveBeenCalledWith('warn', 'lws account scan failed', expect.any(String), { dedupeKey: 'reconcile-scan-failed' })
})

// The shape Prisma reports for a unique violation. Raised by apply, it is
// about the ItemUserAgg upsert's (itemId, userId) conflict or a duplicate
// primary key there — never about the tip's own hash.
const uniqueViolation = () => Object.assign(
  new Error('Unique constraint failed on the constraint: `ItemUserAgg_pkey`'), { code: 'P2002' })
// What the lookup answers when the hash IS credited to another tip.
const OTHER_TIP = { id: 999n }

// Like claimTransaction, but the claim function answers per hash of the claim
// statement (its first bound value), and every hash tried is recorded. The
// receipt write before each claim answers through receiptClaim (default: the
// hash is free), so a fixture can model the duplicate-hash guard there too.
const claimByHash = (claim, receiptClaim = () => 1) => {
  const tried = []
  const $transaction = async (fn) => {
    return await fn({
      $queryRaw: async (...args) => {
        const sql = Array.isArray(args[0]) ? args[0].join('') : args[0].text
        if (sql.includes('FOR UPDATE')) return [{ id: null, state: 'PENDING', receiptRecordedAt: null }]
        if (!sql.includes("SET state = 'DETECTED'")) return []
        // the claim binds the tip id first, then the receipt hash
        const hash = args.slice(1).flat().find(v => typeof v === 'string')
        tried.push(hash)
        const rows = claim(hash)
        return Array.isArray(rows) ? rows : (rows > 0 ? [{ piconeros: 1000000000n }] : [])
      },
      $executeRaw: async (...args) => {
        const sql = Array.isArray(args[0]) ? args[0].join('') : args[0].text
        if (sql.includes('"receiptRecordedAt" = NOW()')) return receiptClaim(args[1])
        return 1
      }
    })
  }
  return { tried, $transaction }
}

// A young wrong-pid tip proven by complete raw evidence (the first fallback
// fixture above). Nothing in it is due, so any expiry would be a claim's doing.
function provenYoungTip () {
  const realPid = '661bf254912cb9f7'
  const txHash = 'b9c84119f7275b39'
  const t = tip({ id: 100n, paymentId: realPid, tipperId: 6 })
  const fx = wrongPidFixture({ pidHex: realPid, txHash })
  return {
    t,
    txHash,
    account: fx.account({ viewKey: fx.viewKey }),
    lws: {
      getAddressTxs: async () => ({
        transactions: [{ hash: txHash, height: 3216990, payment_id: 'd048685749d57220', piconeros: 1000000000n, spent_outputs: [{ sender: { maj_i: 4, min_i: 2 } }] }],
        blockchain_height: 3217000
      })
    },
    rawReader: createReconciliationRawReader({ daemon: { getTransactions: async () => [{ hash: txHash, extra: fx.extra }] }, sleep: async () => {}, random: () => 0 })
  }
}

test('a uniqueness violation from apply is not a hash collision: the database is asked, and the proven tip is not expired', async () => {
  const { recoverable, unpaid, account, lws, rawReader, txHash } = provenAndUnpaid()
  const updateMany = jest.fn(async () => ({ count: 1 }))
  const findFirst = jest.fn(async () => null) // no other tip carries the hash
  const models = {
    observedTip: { findMany: async () => [recoverable, unpaid], updateMany, findFirst },
    moneroAccount: { findMany: async () => [account] },
    // the claim statement wins; apply's write raises
    $transaction: claimTransaction(() => 1)
  }
  const out = await runWithReceiptLock({ models, lwsClient: lws, rawReader, apply: async () => { throw uniqueViolation() } })
  // the proven tip keeps its receipt; only the unpaid sibling expires
  expect(out).toEqual({ recovered: 0, expired: 1, excluded: 0, pidFallback: 0 })
  expect(updateMany).toHaveBeenCalledTimes(1)
  expect(updateMany).toHaveBeenCalledWith({
    where: { id: 68n, state: 'PENDING', receiptRecordedAt: null },
    data: { state: 'EXPIRED' }
  })
  // the fact, not the error class: an ObservedTip row with this hash under another id
  expect(findFirst).toHaveBeenCalledWith({ where: { txHash, id: { not: recoverable.id } }, select: { id: true } })
  expect(alert).toHaveBeenCalledWith('warn', 'tip claim write failed', expect.any(String), { dedupeKey: 'tip-claim-write-failed' })
  expect(alert).not.toHaveBeenCalledWith('warn', 'tip txHash collision refused', expect.any(String), expect.anything())
})

test('Pass 1: a claim write failure is isolated to the tip: the run resolves, the receipt is recorded, and nothing expires', async () => {
  const t = tip({ id: 100n, detectedAt: new Date(Date.now() - 25 * HOUR_MS) })
  const account = { id: 7, address: 'ADDR', status: 'ACTIVE', viewKey: {}, subaddresses: [] }
  const lws = {
    getAddressTxs: async () => ({
      transactions: [{ hash: 'deadbeef', height: 100, payment_id: 'AABBCCDD11223344', piconeros: 1000000000n, spent_outputs: [{ sender: { maj_i: 4, min_i: 2 } }] }],
      blockchain_height: 110,
      scanned_block_height: 110
    })
  }
  const updateMany = jest.fn(async () => ({ count: 1 }))
  const findFirst = jest.fn(async () => null)
  const execs = []
  const models = {
    observedTip: { findMany: async () => [t], updateMany, findFirst },
    moneroAccount: { findMany: async () => [account] },
    chainState: CHAIN_TIP,
    $transaction: async (fn) => {
      return await fn({
        $executeRaw: async (...args) => {
          const sql = Array.isArray(args[0]) ? args[0].join('') : args[0].text
          execs.push(sql)
          return 1
        }
      })
    }
  }
  const out = await runWithReceiptLock({ models, lwsClient: lws, apply: async () => { throw uniqueViolation() } })
  expect(out).toEqual({ recovered: 0, expired: 0, excluded: 0, pidFallback: 0 })
  // the receipt was written before the claim that failed
  expect(execs.filter(sql => sql.includes('"receiptRecordedAt" = NOW()'))).toHaveLength(1)
  expect(findFirst).toHaveBeenCalledTimes(1)
  // the proven tip is not handed to expiry
  expect(updateMany).not.toHaveBeenCalled()
  expect(alert).toHaveBeenCalledWith('warn', 'tip claim write failed',
    expect.stringContaining('CLAIM_WRITE_FAILED'), { dedupeKey: 'tip-claim-write-failed' })
  expect(alert).not.toHaveBeenCalledWith('warn', 'tip txHash collision refused', expect.any(String), expect.anything())
})

test.each([
  // label, what the claim statement does (a number is returned, a function is called), what apply throws
  ['a uniqueness violation from apply', 1, uniqueViolation()],
  ['a serialization failure of the claim statement', () => { throw serializationFailure() }, null]
])('control: %s with the hash credited to another tip is the collision fold', async (_, claim, applyError) => {
  const { t, txHash, account, lws, rawReader } = provenYoungTip()
  const updateMany = jest.fn(async () => ({ count: 1 }))
  const findFirst = jest.fn(async () => OTHER_TIP)
  const models = {
    observedTip: { findMany: async () => [t], updateMany, findFirst },
    moneroAccount: { findMany: async () => [account] },
    $transaction: claimTransaction(typeof claim === 'function' ? claim : () => claim)
  }
  const out = await runWithReceiptLock({
    models, lwsClient: lws, rawReader, apply: async () => { if (applyError) throw applyError; return 700000000n }
  })
  expect(out).toEqual({ recovered: 0, expired: 0, excluded: 0, pidFallback: 0 })
  expect(findFirst).toHaveBeenCalledWith({ where: { txHash, id: { not: t.id } }, select: { id: true } })
  // the same fold as before: the same alert, a clean no-op (collision: true)
  expect(alert).toHaveBeenCalledWith('warn', 'tip txHash collision refused',
    expect.stringContaining(txHash), { dedupeKey: `tip-collision-${txHash}` })
  // nothing is due here, so the claim itself expired nothing
  expect(updateMany).not.toHaveBeenCalled()
  expect(alert).not.toHaveBeenCalledWith('warn', 'tip claim write failed', expect.any(String), expect.anything())
})

test('a lookup that itself fails settles nothing: the original error is what is reported, and nothing expires', async () => {
  const { recoverable, unpaid, account, lws, rawReader } = provenAndUnpaid()
  const updateMany = jest.fn(async () => ({ count: 1 }))
  const models = {
    observedTip: {
      findMany: async () => [recoverable, unpaid],
      updateMany,
      findFirst: async () => { throw Object.assign(new Error('timed out fetching a connection'), { code: 'P2024' }) }
    },
    moneroAccount: { findMany: async () => [account] },
    $transaction: claimTransaction(() => { throw serializationFailure() })
  }
  const out = await runWithReceiptLock({ models, lwsClient: lws, rawReader, apply: async () => 700000000n })
  expect(out).toEqual({ recovered: 0, expired: 1, excluded: 0, pidFallback: 0 })
  expect(updateMany).toHaveBeenCalledTimes(1)
  expect(updateMany).toHaveBeenCalledWith({
    where: { id: 68n, state: 'PENDING', receiptRecordedAt: null },
    data: { state: 'EXPIRED' }
  })
  // the category is the claim's (40001), not the lookup's (P2024)
  expect(alert).toHaveBeenCalledWith('warn', 'tip claim write failed', expect.stringContaining('40001'), { dedupeKey: 'tip-claim-write-failed' })
  expect(alertText()).not.toContain('P2024')
  expect(alert).not.toHaveBeenCalledWith('warn', 'tip txHash collision refused', expect.any(String), expect.anything())
})

// A self-tip gets no credit even if writing its abuse signal fails.
test.each([
  ['a uniqueness violation', uniqueViolation()],
  ['a connection error', new Error('connection reset')]
])('a direct self-tip exclusion retries after %s in the abuse-signal write', async (_, error) => {
  const t = tip({ id: 100n, tipperId: 5, post: { userId: 5 } }) // a direct self-tip
  const account = { id: 7, address: 'ADDR', status: 'ACTIVE', viewKey: {}, subaddresses: [] }
  const lws = {
    getAddressTxs: async () => ({
      transactions: [{ hash: 'deadbeef', height: 100, payment_id: 'AABBCCDD11223344', piconeros: 1000000000n, spent_outputs: [] }],
      blockchain_height: 110
    })
  }
  const findFirst = jest.fn(async () => null) // the hash is free: by fact, no collision
  const models = {
    observedTip: { findMany: async () => [t], updateMany: jest.fn(async () => ({ count: 1 })), findFirst },
    moneroAccount: { findMany: async () => [account] },
    // the EXCLUDED claim wins; its abuseSignal.write raises
    $transaction: async (fn) => {
      return await fn({
        $executeRaw: async () => 1,
        $queryRaw: async (...args) => {
          const sql = Array.isArray(args[0]) ? args[0].join('') : args[0].text
          return sql.includes('FOR UPDATE') ? [{ id: null, state: 'PENDING', receiptRecordedAt: null }] : [{ subName: null }]
        },
        abuseSignal: { create: async () => { throw error } }
      })
    }
  }
  const out = await runWithReceiptLock({ models, lwsClient: lws, apply: async () => {} })
  expect(out).toEqual({ recovered: 0, expired: 0, excluded: 0, pidFallback: 0 })
  expect(alert).toHaveBeenCalledWith('warn', 'tip claim write failed',
    expect.stringContaining('CLAIM_WRITE_FAILED'), { dedupeKey: 'tip-claim-write-failed' })
  expect(alert).not.toHaveBeenCalledWith('warn', 'tip txHash collision refused', expect.any(String), expect.anything())
  expect(findFirst).not.toHaveBeenCalled()
  expect(models.observedTip.updateMany).not.toHaveBeenCalled()
})

const SERVED_TWICE_PID = 'AABBCCDD11223344'
const FREE_HASH = 'aaaa000000000000000000000000000000000000000000000000000000000000'
const TAKEN_HASH = 'bbbb000000000000000000000000000000000000000000000000000000000000'

// Two scanned transactions share the tip's payment ID. The raw fallback also
// sees an unrelated transaction.
function servedTwice ({ ageMs = 25 * HOUR_MS, scanned = 110, evidence = 'complete', selfSendLast = false } = {}) {
  const t = tip({ id: 100n, detectedAt: new Date(Date.now() - ageMs) })
  // a real envelope: the complete-evidence rows hand the fallback a raw
  const account = { id: 7, address: 'ADDR', status: 'ACTIVE', viewKey: encryptViewKey(randomScalarHexLE()), subaddresses: [] }
  const paid = hash => ({ hash, height: 100, payment_id: SERVED_TWICE_PID, piconeros: 1000000000n, spent_outputs: [{ sender: { maj_i: 4, min_i: 2 } }] })
  // a closing self-send: a spent output owned by the recipient's primary (0,0)
  const selfSend = { ...paid(TAKEN_HASH), fee: 0n, spent_outputs: [{ amount: '1000000000', sender: { maj_i: 0, min_i: 0 } }] }
  const lws = {
    getAddressTxs: async () => ({
      transactions: [
        paid(FREE_HASH),
        selfSendLast ? selfSend : paid(TAKEN_HASH),
        // an unrelated tx: the raw fallback's only candidate
        { hash: 'cafebabe', height: 101, payment_id: 'd048685749d57220', piconeros: 1n, spent_outputs: [] }
      ],
      blockchain_height: 110,
      scanned_block_height: scanned
    })
  }
  const rawReader = {
    read: jest.fn(async () => (evidence === 'complete'
      ? { raws: [{ hash: 'cafebabe', extra: Buffer.alloc(0) }], missingHashes: [], stats: { requested: 1, cached: 0, fetched: 1, batches: 1, retries: 0 } }
      : { raws: [], missingHashes: ['cafebabe'], stats: { requested: 1, cached: 0, fetched: 0, batches: 1, retries: 0 } }))
  }
  return { t, account, lws, rawReader }
}

test('every scanned tx carrying the tip\'s served payment id is tried: a taken last-seen hash does not hide a free earlier one', async () => {
  const { t, account, lws } = servedTwice()
  const updateMany = jest.fn(async () => ({ count: 1 }))
  // the last-seen tx's hash is credited to another tip; the earlier tx is free.
  // The receipt write guards the hash too, so the taken one never reaches a
  // claim and the free earlier one is still tried.
  const taken = hash => (hash === TAKEN_HASH ? 0 : 1)
  const { tried, $transaction } = claimByHash(hash => (hash === TAKEN_HASH ? 0 : 1), taken)
  const models = {
    observedTip: {
      findMany: async () => [t],
      updateMany,
      findFirst: async ({ where }) => (where.txHash != null ? OTHER_TIP : { id: t.id, state: 'PENDING' })
    },
    moneroAccount: { findMany: async () => [account] },
    chainState: CHAIN_TIP,
    $transaction
  }
  const applied = []
  const out = await runWithReceiptLock({ models, lwsClient: lws, apply: async () => { applied.push(true); return 700000000n } })
  // 25 hours old with a current scan: with only the loser tried, this tip expired
  expect(out).toEqual({ recovered: 1, expired: 0, excluded: 0, pidFallback: 0 })
  // last-seen first, but its receipt write lost; then the earlier free one
  expect(tried).toEqual([FREE_HASH])
  expect(applied).toHaveLength(1)
  expect(updateMany).not.toHaveBeenCalled()
})

test.each([
  // label, tip age, scanned height, raw evidence, how each claim loses, expected expired
  ['a 0-row claim on both, 25 hours old, scan current', 25 * HOUR_MS, 110, 'complete', 'zero rows', 1],
  ['a 0-row claim on both, 25 hours old, scan behind the chain tip', 25 * HOUR_MS, 100, 'complete', 'zero rows', 1],
  ['a 0-row claim on both, 7 hours old, scan behind the chain tip', 7 * HOUR_MS, 100, 'complete', 'zero rows', 0],
  ['a 0-row claim on both, 7 hours old, scan current', 7 * HOUR_MS, 110, 'complete', 'zero rows', 1],
  ['the collision no-op on both, 25 hours old, scan current', 25 * HOUR_MS, 110, 'complete', 'collision', 1],
  ['a 0-row claim on both, 7 hours old, incomplete raw evidence', 7 * HOUR_MS, 110, 'incomplete', 'zero rows', 0],
  ['a 0-row claim on both, 25 hours old, incomplete raw evidence', 25 * HOUR_MS, 110, 'incomplete', 'zero rows', 1]
])('control: when every tx carrying the served payment id loses its hash, the tip reaches expiry like any loser: %s', async (_, ageMs, scanned, evidence, loses, expired) => {
  const { t, account, lws, rawReader } = servedTwice({ ageMs, scanned, evidence })
  const updateMany = jest.fn(async () => ({ count: 1 }))
  // every candidate's receipt write loses to the duplicate-hash guard
  const { tried, $transaction } = claimByHash(() => {
    if (loses === 'collision') throw uniqueViolation()
    return 0
  }, () => 0)
  const models = {
    observedTip: {
      findMany: async () => [t],
      updateMany,
      findFirst: async ({ where }) => (where.txHash != null ? OTHER_TIP : { id: t.id, state: 'PENDING' })
    },
    moneroAccount: { findMany: async () => [account] },
    chainState: CHAIN_TIP,
    $transaction
  }
  const out = await runWithReceiptLock({ models, lwsClient: lws, rawReader, apply: async () => {} })
  expect(out).toEqual({ recovered: 0, expired, excluded: 0, pidFallback: 0 })
  expect(updateMany).toHaveBeenCalledTimes(expired)
  // no candidate got as far as a claim: the receipt write lost its hash guard
  expect(tried).toEqual([])
  // and it went through the raw fallback like any other unmatched tip
  expect(rawReader.read).toHaveBeenCalledTimes(1)
})

test.each([false, true])('PID-keyed recovery only excludes on a free self-send hash (taken: %s)', async taken => {
  const { t, account, lws } = servedTwice({ selfSendLast: true })
  const claims = [] // the state each claim statement sets, in the order tried
  let applied = false
  const models = {
    observedTip: {
      findMany: async () => [t],
      findFirst: async ({ where }) => taken && where.txHash === TAKEN_HASH ? OTHER_TIP : null,
      updateMany: jest.fn(async () => ({ count: 1 }))
    },
    moneroAccount: { findMany: async () => [account] },
    chainState: CHAIN_TIP,
    $transaction: async (fn) => {
      return await fn({
        $executeRaw: async (...args) => {
          const sql = Array.isArray(args[0]) ? args[0].join('') : args[0].text
          if (sql.includes("SET state = 'EXCLUDED'")) {
            if (taken && sql.includes('NOT EXISTS')) return 0
            claims.push('EXCLUDED')
          }
          return 1
        },
        $queryRaw: async (...args) => {
          const sql = Array.isArray(args[0]) ? args[0].join('') : args[0].text
          if (sql.includes('FOR UPDATE')) return [{ id: null, state: 'PENDING', receiptRecordedAt: null }]
          if (sql.includes("SET state = 'DETECTED'")) {
            claims.push('DETECTED')
            return [{ piconeros: 1000000000n }]
          }
          return [{ subName: null }]
        },
        abuseSignal: { create: async () => {} }
      })
    }
  }
  const out = await runWithReceiptLock({ models, lwsClient: lws, apply: async () => { applied = true; return 700000000n } })
  expect(out).toEqual({ recovered: Number(taken), expired: 0, excluded: Number(!taken), pidFallback: 0 })
  expect(claims).toEqual([taken ? 'DETECTED' : 'EXCLUDED'])
  expect(applied).toBe(taken)
  expect(models.observedTip.updateMany).not.toHaveBeenCalled()
})

test.each([
  ['{ count: 1 }', async () => ({ count: 1 }), 1],
  ['{ count: 0 }', async () => ({ count: 0 }), 0],
  ['no count at all', async () => undefined, 1]
])('Pass 3 counts the rows the conditional update affected: %s', async (_, answer, expired) => {
  moneroTipsExpiredTotal.reset()
  const t = tip({ id: 100n, detectedAt: new Date(Date.now() - 25 * HOUR_MS) }) // due: past the 6h expiry, scan current
  const account = { id: 7, address: 'ADDR', status: 'ACTIVE', viewKey: {}, subaddresses: [] }
  const lws = { getAddressTxs: async () => ({ transactions: [], blockchain_height: 110, scanned_block_height: 110 }) }
  const models = {
    observedTip: { findMany: async () => [t], updateMany: jest.fn(answer) },
    moneroAccount: { findMany: async () => [account] },
    chainState: CHAIN_TIP,
    $transaction: async () => {}
  }
  const out = await runWithReceiptLock({ models, lwsClient: lws, apply: async () => {} })
  expect(models.observedTip.updateMany).toHaveBeenCalledTimes(1)
  expect(out.expired).toBe(expired)
  expect((await moneroTipsExpiredTotal.get()).values[0].value).toBe(expired)
})

// A $transaction that records what ran and answers the receipt write and the
// DETECTED claim separately. `claim` answers the claim statement (the legacy
// 1/0 forms are normalised to RETURNING rows); the receipt write always
// commits (returns 1).
function receiptTransaction (claim = () => 1) {
  const execs = []
  const $transaction = async (fn) => await fn({
    $queryRaw: async (...args) => {
      const sql = Array.isArray(args[0]) ? args[0].join('') : args[0].text
      if (sql.includes('FOR UPDATE')) return [{ id: null, state: 'PENDING', receiptRecordedAt: null }]
      if (!sql.includes('RETURNING "piconeros"')) return []
      execs.push({ sql, vals: [...args].slice(1).flat() })
      const rows = claim(sql)
      return Array.isArray(rows) ? rows : (rows > 0 ? [{ piconeros: 1000000000n }] : [])
    },
    $executeRaw: async (...args) => {
      const sql = Array.isArray(args[0]) ? args[0].join('') : args[0].text
      execs.push({ sql, vals: [...args].slice(1).flat() })
      return 1
    }
  })
  return { execs, $transaction }
}

test('a claim write failure leaves a durable receipt that the next run credits without fresh evidence', async () => {
  const past = new Date(Date.now() - 25 * HOUR_MS)
  const t = tip({ id: 90n, paymentId: 'aabbccdd11223344', detectedAt: past })
  const account = { id: 7, address: 'ADDR', status: 'ACTIVE', viewKey: {}, subaddresses: [] }
  const lws = {
    getAddressTxs: async () => ({
      transactions: [{ hash: 'deadbeef', height: 100, payment_id: 'AABBCCDD11223344', piconeros: 1000000000n }],
      blockchain_height: 110,
      scanned_block_height: 110
    })
  }
  const updateMany = jest.fn(async () => ({ count: 1 }))
  const { execs, $transaction } = receiptTransaction(() => { throw serializationFailure() })
  const models = {
    observedTip: { findMany: async () => [t], updateMany },
    moneroAccount: { findMany: async () => [account] },
    chainState: CHAIN_TIP,
    $transaction
  }
  const first = await runWithReceiptLock({ models, lwsClient: lws, apply: async () => 700000000n })
  expect(first).toEqual({ recovered: 0, expired: 0, excluded: 0, pidFallback: 0 })
  // the receipt was committed before the claim that failed, with the verified values
  const receipt = execs.find(e => e.sql.includes('"receiptRecordedAt" = NOW()'))
  expect(receipt).toBeDefined()
  expect(receipt.vals).toEqual(expect.arrayContaining(['deadbeef', 100, 1000000000n, expect.any(Date)]))
  expect(alert).toHaveBeenCalledWith('warn', 'tip claim write failed',
    expect.stringContaining('40001'), { dedupeKey: 'tip-claim-write-failed' })
  // the proven tip is held out of expiry (it is past both deadlines)
  expect(updateMany).not.toHaveBeenCalled()

  // Run 2: the DB now holds exactly what the receipt wrote, and the lws scan
  // (and the raw reader) can provide nothing at all.
  const verifiedAt = new Date('2026-11-30T01:00:00Z')
  const recorded = tip({
    id: 90n,
    paymentId: 'aabbccdd11223344',
    detectedAt: past,
    receiptRecordedAt: new Date('2026-11-30T01:00:01Z'),
    txHash: 'deadbeef',
    height: 100,
    piconeros: 1000000000n,
    amountVerifiedAt: verifiedAt
  })
  const execs2 = []
  const models2 = {
    observedTip: { findMany: async () => [recorded], updateMany: jest.fn(async () => ({ count: 1 })) },
    moneroAccount: { findMany: async () => [account] },
    chainState: CHAIN_TIP,
    $transaction: async (fn) => await fn({
      $executeRaw: async (...args) => {
        const sql = Array.isArray(args[0]) ? args[0].join('') : args[0].text
        execs2.push({ sql, vals: [...args].slice(1).flat() })
        return 1
      },
      $queryRaw: async (...args) => {
        const sql = Array.isArray(args[0]) ? args[0].join('') : args[0].text
        if (sql.includes('FOR UPDATE')) return [{ id: recorded.id, state: 'PENDING', receiptRecordedAt: recorded.receiptRecordedAt }]
        execs2.push({ sql, vals: [...args].slice(1).flat() })
        return sql.includes('RETURNING "piconeros"') ? [{ piconeros: 1000000000n }] : []
      }
    })
  }
  let appliedAmount = null
  const lws2 = { getAddressTxs: async () => ({ transactions: [], blockchain_height: 110, scanned_block_height: 110 }) }
  const second = await runWithReceiptLock({
    models: models2,
    lwsClient: lws2,
    apply: async (postId, tipperId, amount) => { appliedAmount = amount; return 700000000n }
  })
  expect(second).toEqual({ recovered: 1, expired: 0, excluded: 0, pidFallback: 0 })
  expect(appliedAmount).toBe(1000000000n)
  // retried from the stored values, not re-recorded and not re-derived
  expect(execs2.some(e => e.sql.includes('"receiptRecordedAt" = NOW()'))).toBe(false)
  const claim = execs2.find(e => e.sql.includes("SET state = 'DETECTED'"))
  expect(claim).toBeDefined()
  expect(claim.vals).toContain('deadbeef')
  // The claim is a pure state transition: the stored receipt tuple survives.
  expect(claim.sql).toContain('"receiptRecordedAt" IS NOT NULL')
  expect(claim.sql).not.toContain('height =')
  expect(claim.sql).not.toContain('piconeros =')
  expect(claim.sql).not.toContain('"amountVerifiedAt" =')
  expect(models2.observedTip.updateMany).not.toHaveBeenCalled()
})

function receiptedAndUnpaid () {
  const past = new Date(Date.now() - 25 * HOUR_MS)
  const recorded = tip({
    id: 95n,
    paymentId: 'aaaaaaaaaaaaaaaa',
    detectedAt: past,
    receiptRecordedAt: new Date('2026-11-30T02:00:00Z'),
    txHash: 'receiptedhash',
    height: 100,
    piconeros: 1000000000n,
    amountVerifiedAt: new Date('2026-11-30T02:00:00Z')
  })
  const unpaid = tip({ id: 96n, paymentId: 'bbbbbbbbbbbbbbbb', detectedAt: past })
  return { recorded, unpaid }
}

test.each([
  ['Pass 3 (scan current)', null],
  ['the backstop (raw evidence fails)', { read: async () => { throw new Error('daemon down') } }]
])('a recorded receipt past both deadlines is never expired by %s', async (_, rawReader) => {
  const { recorded, unpaid } = receiptedAndUnpaid()
  const account = { id: 7, address: 'ADDR', status: 'ACTIVE', viewKey: {}, subaddresses: [] }
  const updateMany = jest.fn(async () => ({ count: 1 }))
  const models = {
    observedTip: { findMany: async () => [recorded, unpaid], updateMany },
    moneroAccount: { findMany: async () => [account] },
    chainState: CHAIN_TIP,
    // the receipt retry fails this run (serialization): the marker must hold
    $transaction: receiptTransaction(() => { throw serializationFailure() }).$transaction
  }
  const lws = { getAddressTxs: async () => ({ transactions: [], blockchain_height: 110, scanned_block_height: 110 }) }
  const out = await runWithReceiptLock({ models, lwsClient: lws, rawReader, apply: async () => 700000000n })
  expect(out.expired).toBe(1)
  // only the unpaid sibling expires; the conditional UPDATE also carries the
  // stored-marker guard
  expect(updateMany).toHaveBeenCalledTimes(1)
  expect(updateMany).toHaveBeenCalledWith({
    where: { id: 96n, state: 'PENDING', receiptRecordedAt: null },
    data: { state: 'EXPIRED' }
  })
  expect(updateMany).not.toHaveBeenCalledWith(expect.objectContaining({
    where: expect.objectContaining({ id: 95n })
  }))
})

test('Pass 1 isolates a claim failure to its tip: a later account is still processed', async () => {
  const past = new Date(Date.now() - 25 * HOUR_MS)
  const t1 = tip({ id: 97n, recipientAccountId: 7, paymentId: 'aaaaaaaaaaaaaaaa', detectedAt: past })
  const t2 = tip({ id: 98n, recipientAccountId: 8, paymentId: 'bbbbbbbbbbbbbbbb', detectedAt: past })
  const account7 = { id: 7, address: 'ADDR7', status: 'ACTIVE', viewKey: {}, subaddresses: [] }
  const account8 = { id: 8, address: 'ADDR8', status: 'ACTIVE', viewKey: {}, subaddresses: [] }
  const lws = {
    getAddressTxs: async (account) => account.id === 7
      ? { transactions: [{ hash: 'hash7', height: 100, payment_id: 'AAAAAAAAAAAAAAAA', piconeros: 1000000000n }], blockchain_height: 110, scanned_block_height: 110 }
      : { transactions: [{ hash: 'hash8', height: 100, payment_id: 'BBBBBBBBBBBBBBBB', piconeros: 1000000000n }], blockchain_height: 110, scanned_block_height: 110 }
  }
  let claims = 0
  const { execs, $transaction } = receiptTransaction(() => {
    claims += 1
    if (claims === 1) throw serializationFailure()
    return 1
  })
  const models = {
    observedTip: { findMany: async () => [t1, t2], updateMany: jest.fn(async () => ({ count: 1 })) },
    moneroAccount: { findMany: async () => [account7, account8] },
    chainState: CHAIN_TIP,
    $transaction
  }
  const out = await runWithReceiptLock({ models, lwsClient: lws, apply: async () => 700000000n })
  expect(out).toEqual({ recovered: 1, expired: 0, excluded: 0, pidFallback: 0 })
  // both tips got their durable receipt; the failed one is still marked
  const receipts = execs.filter(e => e.sql.includes('"receiptRecordedAt" = NOW()'))
  expect(receipts.map(e => e.vals[0])).toEqual(['hash7', 'hash8'])
  expect(alert).toHaveBeenCalledWith('warn', 'tip claim write failed',
    expect.stringContaining('40001'), { dedupeKey: 'tip-claim-write-failed' })
  expect(models.observedTip.updateMany).not.toHaveBeenCalled()
})

test('the receipt writer classifies a 0-row write by fact: terminal or collision, never recorded', async () => {
  const { recordTipReceipt } = await import('@/api/monero/tipReceipt')
  const modelsFor = (row, otherTip) => ({
    $transaction: async (fn) => await fn({
      $queryRaw: async () => [{ id: row.id, state: row.state, receiptRecordedAt: null }],
      $executeRaw: async () => 0
    }),
    observedTip: {
      findFirst: async ({ where }) => (where.txHash != null ? otherTip : row)
    }
  })
  const terminal = await recordTipReceipt({
    models: modelsFor({ id: 1n, state: 'EXPIRED' }, null),
    tipId: 1n,
    txHash: 'h1',
    height: 1,
    piconeros: 2n,
    amountVerifiedAt: null
  })
  expect(terminal).toEqual({ recorded: false, reason: 'terminal', state: 'EXPIRED' })
  expect(alert).not.toHaveBeenCalled()

  const collision = await recordTipReceipt({
    models: modelsFor({ id: 1n, state: 'PENDING' }, OTHER_TIP),
    tipId: 1n,
    txHash: 'h1',
    height: 1,
    piconeros: 2n,
    amountVerifiedAt: new Date()
  })
  expect(collision).toEqual({ recorded: false, reason: 'collision' })
  expect(alert).toHaveBeenCalledWith('warn', 'tip txHash collision refused',
    expect.stringContaining('h1'), { dedupeKey: 'tip-collision-h1' })
})

const CANDIDATE_A = 'aaaa111100000000000000000000000000000000000000000000000000000000'
const CANDIDATE_B = 'bbbb222200000000000000000000000000000000000000000000000000000000'

function twoRawCandidates ({ rows = [CANDIDATE_A, CANDIDATE_B], taken = CANDIDATE_A, ageMs = 25 * HOUR_MS, amount = 1000000000n, selfSend = false } = {}) {
  const realPid = '661bf254912cb9f7'
  const viewKeyHex = randomScalarHexLE()
  const extraByHash = {}
  for (const hash of rows) {
    extraByHash[hash] = wrongPidFixture({ pidHex: realPid, txHash: hash, viewKeyHex }).extra
  }
  const account = wrongPidFixture({ pidHex: realPid, txHash: CANDIDATE_A, viewKeyHex }).account({ viewKey: encryptViewKey(viewKeyHex) })
  const transactions = rows.map((hash, i) => ({
    hash,
    height: 100 + i,
    // a wrong pid on the lws row: the fallback exists for exactly this shape
    payment_id: i === 0 ? 'd048685749d57220' : 'eeeeeeeeeeeeeeee',
    piconeros: amount,
    fee: 0n,
    spent_outputs: selfSend && hash === CANDIDATE_A
      ? [{ amount: String(amount), sender: { maj_i: 0, min_i: 0 } }]
      : [{ sender: { maj_i: 4, min_i: 2 } }]
  }))
  return {
    t: tip({ id: 110n, paymentId: realPid, tipperId: 6, detectedAt: new Date(Date.now() - ageMs) }),
    account,
    taken,
    lws: { getAddressTxs: async () => ({ transactions, blockchain_height: 3217000, scanned_block_height: 3217000 }) },
    rawReader: {
      read: jest.fn(async (hashes) => ({
        raws: hashes.map(hash => ({ hash, extra: extraByHash[hash] })),
        missingHashes: [],
        stats: { requested: hashes.length, cached: 0, fetched: hashes.length, batches: 1, retries: 0 }
      }))
    }
  }
}

function candidateModels ({ t, account, taken, exclusionError }) {
  const claimedHashes = []
  const findFirst = jest.fn(async ({ where }) => {
    if (where.txHash != null) return where.txHash === taken ? OTHER_TIP : null
    return { id: t.id, state: 'PENDING' }
  })
  const updateMany = jest.fn(async () => ({ count: 1 }))
  const $transaction = async (fn) => await fn({
    $queryRaw: async (...args) => {
      const sql = Array.isArray(args[0]) ? args[0].join('') : args[0].text
      if (sql.includes('FOR UPDATE')) return [{ id: t.id, state: 'PENDING', receiptRecordedAt: null }]
      if (sql.includes("SET state = 'DETECTED'")) {
        const hash = args.slice(1).flat().find(v => typeof v === 'string')
        claimedHashes.push(hash)
        return [{ piconeros: 1000000000n }]
      }
      return []
    },
    $executeRaw: async (...args) => {
      const sql = Array.isArray(args[0]) ? args[0].join('') : args[0].text
      if (sql.includes('"receiptRecordedAt" = NOW()')) return args[1] === taken ? 0 : 1
      if (sql.includes("SET state = 'EXCLUDED'") && sql.includes('NOT EXISTS') && args.includes(taken)) return 0
      return 1
    },
    abuseSignal: { create: async () => { if (exclusionError) throw exclusionError } }
  })
  return {
    claimedHashes,
    models: {
      observedTip: { findMany: async () => [t], updateMany, findFirst },
      moneroAccount: { findMany: async () => [account] },
      chainState: CHAIN_TIP,
      $transaction
    }
  }
}

test.each([false, true])('raw recovery tries a later payment after a hash collision (self-send: %s)', async selfSend => {
  const { t, account, lws, rawReader, taken } = twoRawCandidates({ selfSend })
  const { claimedHashes, models } = candidateModels({ t, account, taken })
  const out = await runWithReceiptLock({ models, lwsClient: lws, rawReader, apply: async () => 700000000n })
  expect(out).toEqual({ recovered: 1, expired: 0, excluded: 0, pidFallback: 1 })
  // the taken candidate lost its receipt write; the free second one claimed
  expect(claimedHashes).toEqual([CANDIDATE_B])
  expect(models.observedTip.updateMany).not.toHaveBeenCalled()
})

test.each([new Error('connection reset'), uniqueViolation()])('raw recovery leaves a tip pending when exclusion fails: %s', async exclusionError => {
  const { t, account, lws, rawReader } = twoRawCandidates({ rows: [CANDIDATE_A], selfSend: true })
  const { models } = candidateModels({ t, account, exclusionError })
  const apply = jest.fn()
  const result = await runWithReceiptLock({ models, lwsClient: lws, rawReader, apply })
  expect(result).toEqual({ recovered: 0, expired: 0, excluded: 0, pidFallback: 0 })
  expect(models.observedTip.updateMany).not.toHaveBeenCalled()
  expect(apply).not.toHaveBeenCalled()
  expect(alert).toHaveBeenCalledWith('warn', 'tip claim write failed', expect.any(String), { dedupeKey: 'tip-claim-write-failed' })
})

test('raw payment ID evidence without an amount does not protect a tip past the backstop', async () => {
  const { t, account, lws, rawReader } = twoRawCandidates({ rows: [CANDIDATE_A], amount: null })
  const { claimedHashes, models } = candidateModels({ t, account })
  const result = await runWithReceiptLock({ models, lwsClient: lws, rawReader, apply: jest.fn() })
  expect(result).toMatchObject({ recovered: 0, expired: 1 })
  expect(claimedHashes).toEqual([])
})

test('Pass 2 stops decrypting after the first usable match settles the last tip', async () => {
  // the free candidate is first in the scan order, the taken one second
  const { t, account, lws, rawReader, taken } = twoRawCandidates({ rows: [CANDIDATE_B, CANDIDATE_A], taken: CANDIDATE_A })
  const read = rawReader.read
  const readOlderExtra = jest.fn()
  rawReader.read = async hashes => {
    const response = await read(hashes)
    const older = response.raws.find(raw => raw.hash === CANDIDATE_A)
    readOlderExtra.mockReturnValue(older.extra)
    Object.defineProperty(older, 'extra', { get: readOlderExtra })
    return response
  }
  const { claimedHashes, models } = candidateModels({ t, account, taken })
  const out = await runWithReceiptLock({ models, lwsClient: lws, rawReader, apply: async () => 700000000n })
  expect(out).toEqual({ recovered: 1, expired: 0, excluded: 0, pidFallback: 1 })
  expect(claimedHashes).toEqual([CANDIDATE_B])
  expect(readOlderExtra).not.toHaveBeenCalled()
  expect(models.observedTip.updateMany).not.toHaveBeenCalled()
})

test('Pass 2 leaves a due tip to expiry only after every raw candidate for its pid has lost', async () => {
  const { t, account, lws, rawReader } = twoRawCandidates({ rows: [CANDIDATE_A, CANDIDATE_B] })
  // both candidate hashes are credited to other tips
  const claimedHashes = []
  const updateMany = jest.fn(async () => ({ count: 1 }))
  const models = {
    observedTip: {
      findMany: async () => [t],
      updateMany,
      findFirst: async ({ where }) => (where.txHash != null ? OTHER_TIP : { id: t.id, state: 'PENDING' })
    },
    moneroAccount: { findMany: async () => [account] },
    chainState: CHAIN_TIP,
    $transaction: async (fn) => await fn({
      $executeRaw: async (...args) => {
        const sql = Array.isArray(args[0]) ? args[0].join('') : args[0].text
        if (sql.includes('"receiptRecordedAt" = NOW()')) return 0
        return 1
      },
      $queryRaw: async (...args) => {
        const sql = Array.isArray(args[0]) ? args[0].join('') : args[0].text
        if (sql.includes('FOR UPDATE')) return [{ id: null, state: 'PENDING', receiptRecordedAt: null }]
        if (sql.includes("SET state = 'DETECTED'")) {
          claimedHashes.push(args.slice(1).flat().find(v => typeof v === 'string'))
          return [{ piconeros: 1000000000n }]
        }
        return []
      }
    })
  }
  const out = await runWithReceiptLock({ models, lwsClient: lws, rawReader, apply: async () => 700000000n })
  expect(out).toEqual({ recovered: 0, expired: 1, excluded: 0, pidFallback: 0 })
  expect(claimedHashes).toEqual([])
  expect(rawReader.read).toHaveBeenCalledTimes(1)
  expect(updateMany).toHaveBeenCalledWith({
    where: { id: 110n, state: 'PENDING', receiptRecordedAt: null },
    data: { state: 'EXPIRED' }
  })
})

const sqlOfArgs = (call) => {
  const q = call[0]
  return Array.isArray(q) ? q.join('') : q.text
}

// A row-locking transaction over a stateful ObservedTip row: the SELECT ... FOR
// UPDATE reads `row`, the marker/upgrade writes maintain it. `otherTip` answers
// the duplicate-hash fact the way the database would.
function receiptLock ({ row, otherTip = null }) {
  const db = { receiptRecordedAt: null, txHash: null, height: null, piconeros: null, amountVerifiedAt: null, ...row }
  const writes = []
  const models = {
    $transaction: async (fn) => await fn({
      $queryRaw: async (...call) => sqlOfArgs(call).includes('FOR UPDATE') ? [{ ...db }] : [],
      $executeRaw: async (...call) => {
        const sql = sqlOfArgs(call)
        const vals = call.slice(1).flat()
        writes.push({ sql, vals })
        if (sql.includes('"receiptRecordedAt" = NOW()')) {
          if (db.receiptRecordedAt != null) return 0
          db.receiptRecordedAt = new Date()
          db.txHash = vals[0]
          db.height = vals[1]
          db.piconeros = vals[2]
          db.amountVerifiedAt = vals[3]
          return 1
        }
        if (sql.includes('SET height =')) {
          // an upgrade may fill the missing height and the amount stamp, and it
          // carries the verified amount the stamp vouches for
          db.height = vals[0]
          db.piconeros = vals[1]
          db.amountVerifiedAt = vals[2]
          return 1
        }
        return 1
      }
    }),
    observedTip: {
      findFirst: jest.fn(async ({ where }) => (
        where.txHash != null && otherTip && where.txHash === otherTip.txHash ? otherTip : null
      ))
    }
  }
  return { db, writes, models }
}

test('a receipt already stored is returned unchanged; a weaker record never downgrades it', async () => {
  const { recordTipReceipt } = await import('@/api/monero/tipReceipt')
  const verifiedAt = new Date('2026-11-30T01:00:00Z')
  const { models, writes } = receiptLock({
    row: {
      id: 130n,
      state: 'PENDING',
      receiptRecordedAt: new Date('2026-11-30T00:59:00Z'),
      txHash: 'storedhash',
      height: 100,
      piconeros: 1000n,
      amountVerifiedAt: verifiedAt
    }
  })
  const out = await recordTipReceipt({
    models,
    tipId: 130n,
    txHash: 'storedhash',
    // daemon-only evidence: no height, no amount stamp
    height: null,
    piconeros: 900n,
    amountVerifiedAt: null
  })
  expect(out).toEqual({
    recorded: true,
    existing: true,
    receipt: { txHash: 'storedhash', height: 100, piconeros: 1000n, amountVerifiedAt: verifiedAt }
  })
  expect(writes).toHaveLength(0)
})

test('strictly stronger evidence for the same hash upgrades the stored receipt', async () => {
  const { recordTipReceipt } = await import('@/api/monero/tipReceipt')
  const verifiedAt = new Date('2026-11-30T01:00:00Z')
  const { models, db, writes } = receiptLock({
    row: {
      id: 131n,
      state: 'PENDING',
      receiptRecordedAt: new Date('2026-11-30T00:59:00Z'),
      txHash: 'storedhash',
      height: null,
      piconeros: 1000n,
      amountVerifiedAt: null
    }
  })
  const out = await recordTipReceipt({
    models,
    tipId: 131n,
    txHash: 'storedhash',
    height: 200,
    piconeros: 1000n,
    amountVerifiedAt: verifiedAt
  })
  expect(out).toEqual({
    recorded: true,
    upgraded: true,
    receipt: { txHash: 'storedhash', height: 200, piconeros: 1000n, amountVerifiedAt: verifiedAt }
  })
  expect(writes).toHaveLength(1)
  expect(writes[0].sql).toContain('"receiptRecordedAt" IS NOT NULL')
  expect(writes[0].sql).toContain('"txHash" =')
  expect(writes[0].sql).not.toContain('"receiptRecordedAt" = NOW()')
  expect(db).toMatchObject({ height: 200, amountVerifiedAt: verifiedAt })
})

test('the worker upgrade stores the VERIFIED amount with the stamp, so the bound tuple matches the chain', async () => {
  const { recordTipReceipt } = await import('@/api/monero/tipReceipt')
  const verifiedAt = new Date('2026-11-30T06:00:00Z')
  // A daemon callback recorded a provisional 1000, unbound (no amount stamp).
  const db = {
    id: 140n,
    state: 'PENDING',
    receiptRecordedAt: new Date('2026-11-30T05:59:00Z'),
    txHash: 'storedhash',
    height: null,
    piconeros: 1000n,
    amountVerifiedAt: null
  }
  const writes = []
  const models = {
    $transaction: async (fn) => await fn({
      $queryRaw: async (...call) => sqlOfArgs(call).includes('FOR UPDATE') ? [{ ...db }] : [],
      $executeRaw: async (...call) => {
        const sql = sqlOfArgs(call)
        const vals = call.slice(1).flat()
        writes.push({ sql, vals })
        if (sql.includes('"receiptRecordedAt" = NOW()')) throw new Error('unexpected first record')
        db.height = vals[0]
        db.piconeros = vals[1]
        db.amountVerifiedAt = vals[2]
        return 1
      }
    })
  }
  // The worker's lws-verified evidence: the chain amount is 999, not the
  // provisional 1000 the callback reported.
  const out = await recordTipReceipt({
    models,
    tipId: 140n,
    txHash: 'storedhash',
    height: 200,
    piconeros: 999n,
    amountVerifiedAt: verifiedAt
  })
  expect(out).toEqual({
    recorded: true,
    upgraded: true,
    receipt: { txHash: 'storedhash', height: 200, piconeros: 999n, amountVerifiedAt: verifiedAt }
  })
  expect(writes).toHaveLength(1)
  expect(writes[0].sql).toContain('piconeros =')
  // The stored tuple the stamp vouches for is the chain tuple, so the
  // confirm-time chain check does not exclude the genuine tip. Pre-fix the
  // stored 1000 + stamp was a CHAIN_MISMATCH against the same chain tx.
  expect(db).toMatchObject({
    txHash: 'storedhash',
    height: 200,
    piconeros: 999n,
    amountVerifiedAt: verifiedAt
  })
  expect(chainMismatch(out.receipt, { piconeros: 999n, hash: 'storedhash' })).toBe(false)
  expect(chainMismatch({ ...out.receipt, piconeros: 1000n }, { piconeros: 999n, hash: 'storedhash' })).toBe(true)
})

test('a height-only record still fills the height of an already-stamped receipt', async () => {
  const { recordTipReceipt } = await import('@/api/monero/tipReceipt')
  const stampedAt = new Date('2026-11-30T05:00:00Z')
  const { models, db, writes } = receiptLock({
    row: {
      id: 141n,
      state: 'PENDING',
      receiptRecordedAt: new Date('2026-11-30T04:59:00Z'),
      txHash: 'storedhash',
      height: null,
      piconeros: 1000n,
      amountVerifiedAt: stampedAt
    }
  })
  const out = await recordTipReceipt({
    models,
    tipId: 141n,
    txHash: 'storedhash',
    height: 200,
    piconeros: 1000n,
    // no amount stamp on this record: it may still add the missing height
    amountVerifiedAt: null
  })
  expect(out).toEqual({
    recorded: true,
    upgraded: true,
    receipt: { txHash: 'storedhash', height: 200, piconeros: 1000n, amountVerifiedAt: stampedAt }
  })
  expect(writes).toHaveLength(1)
  // a height-only record carries no verified amount of its own: the bound
  // stored amount stands
  expect(db).toMatchObject({ height: 200, piconeros: 1000n, amountVerifiedAt: stampedAt })
})

test('allowUpgrade: false returns a concurrently committed receipt unchanged', async () => {
  const { recordTipReceipt } = await import('@/api/monero/tipReceipt')
  const committedAt = new Date('2026-11-30T06:00:00Z')
  const { models, db, writes } = receiptLock({
    row: {
      id: 142n,
      state: 'PENDING',
      receiptRecordedAt: committedAt,
      txHash: 'storedhash',
      height: null,
      piconeros: 1000n,
      amountVerifiedAt: null
    }
  })
  const out = await recordTipReceipt({
    models,
    tipId: 142n,
    txHash: 'storedhash',
    // evidence that WOULD upgrade under the default: height + amount stamp
    height: 200,
    piconeros: 1200n,
    amountVerifiedAt: new Date('2026-11-30T06:01:00Z'),
    allowUpgrade: false
  })
  expect(out).toEqual({
    recorded: true,
    existing: true,
    receipt: { txHash: 'storedhash', height: null, piconeros: 1000n, amountVerifiedAt: null }
  })
  expect(writes).toHaveLength(0)
  expect(db).toMatchObject({
    receiptRecordedAt: committedAt,
    txHash: 'storedhash',
    height: null,
    piconeros: 1000n,
    amountVerifiedAt: null
  })
})

test('a different hash is never a replacement for the first verified receipt', async () => {
  const { recordTipReceipt } = await import('@/api/monero/tipReceipt')
  const verifiedAt = new Date('2026-11-30T01:00:00Z')
  const { models, writes } = receiptLock({
    row: {
      id: 132n,
      state: 'PENDING',
      receiptRecordedAt: new Date('2026-11-30T00:59:00Z'),
      txHash: 'storedhash',
      height: 100,
      piconeros: 1000n,
      amountVerifiedAt: null
    }
  })
  const out = await recordTipReceipt({
    models,
    tipId: 132n,
    txHash: 'otherhash',
    height: 300,
    piconeros: 3000n,
    amountVerifiedAt: verifiedAt
  })
  expect(out).toEqual({
    recorded: true,
    existing: true,
    receipt: { txHash: 'storedhash', height: 100, piconeros: 1000n, amountVerifiedAt: null }
  })
  expect(writes).toHaveLength(0)
})

test('a stale receipt retry with a different hash affects 0 rows and leaves the receipt intact', async () => {
  const past = new Date(Date.now() - 25 * HOUR_MS)
  const verifiedAt = new Date('2026-11-30T03:00:00Z')
  // the caller's snapshot is stale: the row's receipt now holds a different hash
  const snapshot = tip({
    id: 133n,
    detectedAt: past,
    receiptRecordedAt: new Date('2026-11-30T02:59:00Z'),
    txHash: 'stalehash',
    height: 10,
    piconeros: 1000n,
    amountVerifiedAt: new Date('2026-11-30T02:59:00Z')
  })
  const db = {
    state: 'PENDING',
    receiptRecordedAt: new Date('2026-11-30T03:00:01Z'),
    txHash: 'storedhash',
    height: 200,
    piconeros: 2000n,
    amountVerifiedAt: verifiedAt
  }
  const claims = []
  const applied = jest.fn(async () => 0n)
  const account = { id: 7, address: 'ADDR', status: 'ACTIVE', viewKey: {}, subaddresses: [] }
  const models = {
    observedTip: { findMany: async () => [snapshot], updateMany: jest.fn(async () => ({ count: 1 })) },
    moneroAccount: { findMany: async () => [account] },
    $transaction: async (fn) => await fn({
      $executeRaw: async () => 1,
      $queryRaw: async (...call) => {
        const sql = sqlOfArgs(call)
        if (sql.includes('FOR UPDATE')) return [{ id: snapshot.id, state: 'PENDING', receiptRecordedAt: null }]
        if (!sql.includes("SET state = 'DETECTED'")) return []
        const vals = call.slice(1).flat()
        claims.push({ sql, vals })
        if (sql.includes('"txHash" =') && vals.includes(db.txHash)) {
          db.state = 'DETECTED'
          return [{ piconeros: db.piconeros }]
        }
        return []
      }
    })
  }
  const lws = { getAddressTxs: jest.fn() }
  const out = await runWithReceiptLock({ models, lwsClient: lws, apply: applied })
  expect(out).toEqual({ recovered: 0, expired: 0, excluded: 0, pidFallback: 0 })
  expect(claims).toHaveLength(1)
  expect(claims[0].sql).toContain('"txHash" =')
  expect(claims[0].vals).toContain('stalehash')
  // A zero-row conditional update is a lost claim: nothing is applied.
  expect(applied).not.toHaveBeenCalled()
  expect(db).toMatchObject({ state: 'PENDING', txHash: 'storedhash', height: 200, piconeros: 2000n, amountVerifiedAt: verifiedAt })
  // receipt-only account: no scan; and no expiry write may touch it
  expect(lws.getAddressTxs).not.toHaveBeenCalled()
  expect(models.observedTip.updateMany).not.toHaveBeenCalled()
})

test('a stale same-hash claim applies the stored amount and leaves the upgraded tuple untouched', async () => {
  const past = new Date(Date.now() - 25 * HOUR_MS)
  const upgradedAt = new Date('2026-11-30T05:00:00Z')
  // The caller's snapshot predates the upgrade: same hash, an older amount,
  // and no amount stamp or height.
  const snapshot = tip({
    id: 150n,
    detectedAt: past,
    receiptRecordedAt: new Date('2026-11-30T04:59:00Z'),
    txHash: 'upgradedhash',
    height: null,
    piconeros: 1000n,
    amountVerifiedAt: null
  })
  // The committed row: the same receipt upgraded with a height + amount stamp
  // and a corrected amount.
  const db = {
    id: 150n,
    state: 'PENDING',
    receiptRecordedAt: new Date('2026-11-30T04:59:01Z'),
    txHash: 'upgradedhash',
    height: 200,
    piconeros: 999n,
    amountVerifiedAt: upgradedAt
  }
  const applied = jest.fn(async () => 0n)
  const account = { id: 7, address: 'ADDR', status: 'ACTIVE', viewKey: {}, subaddresses: [] }
  const models = {
    observedTip: { findMany: async () => [snapshot], updateMany: jest.fn(async () => ({ count: 1 })) },
    moneroAccount: { findMany: async () => [account] },
    $transaction: async (fn) => await fn({
      $executeRaw: async () => 1,
      $queryRaw: async (...call) => {
        const sql = sqlOfArgs(call)
        if (sql.includes('FOR UPDATE')) return [{ id: snapshot.id, state: 'PENDING', receiptRecordedAt: null }]
        if (!sql.includes("SET state = 'DETECTED'")) return []
        if (db.state !== 'PENDING' || db.receiptRecordedAt == null) return []
        const vals = call.slice(1).flat()
        if (!vals.includes(db.txHash)) return []
        // The fixed claim sets state only and returns the row's stored amount;
        // the pre-fix claim overwrote the tuple with the caller's snapshot.
        db.state = 'DETECTED'
        return [{ piconeros: db.piconeros }]
      }
    })
  }
  const out = await runWithReceiptLock({ models, lwsClient: { getAddressTxs: jest.fn() }, apply: applied })
  expect(out).toEqual({ recovered: 1, expired: 0, excluded: 0, pidFallback: 0 })
  // The credit is the row's stored (corrected) amount, never the stale 1000.
  expect(applied).toHaveBeenCalledWith(42, undefined, 999n, expect.anything())
  // The row's stored receipt survives the stale same-hash claim untouched.
  expect(db).toMatchObject({
    state: 'DETECTED',
    txHash: 'upgradedhash',
    height: 200,
    piconeros: 999n,
    amountVerifiedAt: upgradedAt
  })
  expect(models.observedTip.updateMany).not.toHaveBeenCalled()
})

test('a stale exclusion claim cannot flip a receipted row', async () => {
  const past = new Date(Date.now() - 25 * HOUR_MS)
  // direct self-tip: no scan evidence is needed for the exclusion verdict
  const t = tip({ id: 134n, tipperId: 5, post: { userId: 5 }, detectedAt: past })
  const db = {
    state: 'PENDING',
    receiptRecordedAt: new Date('2026-11-30T03:00:01Z'),
    txHash: 'storedhash',
    height: 200,
    piconeros: 2000n,
    amountVerifiedAt: new Date('2026-11-30T03:00:00Z')
  }
  const exclusionSqls = []
  const account = { id: 7, address: 'ADDR', status: 'ACTIVE', viewKey: {}, subaddresses: [] }
  const abuseSignalCreate = jest.fn()
  const models = {
    observedTip: { findMany: async () => [t], updateMany: jest.fn(async () => ({ count: 0 })) },
    moneroAccount: { findMany: async () => [account] },
    $transaction: async (fn) => await fn({
      $executeRaw: async (...call) => {
        const sql = sqlOfArgs(call)
        if (sql.includes("state = 'EXCLUDED'")) {
          exclusionSqls.push(sql)
          // the stored receipt is committed: the guarded exclusion matches 0
          return db.receiptRecordedAt != null ? 0 : 1
        }
        return 0
      },
      abuseSignal: { create: abuseSignalCreate }
    })
  }
  const lws = {
    getAddressTxs: async () => ({
      transactions: [{ hash: 'deadbeef', height: 100, payment_id: 'AABBCCDD11223344', piconeros: 1000000000n, spent_outputs: [] }],
      blockchain_height: 110
    })
  }
  const out = await runWithReceiptLock({ models, lwsClient: lws, apply: async () => 0n })
  expect(out.excluded).toBe(0)
  expect(exclusionSqls).toHaveLength(1)
  expect(exclusionSqls[0]).toContain('"receiptRecordedAt" IS NULL')
  expect(db.state).toBe('PENDING')
  expect(abuseSignalCreate).not.toHaveBeenCalled()
  expect(models.observedTip.updateMany).not.toHaveBeenCalled()
})

test('an account whose only pending tip is credited from its receipt is never scanned', async () => {
  const past = new Date(Date.now() - 25 * HOUR_MS)
  const recorded = tip({
    id: 135n,
    detectedAt: past,
    receiptRecordedAt: new Date('2026-11-30T04:00:00Z'),
    txHash: 'storedhash',
    height: 200,
    piconeros: 2000n,
    amountVerifiedAt: new Date('2026-11-30T04:00:00Z')
  })
  const account = { id: 7, address: 'ADDR', status: 'ACTIVE', viewKey: {}, subaddresses: [] }
  const getAddressTxs = jest.fn()
  const models = {
    observedTip: { findMany: async () => [recorded], updateMany: jest.fn(async () => ({ count: 1 })) },
    moneroAccount: { findMany: async () => [account] },
    $transaction: claimTransaction(() => 1)
  }
  const out = await runWithReceiptLock({
    models,
    lwsClient: { getAddressTxs },
    apply: async () => 700000000n
  })
  expect(out).toEqual({ recovered: 1, expired: 0, excluded: 0, pidFallback: 0 })
  expect(getAddressTxs).not.toHaveBeenCalled()
})

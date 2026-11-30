/* eslint-env jest */
import { randomBytes } from 'node:crypto'
import { ed25519 } from '@noble/curves/ed25519'
import { PrismaClient } from '@prisma/client'
import { runReconcilePendingTipsOnce } from '@/worker/reconcilePendingTips'
import { PENDING_EXPIRY_MS, PENDING_EXPIRY_BACKSTOP_MS } from '@/lib/constants'
import { encryptViewKey } from '@/api/monero/viewkey'
import { maskFromTxPubKey, xorWithMask } from '@/api/monero/pidDecrypt'
import { alert } from '@/lib/alert'

process.env.VIEWKEY_MASTER_KEY = Buffer.from('a'.repeat(32)).toString('base64')

// Real-PostgreSQL regression for two tip-backstop behaviors:
//
//   1. A transaction-specific self-send whose hash belongs to another tip must
//      not terminalize the pending tip; reconciliation keeps looking and a
//      later free payment can still be credited.
//   2. A failed exclusion write must roll back and leave the tip PENDING with
//      no receipt, protected from expiry for the rest of the run.
//
// The worker's transaction semantics (the hash-owner NOT EXISTS guard, the
// transactional rollback, and the per-run protection) are only meaningful
// against a real database, so this suite is isolated to its own database and
// is skipped everywhere else (the `test/isolated` pattern).
//
// Run via:
//   DATABASE_URL=postgresql://.../stasher_reconcile_exclusion_test \
//     npx jest --runInBand --runTestsByPath test/isolated/reconcile-tip-exclusion.test.js

const ISOLATED_DB = 'stasher_reconcile_exclusion_test'
const isolated = (() => {
  try { return new URL(process.env.DATABASE_URL).pathname === `/${ISOLATED_DB}` } catch { return false }
})()
const describeIsolated = isolated ? describe : describe.skip

jest.mock(`${process.cwd()}/lib/alert`, () => ({ alert: jest.fn() }))

const STALE = new Date(Date.now() - (PENDING_EXPIRY_MS + 60_000))
// Older than the 24h backstop would skip the scan-current requirement; keep
// the fixture inside it so the test proves the per-run protection (not the
// backstop) is what keeps a failed exclusion from expiring.
const WITHIN_BACKSTOP = STALE > new Date(Date.now() - PENDING_EXPIRY_BACKSTOP_MS)

const prisma = new PrismaClient()
const created = { users: [], items: [], accounts: [], tips: [] }

function randomHex (bytes) {
  return randomBytes(bytes).toString('hex')
}

const L_ORDER = ed25519.CURVE.n
const G_BASE = ed25519.ExtendedPoint.BASE

function randomScalarHexLE () {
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

// A raw tx whose encrypted payment id decrypts under the recipient view key to
// `pidHex`, while lws serves a different (wrong) pid for the same tx hash.
function rawFixture ({ pidHex, txHash, viewKeyHex = randomScalarHexLE() }) {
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
    txHash,
    viewKeyHex,
    viewKey: encryptViewKey(viewKeyHex),
    extra
  }
}

async function createUser () {
  const rows = await prisma.$queryRaw`INSERT INTO users DEFAULT VALUES RETURNING id::int AS id`
  const id = rows[0].id
  created.users.push(id)
  return id
}

async function createPost (userId) {
  const title = `reconcile-exclusion-${randomHex(4)}`
  const rows = await prisma.$queryRaw`
    INSERT INTO "Item" ("userId", title) VALUES (${userId}::int, ${title})
    RETURNING id::int AS id`
  const id = rows[0].id
  await prisma.$executeRaw`UPDATE "Item" SET path = ${String(id)}::ltree WHERE id = ${id}::int`
  created.items.push(id)
  return id
}

async function createAccount (viewKey) {
  const account = await prisma.moneroAccount.create({
    data: {
      ownerUserId: null,
      address: randomHex(48).slice(0, 95),
      label: 'reconcile-exclusion-test',
      network: 'STAGENET',
      status: 'ACTIVE'
    }
  })
  created.accounts.push(account.id)
  await prisma.moneroViewKey.create({
    data: {
      accountId: account.id,
      ciphertext: viewKey?.ciphertext ?? Buffer.alloc(1),
      iv: viewKey?.iv ?? Buffer.alloc(12),
      tag: viewKey?.tag ?? Buffer.alloc(16),
      wrappedDek: viewKey?.wrappedDek ?? Buffer.alloc(1),
      dekVersion: viewKey?.dekVersion ?? 0
    }
  })
  return account
}

async function createTip ({
  postId, accountId, paymentId, txHash, tipperId = null, state = 'PENDING',
  detectedAt = STALE, piconeros = 700000000n, height = null
}) {
  const tip = await prisma.observedTip.create({
    data: {
      txHash,
      postId,
      tipperId,
      recipientAccountId: accountId,
      recipientMajor: 0,
      recipientMinor: 0,
      paymentId,
      piconeros,
      height,
      state,
      detectedAt
    }
  })
  created.tips.push(tip.id)
  return tip
}

function lwsWith (transactions) {
  return {
    getAddressTxs: jest.fn(async () => ({
      transactions,
      blockchain_height: 200,
      scanned_block_height: 200
    }))
  }
}

async function cleanup () {
  if (created.tips.length) {
    await prisma.abuseSignal.deleteMany({ where: { tipId: { in: created.tips } } })
    await prisma.observedTip.deleteMany({ where: { id: { in: created.tips } } })
  }
  if (created.items.length) {
    await prisma.item.deleteMany({ where: { id: { in: created.items } } })
  }
  if (created.accounts.length) {
    await prisma.moneroViewKey.deleteMany({ where: { accountId: { in: created.accounts } } })
    await prisma.moneroAccount.deleteMany({ where: { id: { in: created.accounts } } })
  }
  if (created.users.length) {
    await prisma.user.deleteMany({ where: { id: { in: created.users } } })
  }
  created.users = []
  created.items = []
  created.accounts = []
  created.tips = []
}

describeIsolated('tip exclusion recovery against PostgreSQL', () => {
  beforeAll(async () => {
    expect(WITHIN_BACKSTOP).toBe(true)
    await prisma.chainState.upsert({
      where: { id: 1 },
      create: { id: 1, chainHeight: 200 },
      update: { chainHeight: 200 }
    })
  })

  afterEach(async () => {
    await cleanup()
  })

  afterAll(async () => {
    await cleanup()
    await prisma.$disconnect()
  })

  beforeEach(() => {
    jest.clearAllMocks()
  })

  test('a taken self-send hash does not stop the scan: a later free payment is credited', async () => {
    const author = await createUser()
    const tipper = await createUser()
    const post = await createPost(author)
    const account = await createAccount()
    const paymentId = randomHex(8)
    const takenHash = randomHex(32)
    const freeHash = randomHex(32)

    const owner = await createTip({
      postId: post,
      accountId: account.id,
      paymentId: randomHex(8),
      txHash: takenHash,
      state: 'DETECTED',
      detectedAt: new Date()
    })
    const pending = await createTip({
      postId: post,
      accountId: account.id,
      paymentId,
      txHash: `pending-${paymentId}`,
      tipperId: tipper
    })

    // Serving order: the free ordinary payment first, the taken self-send
    // last (the pid-keyed pass tries last-seen first).
    const lws = lwsWith([
      {
        hash: freeHash,
        height: 101,
        payment_id: paymentId.toUpperCase(),
        piconeros: '700000000',
        spent_outputs: [{ sender: { maj_i: 4, min_i: 2 } }]
      },
      {
        hash: takenHash,
        height: 102,
        payment_id: paymentId.toUpperCase(),
        piconeros: '600000000',
        fee: '0',
        spent_outputs: [{ amount: '600000000', sender: { maj_i: 0, min_i: 0 } }]
      }
    ])

    const out = await runReconcilePendingTipsOnce({
      models: prisma,
      lwsClient: lws,
      apply: async () => 700000000n,
      rawReader: null
    })

    expect(out).toMatchObject({ recovered: 1, expired: 0, excluded: 0, pidFallback: 0 })
    const row = await prisma.observedTip.findUnique({ where: { id: pending.id } })
    expect(row.state).toBe('DETECTED')
    expect(row.txHash).toBe(freeHash)
    expect(row.receiptRecordedAt).not.toBeNull()
    expect(row.amountVerifiedAt).not.toBeNull()
    expect(await prisma.abuseSignal.count({ where: { tipId: pending.id } })).toBe(0)

    const untouched = await prisma.observedTip.findUnique({ where: { id: owner.id } })
    expect(untouched.state).toBe('DETECTED')
    expect(untouched.txHash).toBe(takenHash)
  })

  test('a failed exclusion write rolls back and the tip stays PENDING with no receipt', async () => {
    const author = await createUser()
    const tipper = await createUser()
    const post = await createPost(author)
    const account = await createAccount()
    const paymentId = randomHex(8)
    const selfHash = randomHex(32)

    const pending = await createTip({
      postId: post,
      accountId: account.id,
      paymentId,
      txHash: `pending-${paymentId}`,
      tipperId: tipper
    })

    // tipId is UNIQUE on AbuseSignal: the worker's transactional create hits a
    // real constraint, after its exclusion UPDATE has run. PostgreSQL must roll
    // the UPDATE back, and the caller must not expire the row this run.
    await prisma.abuseSignal.create({
      data: {
        kind: 'SELF_TIP_EXCLUDED',
        subjectUserId: author,
        tipId: pending.id,
        postId: post,
        piconeros: 1n,
        txHash: 'sentinel',
        paymentId
      }
    })

    const lws = lwsWith([{
      hash: selfHash,
      height: 103,
      payment_id: paymentId.toUpperCase(),
      piconeros: '600000000',
      fee: '0',
      spent_outputs: [{ amount: '600000000', sender: { maj_i: 0, min_i: 0 } }]
    }])

    const out = await runReconcilePendingTipsOnce({
      models: prisma,
      lwsClient: lws,
      apply: jest.fn(),
      rawReader: null
    })

    expect(out).toMatchObject({ recovered: 0, expired: 0, excluded: 0, pidFallback: 0 })
    const row = await prisma.observedTip.findUnique({ where: { id: pending.id } })
    expect(row.state).toBe('PENDING')
    expect(row.txHash).toBe(`pending-${paymentId}`)
    expect(row.receiptRecordedAt).toBeNull()
    expect(row.amountVerifiedAt).toBeNull()

    const signals = await prisma.abuseSignal.findMany({ where: { tipId: pending.id } })
    expect(signals).toHaveLength(1)
    expect(signals[0].txHash).toBe('sentinel')
    expect(alert).toHaveBeenCalledWith(
      'warn',
      'tip claim write failed',
      expect.any(String),
      { dedupeKey: 'tip-claim-write-failed' }
    )
  })

  test('a failed raw-path exclusion rolls back and is not expired in the same run', async () => {
    const author = await createUser()
    const tipper = await createUser()
    const post = await createPost(author)
    const realPid = randomHex(8)
    const servedPid = randomHex(8)
    const rawHash = randomHex(32)
    const fixture = rawFixture({ pidHex: realPid, txHash: rawHash })
    const account = await createAccount(fixture.viewKey)

    const pending = await createTip({
      postId: post,
      accountId: account.id,
      paymentId: realPid,
      txHash: `pending-${realPid}`,
      tipperId: tipper
    })

    await prisma.abuseSignal.create({
      data: {
        kind: 'SELF_TIP_EXCLUDED',
        subjectUserId: author,
        tipId: pending.id,
        postId: post,
        piconeros: 1n,
        txHash: 'sentinel',
        paymentId: realPid
      }
    })

    // lws serves the WRONG pid, so the tip is unmatched by the pid-keyed pass
    // and reaches the raw-decrypt fallback; the raw extra proves the payment.
    const lws = lwsWith([{
      hash: rawHash,
      height: 106,
      payment_id: servedPid.toUpperCase(),
      piconeros: '600000000',
      fee: '0',
      spent_outputs: [{ amount: '600000000', sender: { maj_i: 0, min_i: 0 } }]
    }])
    const rawReader = {
      read: async hashes => ({
        raws: hashes.map(hash => ({ hash, extra: fixture.extra })),
        missingHashes: [],
        stats: { requested: hashes.length, cached: 0, fetched: hashes.length, batches: 1, retries: 0 }
      })
    }

    const out = await runReconcilePendingTipsOnce({
      models: prisma,
      lwsClient: lws,
      apply: jest.fn(),
      rawReader
    })

    expect(out).toMatchObject({ recovered: 0, expired: 0, excluded: 0, pidFallback: 0 })
    const row = await prisma.observedTip.findUnique({ where: { id: pending.id } })
    expect(row.state).toBe('PENDING')
    expect(row.txHash).toBe(`pending-${realPid}`)
    expect(row.receiptRecordedAt).toBeNull()

    const signals = await prisma.abuseSignal.findMany({ where: { tipId: pending.id } })
    expect(signals).toHaveLength(1)
    expect(signals[0].txHash).toBe('sentinel')
    expect(alert).toHaveBeenCalledWith(
      'warn',
      'tip claim write failed',
      expect.any(String),
      { dedupeKey: 'tip-claim-write-failed' }
    )
  })

  test('a direct self-tip is still excluded when the candidate hash belongs to another tip', async () => {
    const author = await createUser()
    const post = await createPost(author)
    const account = await createAccount()
    const paymentId = randomHex(8)
    const takenHash = randomHex(32)

    const owner = await createTip({
      postId: post,
      accountId: account.id,
      paymentId: randomHex(8),
      txHash: takenHash,
      state: 'DETECTED',
      detectedAt: new Date()
    })
    const pending = await createTip({
      postId: post,
      accountId: account.id,
      paymentId,
      txHash: `pending-${paymentId}`,
      tipperId: author
    })

    const lws = lwsWith([{
      hash: takenHash,
      height: 104,
      payment_id: paymentId.toUpperCase(),
      piconeros: '500000000',
      spent_outputs: [{ sender: { maj_i: 4, min_i: 2 } }]
    }])

    const out = await runReconcilePendingTipsOnce({
      models: prisma,
      lwsClient: lws,
      apply: jest.fn(),
      rawReader: null
    })

    expect(out).toMatchObject({ recovered: 0, expired: 0, excluded: 1, pidFallback: 0 })
    const row = await prisma.observedTip.findUnique({ where: { id: pending.id } })
    expect(row.state).toBe('EXCLUDED')
    expect(row.exclusionReason).toBe('DIRECT_SELF_TIP')
    // the taken hash is not stolen or cleared
    expect(row.txHash).toBe(`pending-${paymentId}`)
    expect(await prisma.abuseSignal.count({ where: { tipId: pending.id } })).toBe(1)

    const untouched = await prisma.observedTip.findUnique({ where: { id: owner.id } })
    expect(untouched.txHash).toBe(takenHash)
  })

  test('an unrelated claim error is not a collision and the receipt retries next run', async () => {
    const author = await createUser()
    const tipper = await createUser()
    const post = await createPost(author)
    const account = await createAccount()
    const paymentId = randomHex(8)
    const freeHash = randomHex(32)

    const pending = await createTip({
      postId: post,
      accountId: account.id,
      paymentId,
      txHash: `pending-${paymentId}`,
      tipperId: tipper
    })

    const lws = lwsWith([{
      hash: freeHash,
      height: 105,
      payment_id: paymentId.toUpperCase(),
      piconeros: '700000000',
      spent_outputs: [{ sender: { maj_i: 4, min_i: 2 } }]
    }])

    const first = await runReconcilePendingTipsOnce({
      models: prisma,
      lwsClient: lws,
      apply: async () => { throw new Error('duplicate key value violates unique constraint "ItemUserAgg_pkey"') },
      rawReader: null
    })

    expect(first).toMatchObject({ recovered: 0, expired: 0, excluded: 0, pidFallback: 0 })
    let row = await prisma.observedTip.findUnique({ where: { id: pending.id } })
    expect(row.state).toBe('PENDING')
    expect(row.txHash).toBe(freeHash)
    expect(row.receiptRecordedAt).not.toBeNull()
    expect(row.amountVerifiedAt).not.toBeNull()
    expect(await prisma.abuseSignal.count({ where: { tipId: pending.id } })).toBe(0)

    // No fresh evidence on the next run: the receipt alone must finish the
    // credit, and the unrelated error must not have been folded as a collision.
    const second = await runReconcilePendingTipsOnce({
      models: prisma,
      lwsClient: lwsWith([]),
      apply: async () => 700000000n,
      rawReader: null
    })

    expect(second).toMatchObject({ recovered: 1, expired: 0, excluded: 0, pidFallback: 0 })
    row = await prisma.observedTip.findUnique({ where: { id: pending.id } })
    expect(row.state).toBe('DETECTED')
    expect(row.txHash).toBe(freeHash)
  })
})

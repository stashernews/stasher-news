/* eslint-env jest */
import { randomBytes } from 'node:crypto'
import { PrismaClient } from '@prisma/client'
import { recordTipReceipt } from '../../api/monero/tipReceipt'

// Real-PostgreSQL concurrency suite for the receipt/expiry boundary. It is
// isolated to its own database (the `test/isolated` pattern) because it forces
// row-lock interleavings that a mock transaction cannot model:
//
//   - a receipt committed before expiry must protect the PENDING tip;
//   - an expiry committed before the receipt makes the later receipt terminal;
//   - a receipt writer holding the row lock makes a concurrent expiry re-check
//     and match zero rows;
//   - an expiry holding the row lock makes a concurrent receipt writer see the
//     EXPIRED state and record nothing;
//   - two receipt writers never overwrite each other's hash.
//
// Run via:
//   DATABASE_URL=postgresql://.../stasher_receipt_expiry_test \
//     npx jest --runInBand --runTestsByPath \
//       test/isolated/receipt-expiry-concurrency.test.js

const ISOLATED_DB = 'stasher_receipt_expiry_test'
const isolated = (() => {
  try { return new URL(process.env.DATABASE_URL).pathname === `/${ISOLATED_DB}` } catch { return false }
})()
const describeIf = isolated ? describe : describe.skip

jest.mock('../../lib/alert', () => ({ alert: jest.fn() }))

jest.setTimeout(30_000)

const prisma = new PrismaClient()
const created = { users: [], items: [], accounts: [], tips: [] }
const hex = bytes => randomBytes(bytes).toString('hex')

function deferred () {
  let resolveFn
  let rejectFn
  const promise = new Promise((resolve, reject) => { resolveFn = resolve; rejectFn = reject })
  return { promise, resolve: resolveFn, reject: rejectFn }
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

async function seedBase () {
  const [user] = await prisma.$queryRaw`INSERT INTO users DEFAULT VALUES RETURNING id::int AS id`
  const [item] = await prisma.$queryRaw`
    INSERT INTO "Item" ("userId", title)
    VALUES (${user.id}::int, ${`receipt-expiry-${hex(4)}`})
    RETURNING id::int AS id`
  await prisma.$executeRaw`UPDATE "Item" SET path = ${String(item.id)}::ltree WHERE id = ${item.id}::int`
  const account = await prisma.moneroAccount.create({
    data: {
      ownerUserId: null,
      address: hex(48).slice(0, 95),
      label: 'receipt-expiry-test',
      network: 'STAGENET',
      status: 'ACTIVE'
    }
  })
  created.users.push(user.id)
  created.items.push(item.id)
  created.accounts.push(account.id)
  return { itemId: item.id, accountId: account.id }
}

async function newTip (base) {
  const tip = await prisma.observedTip.create({
    data: {
      txHash: hex(32),
      postId: base.itemId,
      recipientAccountId: base.accountId,
      recipientMajor: 0,
      recipientMinor: 0,
      paymentId: hex(8),
      piconeros: 1000n,
      state: 'PENDING',
      detectedAt: new Date()
    }
  })
  created.tips.push(tip.id)
  return tip
}

const record = (tip, txHash) => recordTipReceipt({
  models: prisma,
  tipId: tip.id,
  txHash,
  height: 100,
  piconeros: 1000n,
  amountVerifiedAt: new Date()
})

// Mirrors the worker's expiry statement (Pass 3 / backstop): the marker guard
// is the concurrency control.
const expire = id => prisma.observedTip.updateMany({
  where: { id, state: 'PENDING', receiptRecordedAt: null },
  data: { state: 'EXPIRED' }
})

const read = id => prisma.observedTip.findUnique({ where: { id } })

afterEach(async () => {
  if (created.tips.length) await prisma.abuseSignal.deleteMany({ where: { tipId: { in: created.tips } } })
  if (created.tips.length) await prisma.observedTip.deleteMany({ where: { id: { in: created.tips } } })
  if (created.items.length) await prisma.item.deleteMany({ where: { id: { in: created.items } } })
  if (created.accounts.length) await prisma.moneroAccount.deleteMany({ where: { id: { in: created.accounts } } })
  if (created.users.length) await prisma.user.deleteMany({ where: { id: { in: created.users } } })
  created.users = []
  created.items = []
  created.accounts = []
  created.tips = []
})

afterAll(async () => {
  await prisma.$disconnect()
})

describeIf('receipt versus pending-tip expiry', () => {
  test('a receipt committed before expiry protects the PENDING tip', async () => {
    const base = await seedBase()
    const tip = await newTip(base)
    const txHash = hex(32)

    const receipt = await record(tip, txHash)
    expect(receipt.recorded).toBe(true)

    const expired = await expire(tip.id)
    expect(expired.count).toBe(0)

    const row = await read(tip.id)
    expect(row.state).toBe('PENDING')
    expect(row.receiptRecordedAt).not.toBeNull()
    expect(row.txHash).toBe(txHash)
  })

  test('an expiry committed before the receipt makes the later receipt terminal', async () => {
    const base = await seedBase()
    const tip = await newTip(base)

    const expired = await expire(tip.id)
    expect(expired.count).toBe(1)

    const receipt = await record(tip, hex(32))
    expect(receipt).toMatchObject({ recorded: false, reason: 'terminal', state: 'EXPIRED' })

    const row = await read(tip.id)
    expect(row.state).toBe('EXPIRED')
    expect(row.receiptRecordedAt).toBeNull()
  })

  test('a receipt writer holding the lock makes a waiting expiry match zero rows', async () => {
    const base = await seedBase()
    const tip = await newTip(base)
    const txHash = hex(32)
    const locked = deferred()
    const expiryStarted = deferred()

    const receiptTx = prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM "ObservedTip" WHERE id = ${tip.id} FOR UPDATE`
      locked.resolve()
      await expiryStarted.promise
      await sleep(150)
      const claimed = await tx.$executeRaw`
        UPDATE "ObservedTip"
        SET "receiptRecordedAt" = NOW(), "txHash" = ${txHash}, height = 100,
            piconeros = 1000, "amountVerifiedAt" = NOW()
        WHERE id = ${tip.id} AND state = 'PENDING' AND "receiptRecordedAt" IS NULL`
      expect(claimed).toBe(1)
    }, { timeout: 10_000 })

    await locked.promise
    const expiry = expire(tip.id)
    expiryStarted.resolve()
    await sleep(150)

    await receiptTx
    const expired = await expiry
    expect(expired.count).toBe(0)

    const row = await read(tip.id)
    expect(row.state).toBe('PENDING')
    expect(row.receiptRecordedAt).not.toBeNull()
    expect(row.txHash).toBe(txHash)
  })

  test('an expiry holding the lock makes a waiting receipt writer terminal', async () => {
    const base = await seedBase()
    const tip = await newTip(base)
    const locked = deferred()
    const receiptStarted = deferred()

    const expiryTx = prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM "ObservedTip" WHERE id = ${tip.id} FOR UPDATE`
      locked.resolve()
      await receiptStarted.promise
      await sleep(150)
      const expired = await tx.$executeRaw`
        UPDATE "ObservedTip"
        SET state = 'EXPIRED'
        WHERE id = ${tip.id} AND state = 'PENDING' AND "receiptRecordedAt" IS NULL`
      expect(expired).toBe(1)
    }, { timeout: 10_000 })

    await locked.promise
    const receipt = record(tip, hex(32))
    receiptStarted.resolve()
    await sleep(150)

    await expiryTx
    await expect(receipt).resolves.toMatchObject({ recorded: false, reason: 'terminal', state: 'EXPIRED' })

    const row = await read(tip.id)
    expect(row.state).toBe('EXPIRED')
    expect(row.receiptRecordedAt).toBeNull()
  })

  test('two concurrent receipt writers never overwrite the first hash', async () => {
    const base = await seedBase()
    const tip = await newTip(base)
    const first = hex(32)
    const second = hex(32)

    const [a, b] = await Promise.all([record(tip, first), record(tip, second)])
    for (const result of [a, b]) {
      expect(result.recorded).toBe(true)
      expect(result.receipt).toBeTruthy()
      expect([first, second]).toContain(result.receipt.txHash)
    }

    const row = await read(tip.id)
    expect([first, second]).toContain(row.txHash)
    expect(row.receiptRecordedAt).not.toBeNull()
    expect(a.receipt.txHash).toBe(row.txHash)
    expect(b.receipt.txHash).toBe(row.txHash)
  })
})

/* eslint-env jest */
import { randomBytes } from 'node:crypto'
import { PrismaClient } from '@prisma/client'
import { getAuthOptions } from '@/pages/api/auth/[...nextauth]'
import { EMAIL_BIND_COOKIE, emailBindValue } from '@/lib/email-bind'

process.env.NEXTAUTH_SECRET = process.env.NEXTAUTH_SECRET || 'email-code-test-secret'

// The route's import graph needs the same seams as
// test/lib/onion-auth-redirect.test.js, except that api/models stays real:
// this suite exercises the adapter override against a database.
jest.mock(`${process.cwd()}/lib/domains`, () => ({
  __esModule: true,
  getDomainMapping: async () => null,
  getDomainBranding: async () => null
}))

jest.mock(`${process.cwd()}/lib/lexical/server/mentions`, () => ({
  __esModule: true,
  extractMentions: () => ({ userNames: [], itemIds: [] })
}))

jest.mock(`${process.cwd()}/api/payIn`, () => ({
  __esModule: true,
  default: {}
}))

jest.mock(`${process.cwd()}/components/editor`, () => ({
  __esModule: true,
  SNEditor: 'textarea'
}))

jest.mock(`${process.cwd()}/lib/lexical/server/html`, () => ({
  __esModule: true,
  lexicalHTMLGenerator: async () => ''
}))

// Runs only against a throwaway database with the migrations applied: the
// dynamic-budget database in CI, or the local scratch container.
const isolated = (() => {
  try {
    return /^\/stasher_(rewards_dynamic|turf_pins)_test$/.test(new URL(process.env.DATABASE_URL).pathname)
  } catch {
    return false
  }
})()

;(isolated ? describe : describe.skip)('email code attempt limit (isolated DB)', () => {
  const db = new PrismaClient()
  const identifiers = []

  const seed = (data = {}) => {
    const identifier = `code-attempts-${randomBytes(6).toString('hex')}@example.invalid`
    identifiers.push(identifier)
    const token = `stored-${randomBytes(8).toString('hex')}`
    return db.verificationToken.create({
      data: { identifier, token, expires: new Date(Date.now() + 5 * 60_000), ...data }
    })
  }

  const attempt = (row, token, {
    bind = emailBindValue(row.identifier, row.token),
    res = { appendHeader: () => {} }
  } = {}) =>
    getAuthOptions({ cookies: bind ? { [EMAIL_BIND_COOKIE]: bind } : {} }, res)
      .adapter.useVerificationToken({ identifier: row.identifier, token })

  afterAll(async () => {
    await db.verificationToken.deleteMany({ where: { identifier: { in: identifiers } } })
    await db.$disconnect()
  })

  test('two wrong codes are counted and the third deletes the code for good', async () => {
    const row = await seed()
    await expect(attempt(row, 'wrong-1')).resolves.toBeNull()
    await expect(attempt(row, 'wrong-2')).resolves.toBeNull()
    expect((await db.verificationToken.findUnique({ where: { id: row.id } })).attempts).toBe(2)

    await expect(attempt(row, 'wrong-3')).rejects.toThrow('too many attempts')
    expect(await db.verificationToken.findUnique({ where: { id: row.id } })).toBeNull()
    await expect(attempt(row, row.token)).resolves.toBeNull()
  })

  test('the right code is still accepted on the third attempt', async () => {
    const row = await seed()
    await attempt(row, 'wrong-1')
    await attempt(row, 'wrong-2')
    await expect(attempt(row, row.token)).resolves.toMatchObject({ id: row.id, token: row.token })
    expect(await db.verificationToken.findUnique({ where: { id: row.id } })).toBeNull()
  })

  test('the right code is refused once the attempt limit has passed', async () => {
    const row = await seed({ attempts: 3 })
    await expect(attempt(row, row.token)).rejects.toThrow('too many attempts')
    expect(await db.verificationToken.findUnique({ where: { id: row.id } })).toBeNull()
  })

  test('a code without its browser-bound cookie is refused before the attempt counter moves', async () => {
    const row = await seed()
    await expect(attempt(row, row.token, { bind: null })).resolves.toBeNull()
    expect((await db.verificationToken.findUnique({ where: { id: row.id } })).attempts).toBe(0)

    // the same code still works in the browser that requested it
    await expect(attempt(row, row.token)).resolves.toMatchObject({ id: row.id })
  })

  test('a bind cookie for a different code is refused', async () => {
    const row = await seed()
    await expect(attempt(row, row.token, {
      bind: emailBindValue(row.identifier, 'a-different-code')
    })).resolves.toBeNull()
    expect((await db.verificationToken.findUnique({ where: { id: row.id } })).attempts).toBe(0)
  })
})

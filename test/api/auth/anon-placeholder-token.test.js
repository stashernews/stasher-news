/* eslint-env jest */
// next-auth's getToken() only decrypts the JWE and never runs the app's jwt
// callback, so a token minted before the placeholder was refused at issuance
// still names USER_ID.anon (27) when it reaches a raw consumer. Those must
// treat it exactly as no token. The tokens here are real JWEs read by the real
// getToken (cookie and Authorization: Bearer); only the database, the challenge
// and the multi-auth middleware are stubbed — the seams of
// test/api/auth/pubkeyAuth.test.js (whose getToken is a mock) and of the
// adapter override exercised by test/api/auth/email-code-attempts.test.js.

import prisma from '../../../api/models'
import { consumeChallenge } from '../../../api/resolvers/phrase'
import { getAuthOptions } from '../../../pages/api/auth/[...nextauth]'
import { encode, getToken } from 'next-auth/jwt'
import { SESSION_COOKIE } from '../../../lib/auth'
import { EMAIL_BIND_COOKIE, emailBindValue } from '../../../lib/email-bind'
import { USER_ID } from '../../../lib/constants'

// The suite mints real JWEs; CI has no ambient secret.
process.env.NEXTAUTH_SECRET = process.env.NEXTAUTH_SECRET || 'anon-placeholder-test-secret'

jest.mock('../../../api/models', () => ({
  __esModule: true,
  default: {
    authChallenge: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
    user: {
      findUnique: jest.fn(),
      create: jest.fn(),
      update: jest.fn()
    },
    $transaction: jest.fn(),
    // the magic-code bind check reads the stored token hash before the
    // attempt transaction; this suite's fixture code is 'code'
    $queryRaw: jest.fn(async () => [{ token: 'code' }])
  }
}))

jest.mock('../../../api/resolvers/phrase', () => ({
  __esModule: true,
  consumeChallenge: jest.fn()
}))

jest.mock('../../../lib/recoveryPhrase', () => ({
  __esModule: true,
  verifyChallengeSignature: jest.fn(() => true)
}))

jest.mock('../../../lib/auth', () => ({
  __esModule: true,
  ...jest.requireActual('../../../lib/auth'),
  multiAuthMiddleware: jest.fn(async req => req)
}))

jest.mock('../../../lib/auth-send-limiter', () => ({
  __esModule: true,
  checkEmailSendAllowance: jest.fn(() => true),
  checkPubkeySignupAllowance: jest.fn(() => true)
}))

jest.mock('../../../lib/webPush', () => ({
  __esModule: true,
  notifyReferral: jest.fn()
}))

jest.mock('../../../lib/domains', () => ({
  __esModule: true,
  getDomainMapping: jest.fn()
}))

jest.mock('@auth/prisma-adapter', () => ({
  __esModule: true,
  PrismaAdapter: models => ({ getUser: id => models.user.findUnique({ where: { id } }) })
}))

// provider list is env-gated; the gate is read when getAuthOptions is called
process.env.PHRASE_AUTH = '1'
// encryptEmail (the email-link write) needs a key
process.env.EMAIL_MASTER_KEY = Buffer.from('e'.repeat(32)).toString('base64')

const PUBKEY = 'a'.repeat(64)
const ANON = USER_ID.anon
const ACCOUNT = 42

// A real session token for `id`, in the two places next-auth's getToken reads.
const tokenFor = id => encode({ token: { id }, secret: process.env.NEXTAUTH_SECRET })
const asCookie = async (req, id) => ({ ...req, cookies: { ...req.cookies, [SESSION_COOKIE]: await tokenFor(id) } })
const asBearer = async (req, id) => ({ ...req, headers: { ...req.headers, authorization: `Bearer ${await tokenFor(id)}` } })
const CARRIERS = [['a session cookie', asCookie], ['Authorization: Bearer', asBearer]]

// shape next-auth hands authorize(): { query, body, headers, method }.
const makeReq = () => ({ method: 'POST', url: '/api/auth/callback/phrase', headers: {}, cookies: {}, body: {}, query: {} })

function phraseAuthorize () {
  // next-auth v4.24 CredentialsProvider hardcodes id 'credentials' on the raw
  // object and stashes our config (id: 'phrase', authorize) in .options;
  // its core parseProviders merges the two at runtime. Mirror that merge.
  const raw = getAuthOptions(makeReq(), {}).providers.find(p => p.options?.id === 'phrase')
  if (!raw) throw new Error('phrase provider missing — is PHRASE_AUTH set?')
  return { ...raw, ...raw.options }.authorize
}

const creds = { k1: 'k1', pubkey: PUBKEY, sig: 'sig' }

// the email-code transaction: one live request whose code matches
const linkTx = () => ({
  $queryRaw: jest.fn(async () => [{ id: 5, token: 'code', attempts: 1 }]),
  verificationToken: { delete: jest.fn() },
  user: { update: jest.fn() }
})

// the link-intent branch: a link cookie naming the account that started it,
// plus the browser-bound magic-code cookie the adapter now requires
const linkAttempt = req =>
  getAuthOptions({
    ...req,
    cookies: {
      ...req.cookies,
      [EMAIL_BIND_COOKIE]: emailBindValue('someone@example.com', 'code')
    }
  }, { appendHeader: jest.fn() }).adapter.useVerificationToken({ identifier: 'someone@example.com', token: 'code' })

// $transaction hands its callback the transaction; keep the double for asserts.
let tx

beforeEach(() => {
  jest.clearAllMocks()
  consumeChallenge.mockResolvedValue(true)
  prisma.user.findUnique.mockResolvedValue(null)
  tx = linkTx()
  prisma.$transaction.mockImplementation(async fn => fn(tx))
})

test('the fixtures are live tokens for the real getToken', async () => {
  expect(await getToken({ req: await asCookie(makeReq(), ANON) })).toMatchObject({ id: ANON })
  expect(await getToken({ req: await asBearer(makeReq(), ANON) })).toMatchObject({ id: ANON })
  expect(await getToken({ req: makeReq() })).toBeNull()
})

test('the adapter does not supply the placeholder as an account to link', async () => {
  const { adapter } = getAuthOptions(makeReq(), {})
  const account = { id: ACCOUNT }
  prisma.user.findUnique.mockResolvedValue(account)
  await expect(adapter.getUser(ANON)).resolves.toBeNull()
  await expect(adapter.getUser(String(ANON))).resolves.toBeNull()
  expect(prisma.user.findUnique).not.toHaveBeenCalled()
  await expect(adapter.getUser(ACCOUNT)).resolves.toEqual(account)
  expect(prisma.user.findUnique).toHaveBeenCalledWith({ where: { id: ACCOUNT } })
})

describe('pubkeyAuth', () => {
  test.each(CARRIERS)('a 27 token as %s writes no pubkey onto the placeholder account', async (_, carry) => {
    const signup = { id: 900, name: PUBKEY.slice(0, 10) }
    prisma.user.create.mockResolvedValue(signup)

    await expect(phraseAuthorize()(creds, await carry(makeReq(), ANON))).resolves.toEqual(signup)
    expect(prisma.user.update).not.toHaveBeenCalled()
    // without a session the signup branch applies, as for any signed-out caller
    expect(prisma.user.create).toHaveBeenCalledWith({ data: { name: PUBKEY.slice(0, 10), phrasePubkey: PUBKEY } })
  })

  test.each(CARRIERS)('a 27 token as %s in login mode is the no-account error', async (_, carry) => {
    const req = await carry(makeReq(), ANON)
    req.headers.cookie = 'signin=true'

    await expect(phraseAuthorize()(creds, req)).rejects.toThrow('PhraseNoAccount')
    expect(prisma.user.update).not.toHaveBeenCalled()
    expect(prisma.user.create).not.toHaveBeenCalled()
  })

  test('a token for an ordinary account still takes the pubkey, as before', async () => {
    const account = { id: ACCOUNT, name: 'account', phrasePubkey: PUBKEY }
    prisma.user.update.mockResolvedValue(account)

    await expect(phraseAuthorize()(creds, await asCookie(makeReq(), ACCOUNT))).resolves.toEqual(account)
    expect(prisma.user.update).toHaveBeenCalledWith({ where: { id: ACCOUNT }, data: { phrasePubkey: PUBKEY } })
    expect(prisma.user.create).not.toHaveBeenCalled()
  })
})

describe('useVerificationToken', () => {
  test.each(CARRIERS)('a 27 token as %s links no email to the placeholder account', async (_, carry) => {
    const req = await carry({ cookies: { link: String(ANON) }, headers: {} }, ANON)

    await expect(linkAttempt(req)).resolves.toMatchObject({ id: 5 })
    expect(prisma.$transaction).toHaveBeenCalledTimes(1)
    expect(tx.user.update).not.toHaveBeenCalled()
    // the code is consumed like any ordinary sign-in code
    expect(tx.verificationToken.delete).toHaveBeenCalledWith({ where: { id: 5 } })
  })

  test('a token for an ordinary account still links the email to that account', async () => {
    const req = await asCookie({ cookies: { link: String(ACCOUNT) }, headers: {} }, ACCOUNT)

    await expect(linkAttempt(req)).resolves.toMatchObject({ id: 5 })
    expect(tx.user.update).toHaveBeenCalledTimes(1)
    expect(tx.user.update.mock.calls[0][0]).toMatchObject({ where: { id: ACCOUNT } })
  })
})

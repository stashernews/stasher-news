import { randomBytes } from 'node:crypto'
import NextAuth from 'next-auth'
import CredentialsProvider from 'next-auth/providers/credentials'
import GitHubProvider from 'next-auth/providers/github'
import TwitterProvider from 'next-auth/providers/twitter'
import EmailProvider from 'next-auth/providers/email'
import prisma from '@/api/models'
import nodemailer from 'nodemailer'
import { PrismaAdapter } from '@auth/prisma-adapter'
import { encode as encodeJWT } from 'next-auth/jwt'
import { notifyReferral } from '@/lib/webPush'
import { hashEmail, maskEmail } from '@/lib/crypto'
import { encryptEmail } from '@/lib/emailCrypto'
import { multiAuthMiddleware, setMultiAuthCookies, cookieOptions } from '@/lib/auth'
import { isAuthProviderEnabled } from '@/lib/authProviderEnv'
import { getDomainMapping } from '@/lib/domains'
import { domainBoundSession } from '@/lib/domain-session'
import { getValidatedSessionToken } from '@/lib/validated-session'
import { EMAIL_BIND_COOKIE, emailBindHash, emailBindMatches, setEmailBindCookie, clearEmailBindCookie } from '@/lib/email-bind'
import { isSafeRedirectPath, parseSafeHost, isOnionOriginUrl, mirrorAuthRedirectRes } from '@/lib/safe-url'
import { checkEmailSendAllowance, checkPubkeySignupAllowance } from '@/lib/auth-send-limiter'
import { consumeChallenge } from '@/api/resolvers/phrase'
import { verifyChallengeSignature } from '@/lib/recoveryPhrase'
import { verifyNostrAuthEvent, allowedAuthOrigins } from '@/lib/nostrAuth'
import { BECH32_CHARSET, USER_ID } from '@/lib/constants'
import { isAnonPlaceholderId } from '@/lib/anon-principal'
import { COPY } from '@/lib/rebrand-copy'
import { NodeNextRequest } from 'next/dist/server/base-http/node'
import * as cookie from 'cookie'

/**
 * Stores userIds in user table
 * @returns {Partial<import('next-auth').EventCallbacks>}
 * */
function getEventCallbacks () {
  return {
    async linkAccount ({ user, profile, account }) {
      if (account.provider === 'github') {
        await prisma.user.update({ where: { id: user.id }, data: { githubId: profile.name } })
      } else if (account.provider === 'twitter') {
        await prisma.user.update({ where: { id: user.id }, data: { twitterId: profile.name } })
      }
    },
    async signIn ({ user, profile, account, isNewUser }) {
      if (account.provider === 'github') {
        await prisma.user.update({ where: { id: user.id }, data: { githubId: profile.name } })
      } else if (account.provider === 'twitter') {
        await prisma.user.update({ where: { id: user.id }, data: { twitterId: profile.name } })
      }
    }
  }
}

async function getReferrerFromCookie (referrer) {
  let referrerId
  let type
  let typeId
  try {
    if (referrer.startsWith('item-')) {
      const item = await prisma.item.findUnique({ where: { id: parseInt(referrer.slice(5)) } })
      type = item?.parentId ? 'COMMENT' : 'POST'
      referrerId = item?.userId
      typeId = item?.id
    } else if (referrer.startsWith('profile-')) {
      const user = await prisma.user.findUnique({ where: { name: referrer.slice(8) } })
      type = 'PROFILE'
      referrerId = user?.id
      typeId = user?.id
    } else if (referrer.startsWith('territory-')) {
      type = 'TERRITORY'
      typeId = referrer.slice(10)
      const sub = await prisma.sub.findUnique({ where: { name: typeId } })
      referrerId = sub?.userId
    } else {
      return {
        referrerId: (await prisma.user.findUnique({ where: { name: referrer } }))?.id
      }
    }
  } catch (error) {
    console.error('error getting referrer id', error)
    return
  }
  return { referrerId, type, typeId: String(typeId) }
}

async function getReferrerData (referrer, landing) {
  const referrerData = await getReferrerFromCookie(referrer)
  if (landing) {
    const landingData = await getReferrerFromCookie(landing)
    // explicit referrer takes precedence over landing referrer
    return { ...landingData, ...referrerData }
  }
  return referrerData
}

/** @returns {Partial<import('next-auth').CallbacksOptions>} */
function getCallbacks (req, res) {
  return {
    /**
     * @param  {object}  token     Decrypted JSON Web Token
     * @param  {object}  user      User object      (only available on sign in)
     * @param  {object}  account   Provider account (only available on sign in)
     * @param  {object}  profile   Provider profile (only available on sign in)
     * @param  {boolean} isNewUser True if new user (only available on sign in)
     * @return {object}            JSON Web Token that will be saved
     */
    async jwt ({ token, user, account, profile, isNewUser }) {
      if (user) {
        // reset signup cookie if any
        res.appendHeader('Set-Cookie', cookie.serialize('signin', '', cookieOptions({ req, httpOnly: false, maxAge: 0 })))
        // reset link cookie if any
        res.appendHeader('Set-Cookie', cookie.serialize('link', '', cookieOptions({ req, httpOnly: false, maxAge: 0 })))
        // the anonymous placeholder (USER_ID.anon) is not an account anyone can
        // sign into: refuse to mint a session token for it. An id-less token is
        // the anonymous state and the session callback already reports no session.
        if (isAnonPlaceholderId(user.id)) {
          delete token.id
          delete token.sub
          return token
        }
        // token won't have an id on it for new logins, we add it
        // note: token is what's kept in the jwt
        token.id = Number(user.id)

        // if referrer exists, set on user
        // isNewUser doesn't work for nostr auth because we create the user before nextauth can
        // this means users can update their referrer if they don't have one, which is fine
        if (req.cookies.st_referrer && user?.id) {
          const referrerData = await getReferrerData(req.cookies.st_referrer, req.cookies.st_referee_landing)
          if (referrerData?.referrerId && referrerData.referrerId !== parseInt(user?.id)) {
            // if user doesn't have a referrer, record it in the db
            const { count } = await prisma.user.updateMany({ where: { id: user.id, referrerId: null }, data: { referrerId: referrerData.referrerId } })
            if (count > 0) {
              // record the landing; plain /r/<name> links have no content landing,
              // so attribute the explicit referrer (REFERRAL, mirroring ssrApollo)
              const type = referrerData.type || 'REFERRAL'
              const typeId = referrerData.typeId || String(referrerData.referrerId)
              await prisma.oneDayReferral.create({ data: { ...referrerData, type, typeId, refereeId: user.id, landing: true } })
              notifyReferral(referrerData.referrerId)
            }
          }
        }
      }

      // custom domain session token validation — shared with the raw
      // getToken() consumers, which never run this callback
      if (token?.domainName) {
        try {
          if (!(await domainBoundSession(token, req))) return null
        } catch (error) {
          console.error('cannot verify domain', error)
          return null
        }
      }

      if (token?.id) {
        // HACK token.sub is used by nextjs v4 internally and is used like a userId
        // setting it here allows us to link multiple auth method to an account
        // ... in v3 this linking field was token.user.id
        token.sub = Number(token.id)
      }

      if (user && req && res) {
        // add multi_auth cookie for user that just logged in
        const secret = process.env.NEXTAUTH_SECRET
        const jwt = await encodeJWT({ token, secret })
        const me = await prisma.user.findUnique({ where: { id: token.id } })
        setMultiAuthCookies(req, res, { ...me, jwt })
      }

      return token
    },
    async session ({ session, token }) {
      // note: this function takes the current token (result of running jwt above)
      // and returns a new object session that's returned whenever get|use[Server]Session is called
      // a token without an account id (or naming the anonymous placeholder) is
      // the anonymous state: report no session
      if (token && (!token.id || Number(token.id) === USER_ID.anon)) return {}
      session.user.id = token.id

      return session
    },
    // allowlist for redirects: relative paths resolve to the main domain,
    // absolute URLs are allowed only when they're same-origin or point at an
    // active custom domain.
    async redirect ({ url, baseUrl }) {
      // even though string concatenation with baseUrl makes this unexploitable,
      // for consistency, we check if the path is safe
      if (isSafeRedirectPath(url)) return `${baseUrl}${url}`

      try {
        const parsed = new URL(url)
        if (parsed.origin === baseUrl) return url

        // the onion mirror is this same app behind a different origin; without
        // this allowlist next-auth rewrites a mirror login to the canonical
        // origin, where the host-scoped session cookie the mirror just issued
        // does not apply. ONION_HOST is deployment config set by the onion
        // overlay (never user input) and only its exact plain-http origin passes.
        if (isOnionOriginUrl(url, process.env.ONION_HOST)) return url

        const domainName = parseSafeHost(parsed.host)?.hostname
        const mapping = domainName ? await getDomainMapping(domainName) : null
        if (mapping) return url
      } catch (error) {
        console.error('[nextauth redirect] invalid callback URL', url, error)
      }

      return baseUrl
    }
  }
}

// login-mode dead end with a distinguishable signal: the signature checked
// out but no account claims this pubkey. the phrase space is unenumerable,
// so there is no anti-enumeration reason to hide it. next-auth carries the
// message to the client via the error param of its credentials redirect.
class NoAccountError extends Error {
  constructor (pubkeyColumnName) {
    super(pubkeyColumnName === 'phrasePubkey' ? 'PhraseNoAccount' : 'NostrNoAccount')
    this.name = 'NoAccountError'
  }
}

async function createNostrUser (pubkey) {
  const candidates = [
    pubkey.slice(0, 10),
    `${pubkey.slice(0, 8)}_${randomBytes(2).toString('hex')}`,
    `${pubkey.slice(0, 8)}_${randomBytes(3).toString('hex')}`
  ]
  for (let i = 0; i < candidates.length; i++) {
    try {
      return await prisma.user.create({
        data: { name: candidates[i], nostrAuthPubkey: pubkey, hideNostr: false }
      })
    } catch (error) {
      const target = error?.meta?.target
      const isNameCollision = error?.code === 'P2002' &&
        (Array.isArray(target) ? target.includes('name') : String(target || '').includes('name'))
      if (!isNameCollision || i === candidates.length - 1) throw error
    }
  }
}

async function pubkeyAuth (credentials, req, res, pubkeyColumnName) {
  const { k1, pubkey } = credentials
  const isNostr = pubkeyColumnName === 'nostrAuthPubkey'

  // are we trying to add a new account for switching between?
  const multiAuth = typeof req.body.multiAuth === 'string' ? req.body.multiAuth === 'true' : !!req.body.multiAuth

  try {
    // atomically consume the challenge: exactly one concurrent answer wins.
    // (the caller verified a signature over k1 with this pubkey, which binds them)
    if (!(await consumeChallenge(prisma, k1))) return null

    // does the pubkey already exist in our db?
    let user = await prisma.user.findUnique({ where: { [pubkeyColumnName]: pubkey } })

    // make following code aware of cookie pointer for account switching
    req = await multiAuthMiddleware(req, res)
    // getToken only decrypts the JWE and never runs the jwt callback: resolve
    // the acting session through the shared validator (placeholder refusal +
    // custom-domain binding), cookies only on this cookie-authenticated route
    const token = await getValidatedSessionToken(req, { cookieOnly: true })

    if (isNostr && token?.id && !multiAuth) {
      return user && user.id === token.id ? user : null
    }

    if (!user) {
      // we have not seen this pubkey before

      // only update our pubkey if we're logged in (token exists)
      // and we're not currently trying to add a new account
      if (token?.id && !multiAuth) {
        user = await prisma.user.update({ where: { id: token.id }, data: { [pubkeyColumnName]: pubkey } })
      } else {
        // create a new user only if we're trying to sign up
        if (new NodeNextRequest(req).cookies.signin) {
          // login mode: throw the distinct, mapped client error instead of
          // the generic CredentialsSignin (mapping in components/login.js)
          throw new NoAccountError(pubkeyColumnName)
        }
        // phrase/nostr signups cost an attacker nothing — brake bot farms
        if (!checkPubkeySignupAllowance({ headers: req.headers })) return null
        if (isNostr) {
          user = await createNostrUser(pubkey)
          res?.appendHeader?.(
            'Set-Cookie',
            cookie.serialize('nostr_import', String(user.id), cookieOptions({ req, httpOnly: false, maxAge: 300 }))
          )
        } else {
          user = await prisma.user.create({ data: { name: pubkey.slice(0, 10), [pubkeyColumnName]: pubkey } })
        }
      }
    }

    return user
  } catch (error) {
    // the no-account signal must bypass this catch to reach the client;
    // every other failure stays generic (null -> CredentialsSignin)
    if (error instanceof NoAccountError) throw error
    console.log(error)
  }

  return null
}

async function phraseAuth ({ k1, pubkey, sig }) {
  if (!verifyChallengeSignature({ k1, pubkey, sig })) {
    throw new Error('invalid challenge signature')
  }
  return { k1, pubkey }
}

/** @type {import('next-auth/providers').Provider[]} */
const getProviders = (req, res) => [
  ...(isAuthProviderEnabled('phrase')
    ? [CredentialsProvider({
        id: 'phrase',
        name: 'Phrase',
        credentials: {
          k1: { label: 'k1', type: 'text' },
          pubkey: { label: 'pubkey', type: 'text' },
          sig: { label: 'sig', type: 'text' }
        },
        authorize: async (credentials, req) => {
          const creds = await phraseAuth(credentials)
          return await pubkeyAuth(creds, req, res, 'phrasePubkey')
        }
      })]
    : []),
  ...(isAuthProviderEnabled('nostr')
    ? [CredentialsProvider({
        id: 'nostr',
        name: 'Nostr',
        credentials: {
          event: { label: 'event', type: 'text' }
        },
        authorize: async ({ event }, req) => {
          const allowedOrigins = await allowedAuthOrigins(req)
          const credentials = verifyNostrAuthEvent(event, { allowedOrigins })
          return await pubkeyAuth(credentials, req, res, 'nostrAuthPubkey')
        }
      })]
    : []),
  ...(isAuthProviderEnabled('github')
    ? [GitHubProvider({
        clientId: process.env.GITHUB_ID,
        clientSecret: process.env.GITHUB_SECRET,
        authorization: {
          url: 'https://github.com/login/oauth/authorize',
          params: { scope: '' }
        },
        profile (profile) {
          return {
            id: profile.id,
            name: profile.login
          }
        }
      })]
    : []),
  ...(isAuthProviderEnabled('twitter')
    ? [TwitterProvider({
        clientId: process.env.TWITTER_ID,
        clientSecret: process.env.TWITTER_SECRET,
        profile (profile) {
          return {
            id: profile.id,
            name: profile.screen_name
          }
        }
      })]
    : []),
  ...(isAuthProviderEnabled('email')
    ? [EmailProvider({
        server: process.env.LOGIN_EMAIL_SERVER,
        from: process.env.LOGIN_EMAIL_FROM,
        maxAge: 5 * 60, // expires in 5 minutes
        generateVerificationToken: generateRandomString,
        sendVerificationRequest: (...args) => sendVerificationRequest(...args, req, res)
      })]
    : [])
]

/** @returns {import('next-auth').AuthOptions} */
export const getAuthOptions = (req, res) => ({
  callbacks: getCallbacks(req, res),
  providers: getProviders(req, res),
  adapter: {
    ...PrismaAdapter(prisma),
    // NextAuth resolves the session subject before the JWT callback when
    // linking OAuth accounts.
    getUser: async id => isAnonPlaceholderId(id) ? null : prisma.user.findUnique({ where: { id } }),
    createUser: async data => {
      if (req.cookies.signin) return null
      // replace email with email hash in new user payload
      if (data.email) {
        const { email } = data
        data.emailHash = hashEmail({ email })
        data.emailHint = maskEmail({ email })
        data.emailCiphertext = encryptEmail(email)
        delete data.email
        // data.email used to be used for name of new accounts. since it's missing, let's generate a new name
        data.name = data.emailHash.substring(0, 10)
      }
      const user = await prisma.user.create({ data })
      if (user?.emailHash) {
        // newsletter enrollment via the worker: a local DB INSERT, wrapped so
        // a queue hiccup can never fail signup; the daily newsletterSync
        // reconcile backstops any lost job
        try {
          await prisma.$executeRaw`INSERT INTO pgboss.job (id, name, data)
            VALUES (gen_random_uuid(), 'newsletterEnroll', jsonb_build_object('userId', ${user.id}::INTEGER))`
        } catch (err) {
          console.error('newsletter enrollment enqueue failed', err?.code ?? err?.message)
        }
      }
      return user
    },
    getUserByEmail: async email => {
      const hashedEmail = hashEmail({ email })
      let user = await prisma.user.findUnique({
        where: {
          // lookup by email hash since we don't store plaintext emails any more
          emailHash: hashedEmail
        }
      })
      if (!user) {
        user = await prisma.user.findUnique({
          where: {
            // lookup by email as a fallback in case a user attempts to login by email during the migration
            // and their email hasn't been migrated yet
            email
          }
        })
      }
      // HACK! This is required to satisfy next-auth's check here:
      // https://github.com/nextauthjs/next-auth/blob/5b647e1ac040250ad055e331ba97f8fa461b63cc/packages/next-auth/src/core/routes/callback.ts#L227
      // since we are nulling `email`, but it expects it to be truthy there.
      // Since we have the email from the input request, we can copy it here and pretend like we store user emails, even though we don't.
      if (user) {
        user.email = email
      }
      return user
    },
    useVerificationToken: async ({ identifier, token }) => {
      // A magic code is redeemable only by the browser that requested it.
      // The cookie was minted for the code that was emailed (the stored token
      // hash). Verify it against that row before the attempt transaction, so a
      // wrong code from the same browser still counts toward the attempt cap
      // but a code presented in another browser never touches the row.
      const bind = req.cookies?.[EMAIL_BIND_COOKIE]
      if (!bind) return null
      const [storedRequest] = await prisma.$queryRaw`
        SELECT token FROM verification_requests
        WHERE identifier = ${identifier} AND expires > NOW()
        ORDER BY created_at DESC
        LIMIT 1`
      if (!storedRequest || !emailBindMatches(bind, identifier, storedRequest.token)) return null

      // check auth linking intent
      const linkCookie = req.cookies.link
      let linkUserId = null
      if (linkCookie && !req.cookies.signin) {
        // link to whichever account is currently logged in
        // (the account that started the link attempt)
        const reqWithSession = await multiAuthMiddleware(req, res)
        // same validated session as pubkeyAuth: placeholder refused and the
        // custom-domain binding enforced, cookies only
        const session = await getValidatedSessionToken(reqWithSession, { cookieOnly: true })
        // only act on the link cookie if its userId matches the active
        // session; otherwise a stale cookie from another account could
        // silently attach an email to the wrong user
        if (session?.id && String(session.id) === linkCookie) {
          linkUserId = Number(session.id)
        } else if (session?.id) {
          // link intent, but the active account isn't the one that started
          // the attempt (e.g. the user switched accounts mid-flow). fail
          // loudly instead of falling through to getUserByEmail -> createUser,
          // which would silently create a brand-new account for this email.
          throw new Error('account changed during email link attempt')
        }
      }

      // email verification flow
      let tooManyAttempts = false
      const verificationRequest = await prisma.$transaction(async (tx) => {
        const [row] = await tx.$queryRaw`
          UPDATE verification_requests
          SET attempts = attempts + 1
          FROM (
            SELECT id FROM verification_requests
            WHERE identifier = ${identifier}
            AND expires > NOW()
            -- we need to find the most recent verification request for this email/identifier
            ORDER BY created_at DESC
            LIMIT 1
            FOR UPDATE
          ) for_update
          WHERE verification_requests.id = for_update.id
          RETURNING *
        `
        if (!row) throw new Error('No verification request found')

        // a correct code only counts while the attempt limit has not been reached
        if (row.token === token && row.attempts <= 3) {
          // correct token was entered, delete the verification request because we no longer need it
          await tx.verificationToken.delete({
            where: { id: row.id }
          })

          // if we were trying to link an email to an account,
          // attach it now that the email verification succeeded
          if (linkUserId) {
            try {
              await tx.user.update({
                where: { id: linkUserId },
                data: {
                  emailHash: hashEmail({ email: identifier }),
                  emailHint: maskEmail({ email: identifier }),
                  emailCiphertext: encryptEmail(identifier)
                }
              })
            } catch (error) {
              if (error.code === 'P2002') {
                throw new Error('email taken')
              }
              throw error
            }
          }

          return row
        }

        if (row.attempts >= 3) {
          // too many attempts: delete the verification request. The error is
          // thrown by the caller once this transaction has committed. Throwing
          // here rolls the transaction back and undoes the delete.
          await tx.verificationToken.delete({
            where: { id: row.id }
          })
          tooManyAttempts = true
          return null
        }

        // wrong code but can try again
        return null
      })

      // thrown after the transaction, so the deletion above is already committed
      if (tooManyAttempts) throw new Error('too many attempts')

      if (verificationRequest) clearEmailBindCookie(res, req)
      return verificationRequest
    }
  },
  session: {
    strategy: 'jwt'
  },
  pages: {
    signIn: '/login',
    verifyRequest: '/email',
    error: '/auth/error'
  },
  events: getEventCallbacks()
})

export default async (req, res) => {
  // Install interception on the original response so framework helpers and
  // auth callbacks share its status, redirects and Set-Cookie headers.
  await NextAuth(req, mirrorAuthRedirectRes(req, res), getAuthOptions(req, res))
}

function generateRandomString (length = 6, charset = BECH32_CHARSET) {
  const bytes = randomBytes(length)
  let result = ''

  // Even though we're creating biased numbers by mapping each byte to a bech32 character,
  // this is still secure because it provides 30 bits of security (32^6 = 2^30)
  // and we are limiting the number of attempts.
  for (let i = 0; i < length; i++) {
    result += charset[bytes[i] % charset.length]
  }

  return result
}

async function sendVerificationRequest ({
  identifier: email,
  url,
  token,
  provider
}, req, res) {
  // abuse gate (audit B-3): /api/auth/* is not invite-gated and was previously
  // unthrottled. The identifier cooldown drops SILENTLY (no enumeration oracle,
  // mirroring the signin-cookie silent drop below); the IP burst throws the
  // standard send-failure error.
  const limited = checkEmailSendAllowance({
    identifier: email,
    headers: req.headers,
    socketAddress: req.socket?.remoteAddress
  })
  if (limited === 'identifier') return Promise.resolve()
  if (limited === 'ip') throw new Error('SEND_VERIFICATION_EMAIL_ERROR')

  let user = await prisma.user.findUnique({
    where: {
      // Look for the user by hashed email
      emailHash: hashEmail({ email })
    }
  })
  if (!user) {
    user = await prisma.user.findUnique({
      where: {
        // or plaintext email, in case a user tries to login via email during the migration
        // before their particular record has been migrated
        email
      }
    })
  }

  return new Promise((resolve, reject) => {
    const { server, from } = provider

    const site = new URL(url).host

    // if we're trying to sign in but no user was found, resolve the promise
    if (req.cookies.signin && !user) {
      return resolve()
    }

    // check if we're trying to link an email to an account
    const linkIntent = !!req.cookies.link

    // A magic code is redeemable only by the browser that requested it: bind
    // the stored token hash to this response as an httpOnly cookie. The
    // adapter refuses a missing or mismatched cookie like a wrong code.
    const bindSecret = provider.secret ?? process.env.NEXTAUTH_SECRET
    setEmailBindCookie(
      res,
      req,
      email,
      emailBindHash(token, bindSecret),
      provider.maxAge ?? 300,
      bindSecret
    )

    nodemailer.createTransport(server).sendMail(
      {
        to: email,
        from,
        subject: `login to ${site}`,
        text: text({ url, token, site, email }),
        html: (user || linkIntent) ? html({ url, token, site, email }) : newUserHtml({ url, token, site, email })
      },
      (error) => {
        if (error) {
          return reject(new Error('SEND_VERIFICATION_EMAIL_ERROR', error))
        }
        return resolve()
      }
    )
  })
}

// Email HTML body
const html = ({ url, token, site, email }) => {
  // Insert invisible space into domains and email address to prevent both the
  // email address and the domain from being turned into a hyperlink by email
  // clients like Outlook and Apple mail, as this is confusing because it seems
  // like they are supposed to click on their email address to sign in.
  const escapedEmail = `${email.replace(/\./g, '&#8203;.')}`
  const escapedSite = `${site.replace(/\./g, '&#8203;.')}`

  // Some simple styling options
  const backgroundColor = '#f5f5f5'
  const textColor = '#212529'
  const mainBackgroundColor = '#ffffff'

  // Uses tables for layout and inline CSS due to email client limitations
  return `
<body style="background: ${backgroundColor};">
  <table width="100%" border="0" cellspacing="0" cellpadding="0">
    <tr>
      <td align="center" style="padding: 10px 0px 20px 0px; font-size: 22px; font-family: Helvetica, Arial, sans-serif; color: ${textColor};">
        <strong>${escapedSite}</strong>
      </td>
    </tr>
  </table>
  <table width="100%" border="0" cellspacing="20" cellpadding="0" style="background: ${mainBackgroundColor}; max-width: 600px; margin: auto; border-radius: 10px;">
    <tr>
      <td align="center" style="padding: 10px 0px 0px 0px; font-size: 18px; font-family: Helvetica, Arial, sans-serif; color: ${textColor};">
        login with <strong>${escapedEmail}</strong>
      </td>
    </tr>
    <tr>
      <td align="center" style="padding: 20px 0;">
        <table border="0" cellspacing="0" cellpadding="0">
          <tr>
            <td align="center" style="padding: 10px 0px 0px 0px; font-size: 18px; font-family: Helvetica, Arial, sans-serif; color: ${textColor};">
              copy this magic code
            </td>
            <tr><td height="10px"></td></tr>
            <td align="center" style="padding: 10px 0px 0px 0px; font-size: 36px; font-family: Helvetica, Arial, sans-serif; color: ${textColor};">
              <strong>${token}</strong>
            </td>
          </tr>
        </table>
      </td>
    </tr>
    <tr>
      <td align="center" style="font-size:0px;padding:0px 20px;word-break:break-word;">
        <div style="font-family:Arial, sans-serif;font-size:11px;line-height:22px;text-align:center;color:#55575d;">Expires in 5 minutes</div>
      </td>
    </tr>
    <tr>
      <td align="center" style="font-size:0px;padding:0px 20px;word-break:break-word;">
        <div style="font-family:Arial, sans-serif;font-size:11px;line-height:22px;text-align:center;color:#55575d;">If you did not request this email you can safely ignore it.</div>
      </td>
    </tr>
  </table>
</body>
`
}

// Email text body –fallback for email clients that don't render HTML
const text = ({ url, token, site }) => `Sign in to ${site}\ncopy this code: ${token}\n\n\nExpires in 5 minutes`

const newUserHtml = ({ url, token, site, email }) => {
  const escapedEmail = `${email.replace(/\./g, '&#8203;.')}`

  const dailyUrl = new URL('/daily', process.env.NEXT_PUBLIC_URL).href
  const guideUrl = new URL('/guide', process.env.NEXT_PUBLIC_URL).href
  const faqUrl = new URL('/faq', process.env.NEXT_PUBLIC_URL).href
  const topUrl = new URL('/top/stashers/forever', process.env.NEXT_PUBLIC_URL).href
  const postUrl = new URL('/post', process.env.NEXT_PUBLIC_URL).href

  // Some simple styling options
  const backgroundColor = '#f5f5f5'
  const textColor = '#212529'
  const mainBackgroundColor = '#ffffff'

  return `
<!doctype html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office">

<head>
  <title>
  </title>
  <!--[if !mso]><!-->
  <meta http-equiv="X-UA-Compatible" content="IE=edge">
  <!--<![endif]-->
  <meta http-equiv="Content-Type" content="text/html; charset=UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <style type="text/css">
    #outlook a {
      padding: 0;
    }

    body {
      margin: 0;
      padding: 0;
      -webkit-text-size-adjust: 100%;
      -ms-text-size-adjust: 100%;
    }

    table,
    td {
      border-collapse: collapse;
      mso-table-lspace: 0pt;
      mso-table-rspace: 0pt;
    }

    img {
      border: 0;
      height: auto;
      line-height: 100%;
      outline: none;
      text-decoration: none;
      -ms-interpolation-mode: bicubic;
    }

    p {
      display: block;
      margin: 13px 0;
    }
  </style>
  <!--[if mso]>
        <noscript>
        <xml>
        <o:OfficeDocumentSettings>
          <o:AllowPNG/>
          <o:PixelsPerInch>96</o:PixelsPerInch>
        </o:OfficeDocumentSettings>
        </xml>
        </noscript>
        <![endif]-->
  <!--[if lte mso 11]>
        <style type="text/css">
          .mj-outlook-group-fix { width:100% !important; }
        </style>
        <![endif]-->
  <style type="text/css">
    @media only screen and (min-width:480px) {
      .mj-column-per-100 {
        width: 100% !important;
        max-width: 100%;
      }
    }
  </style>
  <style media="screen and (min-width:480px)">
    .moz-text-html .mj-column-per-100 {
      width: 100% !important;
      max-width: 100%;
    }
  </style>
  <style type="text/css">
  </style>
</head>

<body style="word-spacing:normal;background-color:${backgroundColor};">
  <div style="background-color:${backgroundColor};">
    <!--[if mso | IE]><table align="center" border="0" cellpadding="0" cellspacing="0" class="" style="width:600px;" width="600" ><tr><td style="line-height:0px;font-size:0px;mso-line-height-rule:exactly;"><![endif]-->
    <div style="margin:0px auto;max-width:600px;">
      <table align="center" border="0" cellpadding="0" cellspacing="0" role="presentation" style="width:100%;">
        <tbody>
          <tr>
            <td style="direction:ltr;font-size:0px;padding:20px 0;text-align:center;">
              <!--[if mso | IE]><table role="presentation" border="0" cellpadding="0" cellspacing="0"><tr><td class="" style="vertical-align:top;width:600px;" ><![endif]-->
              <div class="mj-column-per-100 mj-outlook-group-fix" style="font-size:0px;text-align:left;direction:ltr;display:inline-block;vertical-align:top;width:100%;">
                <table border="0" cellpadding="0" cellspacing="0" role="presentation" style="vertical-align:top;" width="100%">
                  <tbody>
                    <tr>
                      <td align="center" style="font-size:0px;padding:10px 25px;word-break:break-word;">
                        <div style="font-family:Helvetica, Arial, sans-serif;font-size:22px;line-height:1;text-align:center;color:#000000;"><b>Welcome to Stasher News!</b></div>
                      </td>
                    </tr>
                  </tbody>
                </table>
              </div>
              <!--[if mso | IE]></td></tr></table><![endif]-->
            </td>
          </tr>
        </tbody>
      </table>
    </div>
    <!--[if mso | IE]></td></tr></table><table align="center" border="0" cellpadding="0" cellspacing="0" class="" style="width:600px;" width="600" bgcolor="${mainBackgroundColor}" ><tr><td style="line-height:0px;font-size:0px;mso-line-height-rule:exactly;"><![endif]-->
    <div style="background:${mainBackgroundColor};background-color:${mainBackgroundColor};margin:0px auto;max-width:600px;">
      <table align="center" border="0" cellpadding="0" cellspacing="0" role="presentation" style="background:${mainBackgroundColor};background-color:${mainBackgroundColor};width:100%;">
        <tbody>
          <tr>
            <td style="direction:ltr;font-size:0px;padding:20px 0;text-align:center;">
              <!--[if mso | IE]><table role="presentation" border="0" cellpadding="0" cellspacing="0"><tr><td class="" style="vertical-align:top;width:600px;" ><![endif]-->
              <div class="mj-column-per-100 mj-outlook-group-fix" style="font-size:0px;text-align:left;direction:ltr;display:inline-block;vertical-align:top;width:100%;">
                <table border="0" cellpadding="0" cellspacing="0" role="presentation" style="vertical-align:top;" width="100%">
                  <tbody>
                    <tr>
                      <td align="left" style="font-size:0px;padding:10px 25px;word-break:break-word;">
                        <div style="font-family:Helvetica, Arial, sans-serif;font-size:16px;line-height:22px;text-align:left;color:#000000;">If you know how Stasher News works, copy the magic code below.</div>
                      </td>
                    </tr>
                    <tr>
                      <td align="left" style="font-size:0px;padding:10px 25px;word-break:break-word;">
                        <div style="font-family:Helvetica, Arial, sans-serif;font-size:16px;line-height:22px;text-align:left;color:#000000;">If you want to learn how Stasher News works, keep reading.</div>
                      </td>
                    </tr>
                  </tbody>
                </table>
              </div>
              <!--[if mso | IE]></td></tr></table><![endif]-->
            </td>
          </tr>
        </tbody>
      </table>
    </div>
    <!--[if mso | IE]></td></tr></table><table align="center" border="0" cellpadding="0" cellspacing="0" class="" style="width:600px;" width="600" bgcolor="${backgroundColor}" ><tr><td style="line-height:0px;font-size:0px;mso-line-height-rule:exactly;"><![endif]-->
    <div style="background:${backgroundColor};background-color:${backgroundColor};margin:0px auto;max-width:600px;">
      <table align="center" border="0" cellpadding="0" cellspacing="0" role="presentation" style="background:${backgroundColor};background-color:${backgroundColor};width:100%;">
        <tbody>
          <tr>
            <td style="direction:ltr;font-size:0px;padding:20px 0;text-align:center;">
              <!--[if mso | IE]><table role="presentation" border="0" cellpadding="0" cellspacing="0"><tr><td class="" style="vertical-align:top;width:600px;" ><![endif]-->
              <div class="mj-column-per-100 mj-outlook-group-fix" style="font-size:0px;text-align:left;direction:ltr;display:inline-block;vertical-align:top;width:100%;">
                <table border="0" cellpadding="0" cellspacing="0" role="presentation" style="vertical-align:top;" width="100%">
                  <tbody>
                    <tr>
                      <td align="center" style="font-size:0px;padding:10px 25px;word-break:break-word;">
                        <div style="font-family:Helvetica, Arial, sans-serif;font-size:18px;line-height:1;text-align:center;color:#000000;">login with <b>${escapedEmail}</b></div>
                      </td>
                    </tr>
                    <tr>
                      <td align="center" style="padding: 20px 0;">
                        <table border="0" cellspacing="0" cellpadding="0">
                          <tr>
                            <td align="center" style="padding: 10px 0px 0px 0px; font-size: 18px; font-family: Helvetica, Arial, sans-serif; color: ${textColor};">
                              copy this magic code
                            </td>
                            <tr><td height="10px"></td></tr>
                            <td align="center" style="padding: 10px 0px 0px 0px; font-size: 36px; font-family: Helvetica, Arial, sans-serif; color: ${textColor};">
                              <strong>${token}</strong>
                            </td>
                          </tr>
                        </table>
                      </td>
                    </tr>
                    <tr>
                      <td align="center" style="font-size:0px;padding:0px 20px;word-break:break-word;">
                        <div style="font-family:Arial, sans-serif;font-size:11px;line-height:22px;text-align:center;color:#55575d;">Expires in 5 minutes</div>
                      </td>
                    </tr>
                  </tbody>
                </table>
              </div>
              <!--[if mso | IE]></td></tr></table><![endif]-->
            </td>
          </tr>
        </tbody>
      </table>
    </div>
    <!--[if mso | IE]></td></tr></table><table align="center" border="0" cellpadding="0" cellspacing="0" class="" style="width:600px;" width="600" bgcolor="${mainBackgroundColor}" ><tr><td style="line-height:0px;font-size:0px;mso-line-height-rule:exactly;"><![endif]-->
    <div style="background:${mainBackgroundColor};background-color:${mainBackgroundColor};margin:0px auto;max-width:600px;">
      <table align="center" border="0" cellpadding="0" cellspacing="0" role="presentation" style="background:${mainBackgroundColor};background-color:${mainBackgroundColor};width:100%;">
        <tbody>
          <tr>
            <td style="direction:ltr;font-size:0px;padding:20px 0;text-align:center;">
              <!--[if mso | IE]><table role="presentation" border="0" cellpadding="0" cellspacing="0"><tr><td class="" style="vertical-align:top;width:600px;" ><![endif]-->
              <div class="mj-column-per-100 mj-outlook-group-fix" style="font-size:0px;text-align:left;direction:ltr;display:inline-block;vertical-align:top;width:100%;">
                <table border="0" cellpadding="0" cellspacing="0" role="presentation" style="vertical-align:top;" width="100%">
                  <tbody>
                    <tr>
                      <td align="left" style="font-size:0px;padding:10px 25px;word-break:break-word;">
                        <div style="font-family:Helvetica, Arial, sans-serif;font-size:14px;line-height:20px;text-align:left;color:#000000;">Stasher News is like Reddit or Hacker News, but it <b>pays you Monero</b>. Instead of giving posts or comments "upvotes," Stasher News users (aka stashers) send you Monero (XMR) as tips.</div>
                      </td>
                    </tr>
                    <tr>
                      <td align="left" style="font-size:0px;padding:10px 25px;word-break:break-word;">
                        <div style="font-family:Helvetica, Arial, sans-serif;font-size:14px;line-height:20px;text-align:left;color:#000000;">In fact, <a href="${topUrl}"><b>some stashers</b></a> have already stashed <b>XMR</b> just for posting and starting thoughtful conversations.</div>
                      </td>
                    </tr>
                    <tr>
                      <td align="left" style="font-size:0px;padding:10px 25px;word-break:break-word;">
                        <div style="font-family:Helvetica, Arial, sans-serif;font-size:14px;line-height:20px;text-align:left;color:#000000;">To start earning XMR, <a href="${postUrl}"><b><i>click here to make your first post</i></b></a>. You can share links, discussion questions, polls, or even bounties with other stashers. <a href="${guideUrl}">This guide</a> offers some useful tips and best practices for sharing content on Stasher News.</div>
                      </td>
                    </tr>
                    <tr>
                      <td align="left" style="font-size:0px;padding:10px 25px;word-break:break-word;">
                        <div style="font-family:Helvetica, Arial, sans-serif;font-size:14px;line-height:20px;text-align:left;color:#000000;">If you're not sure what to share, <a href="${dailyUrl}"><b><i>click here to introduce yourself to the community</i></b></a> with a comment on the daily discussion thread.</div>
                      </td>
                    </tr>
                    <tr>
                      <td align="left" style="font-size:0px;padding:10px 25px;word-break:break-word;">
                        <div style="font-family:Helvetica, Arial, sans-serif;font-size:14px;line-height:20px;text-align:left;color:#000000;">If you still have questions, <a href="${faqUrl}"><b><i>click here to learn more about Stasher News</i></b></a> by reading our FAQ.</div>
                      </td>
                    </tr>
                    <tr>
                      <td align="left" style="font-size:0px;padding:10px 25px;word-break:break-word;">
                        <div style="font-family:Helvetica, Arial, sans-serif;font-size:14px;line-height:20px;text-align:left;color:#000000;">If anything isn't clear, comment on the FAQ post and we'll answer your question.</div>
                      </td>
                    </tr>
                    <tr>
                      <td align="left" style="font-size:0px;padding:10px 25px;word-break:break-word;">
                        <div style="font-family:Helvetica, Arial, sans-serif;font-size:14px;line-height:20px;text-align:left;color:#000000;">${COPY.welcomeEmailGreeting}<br /> Stasher News</div>
                      </td>
                    </tr>
                  </tbody>
                </table>
              </div>
              <!--[if mso | IE]></td></tr></table><![endif]-->
            </td>
          </tr>
        </tbody>
      </table>
    </div>
    <!--[if mso | IE]></td></tr></table><table align="center" border="0" cellpadding="0" cellspacing="0" class="" style="width:600px;" width="600" bgcolor="${mainBackgroundColor}" ><tr><td style="line-height:0px;font-size:0px;mso-line-height-rule:exactly;"><![endif]-->
    <div style="background:${mainBackgroundColor};background-color:${mainBackgroundColor};margin:0px auto;max-width:600px;">
      <table align="center" border="0" cellpadding="0" cellspacing="0" role="presentation" style="background:${mainBackgroundColor};background-color:${mainBackgroundColor};width:100%;">
        <tbody>
          <tr>
            <td style="direction:ltr;font-size:0px;padding:0px 0px 20px 0px;text-align:center;">
              <!--[if mso | IE]><table role="presentation" border="0" cellpadding="0" cellspacing="0"><tr><td class="" style="vertical-align:top;width:600px;" ><![endif]-->
              <div class="mj-column-per-100 mj-outlook-group-fix" style="font-size:0px;text-align:left;direction:ltr;display:inline-block;vertical-align:top;width:100%;">
                <table border="0" cellpadding="0" cellspacing="0" role="presentation" style="vertical-align:top;" width="100%">
                  <tbody>
                    <tr>
                      <td align="center" style="font-size:0px;padding:0px 25px 0px 25px;word-break:break-word;">
                        <div style="font-family:Arial, sans-serif;font-size:14px;line-height:28px;text-align:center;color:#55575d;">${COPY.welcomeEmailPs}</div>
                      </td>
                    </tr>
                  </tbody>
                </table>
              </div>
              <!--[if mso | IE]></td></tr></table><![endif]-->
            </td>
          </tr>
        </tbody>
      </table>
    </div>
    <!--[if mso | IE]></td></tr></table><table align="center" border="0" cellpadding="0" cellspacing="0" class="" style="width:600px;" width="600" ><tr><td style="line-height:0px;font-size:0px;mso-line-height-rule:exactly;"><![endif]-->
    <div style="margin:0px auto;max-width:600px;">
      <table align="center" border="0" cellpadding="0" cellspacing="0" role="presentation" style="width:100%;">
        <tbody>
          <tr>
            <td style="direction:ltr;font-size:0px;padding:20px 0px 20px 0px;text-align:center;">
              <!--[if mso | IE]><table role="presentation" border="0" cellpadding="0" cellspacing="0"><tr><td class="" style="vertical-align:top;width:600px;" ><![endif]-->
              <div class="mj-column-per-100 mj-outlook-group-fix" style="font-size:0px;text-align:left;direction:ltr;display:inline-block;vertical-align:top;width:100%;">
                <table border="0" cellpadding="0" cellspacing="0" role="presentation" style="vertical-align:top;" width="100%">
                  <tbody>
                    <tr>
                      <td align="center" style="font-size:0px;padding:0px 20px;word-break:break-word;">
                        <div style="font-family:Arial, sans-serif;font-size:11px;line-height:22px;text-align:center;color:#55575d;">If you did not request this email you can safely ignore it.</div>
                      </td>
                    </tr>
                  </tbody>
                </table>
              </div>
              <!--[if mso | IE]></td></tr></table><![endif]-->
            </td>
          </tr>
        </tbody>
      </table>
    </div>
    <!--[if mso | IE]></td></tr></table><![endif]-->
  </div>
</body>

</html>
`
}

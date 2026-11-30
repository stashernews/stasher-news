import { getProviders } from 'next-auth/react'
import { getServerSession } from 'next-auth/next'
import { getAuthOptions } from './api/auth/[...nextauth]'
import Link from 'next/link'
import { StaticLayout } from '@/components/layout'
import Login from '@/components/login'
import { formatHost, isSafeRedirectPath, parseSafeHost } from '@/lib/safe-url'
import { COPY } from '@/lib/rebrand-copy'
import { multiAuthMiddleware, MULTI_AUTH_ANON, MULTI_AUTH_LIST, MULTI_AUTH_POINTER } from '@/lib/auth'
import { getDomainBranding } from '@/lib/domains'

export async function getServerSideProps ({ req, res, query: { callbackUrl, multiAuth = false, domain = null, error = null } }) {
  // the ?domain= query param carries the custom domain's host as-is (with its port in local dev);
  // canonicalDomain is the formatted host the client uses when redirecting through /api/auth/sync.
  const parsedDomain = domain ? parseSafeHost(domain) : null
  const branding = parsedDomain ? await getDomainBranding(parsedDomain.hostname) : null
  const canonicalDomain = branding ? formatHost(parsedDomain) : null
  const domainData = branding
    ? { subName: branding.subName, title: branding.title }
    : null

  // resolve the session the same way every other SSR page does (ssrApollo
  // applies multiAuthMiddleware before getServerSession). Reading the raw
  // session here lets /login|/signup disagree with auth-required pages when
  // multi-auth cookies are stale, which redirect-loops them (e.g. the
  // /signup <-> /referrals/day ping-pong)
  const sessionReq = await multiAuthMiddleware(req, res)
  let session = await getServerSession(sessionReq, res, getAuthOptions(sessionReq))

  // required to prevent infinite redirect loops if we switch to anon
  // but are on a page that would redirect us to /signup.
  // without this code, /signup would redirect us back to the callbackUrl.
  // also nullify session if a we come from a custom domain to force fresh auth
  if (req.cookies[MULTI_AUTH_POINTER] === MULTI_AUTH_ANON || domainData) {
    session = null
  }

  // prevent open redirects. See https://github.com/stackernews/stacker.news/issues/264
  // let undefined urls through without redirect ... otherwise this interferes with multiple auth linking
  // a leading '/' is not enough: URL parsers discard tab, LF and CR, so
  // '/<TAB>/evil.example' resolves to a foreign origin. Decide with the parser.
  // The app's own flows emit absolute same-origin callbacks (nav sign-up/login,
  // account switch, ssrApollo authRequired) — including on the onion mirror,
  // whose origin differs from NEXT_PUBLIC_URL — so the decoded target must be
  // same-origin to EITHER the configured origin or the visitor's request origin.
  // Validate the decoded value for open-redirect safety, but emit the path from
  // the raw callback so percent-encoding (encoded '&', an embedded redirectUri)
  // is preserved rather than reinterpreted as a query separator.
  const base = process.env.NEXT_PUBLIC_URL
  const configured = new URL(base)
  const protoHeader = req?.headers?.['x-forwarded-proto']
  const proto = typeof protoHeader === 'string' && protoHeader
    ? protoHeader.split(',')[0].trim()
    : configured.protocol.slice(0, -1)
  const requestOrigin = req?.headers?.host ? `${proto}://${req.headers.host}` : null
  const allowed = new Set([configured.origin, requestOrigin].filter(Boolean))

  let external = true
  if (typeof callbackUrl === 'string' && callbackUrl !== '') {
    try {
      const decoded = decodeURIComponent(callbackUrl)
      const parsedDecoded = new URL(decoded, base)
      const parsedRaw = new URL(callbackUrl, base)
      // Branch-specific origin checks so percent-encoding is preserved for a
      // normal relative/absolute callback while a fully encoded callback
      // (encodeURIComponent of a whole URL or path) still decodes to its
      // destination. The decoded origin must always be an allowed origin; the
      // raw parse's origin is only trusted when the raw value is already
      // relative or an allowed absolute URL.
      const rawIsRelative = callbackUrl.startsWith('/')
      const rawIsAllowedAbsolute = [...allowed].some(origin =>
        callbackUrl === origin ||
        callbackUrl.startsWith(origin + '/') ||
        callbackUrl.startsWith(origin + '?') ||
        callbackUrl.startsWith(origin + '#'))
      const decodedTarget = parsedDecoded.pathname + parsedDecoded.search + parsedDecoded.hash
      const rawTarget = parsedRaw.pathname + parsedRaw.search + parsedRaw.hash

      let target = null
      if (allowed.has(parsedDecoded.origin)) {
        if (rawIsRelative) {
          if (allowed.has(parsedRaw.origin)) target = rawTarget
        } else if (rawIsAllowedAbsolute) {
          if (allowed.has(parsedRaw.origin)) target = rawTarget
        } else {
          target = decodedTarget
        }
      }
      external = target === null || !isSafeRedirectPath(target)
      if (!external) callbackUrl = target
    } catch (err) {
      console.error('error decoding callback:', callbackUrl, err)
    }
  }

  if (external) {
    callbackUrl = '/'
  }

  if (session && callbackUrl && !multiAuth) {
    // in the case of auth linking we want to pass the error back to settings
    // in the case of multi auth, don't redirect if there is already a session
    if (error) {
      const url = new URL(callbackUrl, process.env.NEXT_PUBLIC_URL)
      url.searchParams.set('error', error)
      callbackUrl = url.pathname + url.search
    }

    return {
      redirect: {
        destination: callbackUrl,
        permanent: false
      }
    }
  }

  const providers = await getProviders()

  return {
    props: {
      providers,
      callbackUrl,
      error,
      multiAuth,
      canonicalDomain,
      domainData,
      ssrPublicCookies: {
        [MULTI_AUTH_POINTER]: req.cookies[MULTI_AUTH_POINTER] || null,
        [MULTI_AUTH_LIST]: req.cookies[MULTI_AUTH_LIST] || null
      }
    }
  }
}

function LoginFooter ({ callbackUrl, domain }) {
  const query = { ...(domain && { domain }), callbackUrl }

  return (
    <small className='fw-bold text-muted pt-4'>{COPY.loginPrompt} <Link href={{ pathname: '/signup', query }}>sign up</Link></small>
  )
}

function LoginHeader ({ domainData }) {
  return (
    <>
      <div className='stealth-login-wordmark w-100 text-start pb-2'>
        stasher news<span className='stealth-login-wordmark-dot'>.</span>
      </div>
      <h3 className='w-100 pb-2'>
        Log in {domainData && ` to ${domainData.title}`}
      </h3>
      <div className='fw-bold text-muted w-100 text-start pb-4 line-height-md'>{COPY.loginResumeLine}</div>
    </>
  )
}

function MultiAuthHeader () {
  return (
    <h3 className='w-100 pb-2'>
      Switch to existing account
    </h3>
  )
}

export default function LoginPage ({ multiAuth, ...props }) {
  const multiAuthBool = multiAuth === 'true'
  return (
    <StaticLayout footerLinks={false}>
      <Login
        Footer={multiAuthBool ? undefined : () => <LoginFooter callbackUrl={props.callbackUrl} domain={props.canonicalDomain} />}
        Header={multiAuthBool ? () => <MultiAuthHeader /> : () => <LoginHeader domainData={props.domainData} />}
        text='Log in'
        signin
        multiAuth={multiAuth}
        {...props}
      />
    </StaticLayout>
  )
}

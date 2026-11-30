import { getDomainMapping } from '@/lib/domains'
import { parseSafeHost } from '@/lib/safe-url'

// The jwt callback is the only place next-auth enforces a custom domain's
// binding. Raw getToken() consumers decrypt the JWE without running that
// callback, so they must apply the same checks themselves: the request host
// must be the token's domain, the Domain row must still be the one the token
// was minted against, it must still be ACTIVE (mapping present) and its
// tokenVersion must not have been revoked. A token without a domainName is a
// main-origin session and needs no domain check.
export async function domainBoundSession (token, req) {
  if (!token?.domainName) return token
  const currentDomain = parseSafeHost(req.headers?.host)?.hostname
  if (currentDomain !== token.domainName) return null
  const mapping = await getDomainMapping(token.domainName)
  if (!mapping) return null
  if (mapping.id !== token.domainId) return null
  if (mapping.tokenVersion !== token.tokenVersion) return null
  return token
}

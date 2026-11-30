import { USER_ID } from '@/lib/constants'
import { GqlAuthenticationError } from '@/lib/error'

// pay() uses USER_ID.anon as a stand-in for every signed-out caller. It is not
// an account anyone can sign into, so a principal naming it must never pass an
// ownership check.
// The id form is for the raw token consumers (next-auth's getToken and the
// custom-domain hand-off), which read a decrypted token and not a principal.
export function isAnonPlaceholderId (id) {
  return id != null && Number(id) === USER_ID.anon
}

export function isAnonPlaceholder (me) {
  return isAnonPlaceholderId(me?.id)
}

export function assertNotAnonPlaceholder (me) {
  if (isAnonPlaceholder(me)) throw new GqlAuthenticationError()
}

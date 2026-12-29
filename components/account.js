import { useRouter } from 'next/router'
import { USER } from '@/fragments/users'
import { useQuery } from '@apollo/client/react'
import { UserListRow } from '@/components/user-list'
import useCookie from '@/components/use-cookie'
import Link from 'next/link'
import AddIcon from '@/svgs/add-fill.svg'
import { cookieOptions, MULTI_AUTH_LIST, MULTI_AUTH_POINTER, parseMultiAuthListCookie } from '@/lib/auth'
import { useBranding } from '@/components/territory-branding'
import { useServiceWorker } from '@/components/serviceworker'
import { useState } from 'react'
import { clearNip46Session } from '@/lib/nostrConnect'

export const nextAccount = async () => {
  const { status } = await fetch('/api/next-account', { method: 'POST', credentials: 'include' })
  // if status is 302, this means the server was able to switch us to the next available account
  return status === 302
}

export default function SwitchAccountList () {
  const router = useRouter()
  const accounts = useAccounts()
  const [pointerCookie] = useCookie(MULTI_AUTH_POINTER)
  const { prepareAccountSwitch } = useServiceWorker()
  const [switchError, setSwitchError] = useState(null)

  return (
    <>
      <div className='my-2'>
        <div className='d-flex flex-column flex-wrap mt-2 mb-3'>
          <h4 className='text-muted'>Accounts</h4>
          {
            accounts.map((account) =>
              <AccountListRow
                key={account.id}
                account={account}
                selected={Number(pointerCookie) === account.id}
                showHat={false}
              />)
          }
        </div>
        <Link
          href={{
            pathname: '/login',
            query: { callbackUrl: window.location.origin + router.asPath, multiAuth: true }
          }}
          className='text-reset fw-bold'
          onClick={async event => {
            event.preventDefault()
            try {
              await prepareAccountSwitch()
              await router.push({ pathname: '/login', query: { callbackUrl: window.location.origin + router.asPath, multiAuth: true } })
            } catch {
              setSwitchError('Could not stop push notifications. Try again.')
            }
          }}
        >
          <AddIcon height={20} width={20} /> existing account
        </Link>
        {switchError && <span role='alert'>{switchError}</span>}
      </div>
    </>
  )
}

const AccountListRow = ({ account, selected, ...props }) => {
  const router = useRouter()
  const [, setPointerCookie] = useCookie(MULTI_AUTH_POINTER)
  const { prepareAccountSwitch } = useServiceWorker()
  const [switchError, setSwitchError] = useState(null)

  // fetch updated names and photo ids since they might have changed since we were issued the JWTs
  const { data, error } = useQuery(USER, { variables: { id: account.id } })
  if (error) console.error(`query for user ${account.id} failed:`, error)

  const name = data?.user?.name || account.name
  const photoId = data?.user?.photoId || account.photoId

  const onClick = async (e) => {
    // prevent navigation
    e.preventDefault()
    if (selected) return
    try {
      await prepareAccountSwitch()
    } catch {
      setSwitchError('Could not stop push notifications. Try switching accounts again.')
      return
    }

    // update pointer cookie
    clearNip46Session()
    const options = cookieOptions({ httpOnly: false })
    setPointerCookie(account.id, options)

    // reload whatever page we're on to avoid any bugs due to missing authorization etc.
    router.reload()
  }

  return (
    <div className='d-flex flex-row'>
      {switchError && <span role='alert'>{switchError}</span>}
      <UserListRow
        user={{ ...account, photoId, name }}
        className='d-flex align-items-center me-2'
        selected={selected}
        {...props}
        onNymClick={onClick}
      />
    </div>
  )
}

export const useIsLurker = () => {
  const accounts = useAccounts()
  const branding = useBranding()
  if (branding) return false

  return accounts.length === 0
}

export const useAccounts = () => {
  const [listCookie] = useCookie(MULTI_AUTH_LIST)
  return parseMultiAuthListCookie(listCookie)
}

// parked-account chooser for the /login page: lists resumable accounts so a
// logged-out user can resume one without re-authenticating. anon is not listed —
// it's the logged-out state, not a switchable account.
export function AccountChooser () {
  const accounts = useAccounts()
  const [pointerCookie] = useCookie(MULTI_AUTH_POINTER)
  if (accounts.length === 0) return null

  return (
    <div className='d-flex flex-column flex-wrap mb-3'>
      <h4 className='text-muted'>Your accounts</h4>
      {accounts.map(account => (
        <AccountListRow
          key={account.id}
          account={account}
          selected={Number(pointerCookie) === account.id}
          showHat={false}
        />
      ))}
    </div>
  )
}

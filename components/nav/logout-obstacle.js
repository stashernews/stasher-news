import { useState } from 'react'
import { useApolloClient } from '@apollo/client/react'
import { useRouter } from 'next/router'
import { COPY } from '@/lib/rebrand-copy'
import { useServiceWorker } from '@/components/serviceworker'
import useCookie from '@/components/use-cookie'
import { MULTI_AUTH_POINTER } from '@/lib/auth'
import { useAccounts } from '@/components/account'
import { ObstacleButtons } from '@/components/obstacle'
import { clearNip46Session } from '@/lib/nostrConnect'

export default function LogoutObstacle ({ onClose }) {
  const { prepareAccountSwitch, resumePushSubscription } = useServiceWorker()
  const client = useApolloClient()
  const router = useRouter()
  const [pointerCookie] = useCookie(MULTI_AUTH_POINTER)
  const accounts = useAccounts()
  const [error, setError] = useState(null)

  // other accounts parked in this browser stay signed in, so say so here
  const keepsOthers = accounts.some(({ id }) => Number(id) !== Number(pointerCookie))

  const handleLogout = async () => {
    // order is important because we need to be logged in to delete push subscription on server
    try {
      await prepareAccountSwitch()
    } catch {
      setError('Could not stop push notifications. Try logging out again.')
      return
    }

    // the server ends this account's session, so it cannot be resumed from
    // this browser without signing in again
    // Cancel observed queries before logout so a late response can't restore
    // the session cookie. In-flight mutations are not canceled by stop().
    client.stop()
    let response = null
    try {
      response = await fetch('/api/logout', { method: 'POST', credentials: 'include' })
    } catch {
      response = null
    }
    if (!response?.ok) {
      // still signed in, so push notifications are handed back
      resumePushSubscription()
      setError('Could not log out. Try again.')
      return
    }
    window.localStorage.removeItem('pushEnabled')
    clearNip46Session()
    onClose()
    // reload whatever page we're on to avoid any bugs
    router.reload()
  }

  return (
    <div className='text-center'>
      <h4 className='mb-3'>{COPY.logoutConfirm}</h4>
      {keepsOthers && <p className='text-muted'>{COPY.logoutKeepsAccounts}</p>}
      {error && <p role='alert'>{error}</p>}
      <ObstacleButtons
        onClose={onClose}
        onConfirm={handleLogout}
        confirmText='logout'
        confirmVariant='primary'
      />
    </div>
  )
}

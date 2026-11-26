import Alert from 'react-bootstrap/Alert'
import Link from 'next/link'
import { useEffect, useState } from 'react'
import { useRouter } from 'next/router'
import { useMe } from './me'
import styles from './announcement-banner.module.css'

const DISMISSED_KEY = 'turf-gift-banner-dismissed'
const SNOOZE_MS = 3 * 24 * 60 * 60 * 1000

// Shown to holders of a claimable turf gift. Dismissing snoozes it for three
// days on this browser.
export default function TurfGiftBanner () {
  const { me } = useMe()
  const router = useRouter()
  const [dismissedAt, setDismissedAt] = useState(null)

  useEffect(() => {
    try { setDismissedAt(Number(window.localStorage.getItem(DISMISSED_KEY)) || 0) } catch { setDismissedAt(0) }
  }, [])

  if (!me?.privates?.turfGiftClaimable || router.pathname === '/gift') return null
  if (dismissedAt === null || Date.now() - dismissedAt < SNOOZE_MS) return null

  return (
    <Alert
      className={`fw-bold mt-3 mb-0 ${styles.banner}`} role='status' dismissible
      onClose={() => {
        const now = Date.now()
        setDismissedAt(now)
        try { window.localStorage.setItem(DISMISSED_KEY, String(now)) } catch {}
      }}
    >
      You have a turf gift waiting. <Link href='/gift'>Claim it</Link>
    </Alert>
  )
}

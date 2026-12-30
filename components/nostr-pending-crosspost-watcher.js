import { useCallback, useEffect, useRef } from 'react'
import { gql } from '@apollo/client'
import { useApolloClient } from '@apollo/client/react'
import { useMe } from './me'
import { useSiteSettings } from './site-settings'
import { useToast } from './toast'
import { ITEM_FEE_POLL_MS } from '@/fragments/payIn'
import {
  PENDING_NOSTR_CROSSPOST_EVENT,
  getPendingCrosspost,
  readPendingCrossposts,
  removePendingCrosspost
} from '@/lib/pending-nostr-crosspost'
import { publishPreparedCrosspost } from './use-crossposter'

const PENDING_CROSSPOST_STATUS = gql`
  query PendingCrosspostStatus($id: ID!) {
    item(id: $id) {
      id
      feeStatus
      deletedAt
      noteId
      title
      text
      url
      subNames
      bountyPiconeros
      pollCost
      pollExpiresAt
      poll {
        options {
          option
        }
      }
      moneroWall {
        publiclyUnlocked
      }
    }
  }
`

export default function NostrPendingCrosspostWatcher () {
  const { me } = useMe()
  const siteSettings = useSiteSettings()
  const client = useApolloClient()
  const toaster = useToast()
  const timerRef = useRef(null)
  const sweepingRef = useRef(false)
  const needsResweepRef = useRef(false)

  const clearTimer = useCallback(() => {
    if (timerRef.current) {
      clearTimeout(timerRef.current)
      timerRef.current = null
    }
  }, [])

  const sweep = useCallback(async () => {
    if (typeof window === 'undefined' || !me?.id || !siteSettings?.nostrEnabled) return
    if (sweepingRef.current) {
      needsResweepRef.current = true
      return
    }

    const storage = window.localStorage
    const entries = readPendingCrossposts(storage, me.id)
    if (!entries.length) {
      clearTimer()
      return
    }

    sweepingRef.current = true
    let stillPending = false
    try {
      for (const entry of entries) {
        try {
          const { data } = await client.query({
            query: PENDING_CROSSPOST_STATUS,
            variables: { id: entry.itemId },
            fetchPolicy: 'no-cache'
          })
          const item = data?.item
          if (!item || item.deletedAt || item.noteId) {
            removePendingCrosspost(storage, entry.itemId)
            continue
          }
          if (item.feeStatus === 'PENDING_FEE') {
            stillPending = true
            continue
          }
          await publishPreparedCrosspost({ client, toaster, entry, storage, currentItem: item })
          if (getPendingCrosspost(storage, entry.itemId, me.id)) {
            stillPending = true
          }
        } catch {
          stillPending = true
        }
      }
    } finally {
      sweepingRef.current = false
      clearTimer()
      if (needsResweepRef.current) {
        needsResweepRef.current = false
        timerRef.current = setTimeout(() => { sweep() }, 0)
      } else if (stillPending && readPendingCrossposts(storage, me.id).length > 0) {
        timerRef.current = setTimeout(() => { sweep() }, ITEM_FEE_POLL_MS)
      }
    }
  }, [me?.id, siteSettings?.nostrEnabled, client, toaster, clearTimer])

  useEffect(() => {
    if (typeof window === 'undefined' || !me?.id || !siteSettings?.nostrEnabled) return
    sweep()

    const onChange = () => { sweep() }
    const onVisible = () => {
      if (document.visibilityState === 'visible') sweep()
    }
    window.addEventListener(PENDING_NOSTR_CROSSPOST_EVENT, onChange)
    window.addEventListener('storage', onChange)
    document.addEventListener('visibilitychange', onVisible)

    return () => {
      clearTimer()
      window.removeEventListener(PENDING_NOSTR_CROSSPOST_EVENT, onChange)
      window.removeEventListener('storage', onChange)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [me?.id, siteSettings?.nostrEnabled, sweep, clearTimer])

  return null
}

import { useCallback, useEffect, useRef } from 'react'
import { gql } from '@apollo/client'
import { useApolloClient } from '@apollo/client/react'
import { useMe } from './me'
import { useSiteSettings } from './site-settings'
import { useToast } from './toast'
import { ITEM_FEE_POLL_MS } from '@/fragments/payIn'
import {
  PENDING_NOSTR_CROSSPOST_EVENT,
  PENDING_NOSTR_CROSSPOST_KEY,
  getBrowserLocalStorage,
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
          id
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
  const generationRef = useRef(0)
  const activeRef = useRef(false)
  const sweepRef = useRef(null)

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

    const storage = getBrowserLocalStorage()
    if (!storage) {
      clearTimer()
      return
    }
    const entries = readPendingCrossposts(storage, me.id)
    if (!entries.length) {
      clearTimer()
      return
    }

    const runGen = generationRef.current
    sweepingRef.current = true
    let stillPending = false
    try {
      for (const entry of entries) {
        if (generationRef.current !== runGen) return
        try {
          const { data } = await client.query({
            query: PENDING_CROSSPOST_STATUS,
            variables: { id: entry.itemId },
            fetchPolicy: 'no-cache'
          })
          if (generationRef.current !== runGen) return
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
          if (generationRef.current !== runGen) return
          if (getPendingCrosspost(storage, entry.itemId, me.id)) {
            stillPending = true
          }
        } catch {
          if (generationRef.current !== runGen) return
          stillPending = true
        }
      }
    } finally {
      sweepingRef.current = false
      if (generationRef.current === runGen) {
        clearTimer()
        if (needsResweepRef.current) {
          needsResweepRef.current = false
          timerRef.current = setTimeout(() => { sweepRef.current?.() }, 0)
        } else if (stillPending && readPendingCrossposts(storage, me.id).length > 0) {
          timerRef.current = setTimeout(() => { sweepRef.current?.() }, ITEM_FEE_POLL_MS)
        }
      } else if (activeRef.current && needsResweepRef.current) {
        needsResweepRef.current = false
        clearTimer()
        timerRef.current = setTimeout(() => { sweepRef.current?.() }, 0)
      }
    }
  }, [me?.id, siteSettings?.nostrEnabled, client, toaster, clearTimer])

  sweepRef.current = sweep

  useEffect(() => {
    if (typeof window === 'undefined' || !me?.id || !siteSettings?.nostrEnabled) return
    activeRef.current = true
    generationRef.current += 1
    sweep()

    const onChange = () => { sweep() }
    const onStorage = (e) => {
      const localStorage = getBrowserLocalStorage()
      if (!localStorage) return
      if (e.storageArea && e.storageArea !== localStorage) return
      if (e.key && e.key !== PENDING_NOSTR_CROSSPOST_KEY) return
      sweep()
    }
    const onVisible = () => {
      if (document.visibilityState === 'visible') sweep()
    }
    window.addEventListener(PENDING_NOSTR_CROSSPOST_EVENT, onChange)
    window.addEventListener('storage', onStorage)
    document.addEventListener('visibilitychange', onVisible)

    return () => {
      activeRef.current = false
      generationRef.current += 1
      needsResweepRef.current = false
      clearTimer()
      window.removeEventListener(PENDING_NOSTR_CROSSPOST_EVENT, onChange)
      window.removeEventListener('storage', onStorage)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [me?.id, siteSettings?.nostrEnabled, sweep, clearTimer])

  return null
}

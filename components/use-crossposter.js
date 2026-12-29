import { useCallback, useMemo } from 'react'
import { gql } from '@apollo/client'
import { useApolloClient } from '@apollo/client/react'
import { nip19 } from 'nostr-tools'
import { Button } from 'react-bootstrap'
import { useToast } from './toast'
import { useMe } from './me'
import { useShowModal } from './modal'
import NostrSignerModal from './nostr-signer-modal'
import { DEFAULT_CROSSPOSTING_RELAYS } from '@/lib/nostr'
import {
  clearNip46Session,
  createClientFromNip46Session,
  loadNip46Session,
  publishEventToRelays,
  saveNip46Session
} from '@/lib/nostrConnect'
import {
  claimInFlightCrosspost,
  releaseInFlightCrosspost,
  removePendingCrosspost
} from '@/lib/pending-nostr-crosspost'
import { splitMoneroWallText, stripMoneroWallMarker } from '@/lib/monero-wall'
import { bountyPiconerosOf } from '@/lib/bounty'
import { piconerosToXmrDecimal } from '@/lib/format'
import { SETTINGS } from '@/fragments/users'
import { ITEM_FULL_FIELDS, POLL_FIELDS } from '@/fragments/items'

export const UPDATE_NOTE_ID = gql`
  mutation updateNoteId($id: ID!, $noteId: String!) {
    updateNoteId(id: $id, noteId: $noteId) {
      id
      noteId
    }
  }
`

const CROSSPOST_ITEM_QUERY = gql`
  ${ITEM_FULL_FIELDS}
  ${POLL_FIELDS}
  query CrosspostItem($id: ID!) {
    item(id: $id) {
      ...ItemFullFields
      ...PollFields
    }
  }
`

function siteBaseUrl () {
  return (process.env.NEXT_PUBLIC_URL || 'https://stasher.news').replace(/\/+$/, '')
}

function hashtagTagsForItem (item) {
  const tags = [['t', 'stashernews']]
  const seen = new Set(['stashernews'])
  for (const sub of item.subNames || []) {
    if (typeof sub !== 'string') continue
    const clean = sub.trim().toLowerCase().replace(/[^a-z0-9_]/g, '')
    if (clean && !seen.has(clean)) {
      seen.add(clean)
      tags.push(['t', clean])
    }
  }
  return tags
}

export function itemToContent (item, { includeTitle = true, baseUrl = siteBaseUrl() } = {}) {
  const isLockedWall = Boolean(item.moneroWall && !item.moneroWall.publiclyUnlocked)
  const rawBody = typeof item.text === 'string' ? item.text : ''
  const body = isLockedWall
    ? (splitMoneroWallText(rawBody).teaserText || '')
    : (stripMoneroWallMarker(rawBody) || '')

  let content = includeTitle && item.title ? item.title : ''
  if (item.url) {
    content += `\n${item.url}`
  }
  if (body.trim()) {
    content += `\n\n${body.trim()}`
  }

  const link = `${baseUrl}/items/${item.id}`
  content += isLockedWall
    ? `\n\nRead full post on Stasher News:\n${link}`
    : `\n\n${link}`

  return content.trim()
}

export function buildCrosspostEvent (item, { nowSeconds = Math.floor(Date.now() / 1000), baseUrl = siteBaseUrl() } = {}) {
  const hashtags = hashtagTagsForItem(item)
  const itemUrl = `${baseUrl}/items/${item.id}`

  if (Number(item.bountyPiconeros) > 0) {
    const xmrAmount = piconerosToXmrDecimal(bountyPiconerosOf(item.bountyPiconeros))
    return {
      created_at: nowSeconds,
      kind: 30402,
      content: itemToContent(item, { baseUrl }),
      tags: [
        ['d', String(item.id)],
        ['title', item.title],
        ['location', itemUrl],
        ['price', xmrAmount, 'XMR'],
        ['t', 'bounty'],
        ['published_at', String(nowSeconds)],
        ...hashtags
      ]
    }
  }

  if (item.pollCost || item.poll?.options?.length > 0) {
    const expiresAt = item.pollExpiresAt
      ? Math.floor(new Date(item.pollExpiresAt).getTime() / 1000)
      : nowSeconds + 86400
    return {
      created_at: nowSeconds,
      kind: 1,
      content: itemToContent(item, { baseUrl }),
      tags: [
        ['poll', 'single', String(expiresAt), item.title, ...(item.poll?.options || []).map(op => String(op?.option ?? ''))],
        ...hashtags
      ]
    }
  }

  if (item.url) {
    return {
      created_at: nowSeconds,
      kind: 1,
      content: itemToContent(item, { baseUrl }),
      tags: hashtags
    }
  }

  // Publish discussions as standard kind 1 notes so they appear in main Nostr
  // feeds (Primal Notes, Monostr, Damus) and are accepted by general relays.
  return {
    created_at: nowSeconds,
    kind: 1,
    content: itemToContent(item, { includeTitle: true, baseUrl }),
    tags: hashtags
  }
}

export function noteIdForEvent (signedEvent) {
  if (!signedEvent) return null
  if (signedEvent.kind !== 1) {
    const dTag = (signedEvent.tags || []).find(t => Array.isArray(t) && t[0] === 'd')?.[1] || ''
    return nip19.naddrEncode({
      kind: signedEvent.kind,
      pubkey: signedEvent.pubkey,
      identifier: dTag
    })
  }
  return nip19.noteEncode(signedEvent.id)
}

export async function publishPreparedCrosspost ({ client, toaster, entry, storage }) {
  if (!entry?.itemId || !entry?.signedEvent) return false
  if (!claimInFlightCrosspost(entry.itemId)) return false

  try {
    const relays = entry.relays?.length ? entry.relays : DEFAULT_CROSSPOSTING_RELAYS
    const noteId = entry.noteId || noteIdForEvent(entry.signedEvent)
    const { successfulRelays } = await publishEventToRelays(entry.signedEvent, relays)

    if (successfulRelays.length > 0 && noteId) {
      await client.mutate({
        mutation: UPDATE_NOTE_ID,
        variables: { id: entry.itemId, noteId }
      })
      if (storage) removePendingCrosspost(storage, entry.itemId)
      toaster?.success?.(`crossposted to nostr (${successfulRelays.length}/${relays.length} relays)`)
      return true
    }

    if (storage) removePendingCrosspost(storage, entry.itemId)
    toaster?.warning?.('crossposting failed: no relays accepted the note — you can retry from the post menu')
    return false
  } catch (e) {
    console.error(e)
    toaster?.warning?.(`crossposting failed: ${e?.message || 'unknown error'}`)
    return false
  } finally {
    releaseInFlightCrosspost(entry.itemId)
  }
}

export default function useCrossposter () {
  const toaster = useToast()
  const client = useApolloClient()
  const { me } = useMe()
  const showModal = useShowModal()

  const promptForRemoteSigner = useCallback(() => {
    return new Promise((resolve, reject) => {
      let connected = false
      showModal(
        onClose => (
          <NostrSignerModal
            onClose={onClose}
            onConnected={(signer) => {
              connected = true
              resolve(signer)
            }}
          />
        ),
        {
          persistOnNavigate: true,
          onClose: () => {
            if (!connected) reject(new Error('crosspost cancelled'))
          }
        }
      )
    })
  }, [showModal])

  const notifyAuthUrl = useCallback((url) => {
    toaster.warning(
      <>
        Please confirm signing on your remote signer{' '}
        <Button
          variant='link'
          className='p-0 align-baseline text-dark fw-bold'
          onClick={() => window.open(url, '_blank', 'noopener,noreferrer')}
        >
          open signer
        </Button>
      </>,
      { autohide: false }
    )
  }, [toaster])

  const signEvent = useCallback(async (eventTemplate) => {
    if (typeof window !== 'undefined' && window.nostr?.signEvent) {
      return await window.nostr.signEvent(eventTemplate)
    }

    const expectedPubkey = me?.optional?.nostrAuthPubkey || me?.privates?.nostrPubkey
    const cached = loadNip46Session(expectedPubkey)
    if (cached) {
      let cachedSigner = null
      try {
        cachedSigner = createClientFromNip46Session(cached, { onAuthUrl: notifyAuthUrl })
        const signed = await cachedSigner.signEvent(eventTemplate)
        saveNip46Session(cachedSigner.toSession(signed.pubkey))
        return signed
      } catch {
        clearNip46Session()
      } finally {
        cachedSigner?.close()
      }
    }

    let signer = null
    try {
      signer = await promptForRemoteSigner()
      signer.onAuthUrl = notifyAuthUrl
      const signed = await signer.signEvent(eventTemplate)
      saveNip46Session(signer.toSession(signed.pubkey))
      return signed
    } finally {
      signer?.close()
    }
  }, [me?.optional?.nostrAuthPubkey, me?.privates?.nostrPubkey, promptForRemoteSigner, notifyAuthUrl])

  const prepareCrosspost = useCallback(async (itemId) => {
    if (!itemId) throw new Error('missing item id')
    const { data: itemData } = await client.query({
      query: CROSSPOST_ITEM_QUERY,
      variables: { id: itemId },
      fetchPolicy: 'no-cache'
    })
    const item = itemData?.item
    if (!item) throw new Error('Could not load item to crosspost')

    let userRelays = []
    try {
      const { data: settingsData } = await client.query({
        query: SETTINGS,
        fetchPolicy: 'cache-first'
      })
      userRelays = settingsData?.settings?.privates?.nostrRelays || []
    } catch {}

    const relays = [...new Set([...DEFAULT_CROSSPOSTING_RELAYS, ...userRelays])]
    const eventTemplate = buildCrosspostEvent(item)
    const signedEvent = await signEvent(eventTemplate)
    const noteId = noteIdForEvent(signedEvent)

    return {
      itemId: String(itemId),
      userId: me?.id != null ? String(me.id) : '',
      signedEvent,
      relays,
      noteId
    }
  }, [client, signEvent, me?.id])

  const handleCrosspost = useCallback(async (itemId) => {
    if (!itemId) return
    try {
      const prepared = await prepareCrosspost(itemId)
      await publishPreparedCrosspost({ client, toaster, entry: prepared })
    } catch (e) {
      console.error(e)
      toaster.warning(`crossposting failed: ${e?.message || 'unknown error'}`)
    }
  }, [prepareCrosspost, client, toaster])

  return useMemo(() => {
    const fn = (itemId) => handleCrosspost(itemId)
    fn.prepare = prepareCrosspost
    fn.publishPrepared = (entry) => publishPreparedCrosspost({
      client,
      toaster,
      entry,
      storage: typeof window !== 'undefined' ? window.localStorage : undefined
    })
    return fn
  }, [handleCrosspost, prepareCrosspost, client, toaster])
}

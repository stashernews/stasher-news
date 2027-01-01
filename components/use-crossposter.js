import { useCallback, useMemo } from 'react'
import { gql } from '@apollo/client'
import { useApolloClient } from '@apollo/client/react'
import { nip19 } from 'nostr-tools'
import { Button } from 'react-bootstrap'
import { useToast } from './toast'
import { useMe } from './me'
import { useShowModal } from './modal'
import NostrSignerModal from './nostr-signer-modal'
import { DEFAULT_CROSSPOSTING_RELAYS, hexToBech32 } from '@/lib/nostr'
import {
  clearNip46Session,
  createClientFromNip46Session,
  loadNip46Session,
  publishEventToRelays,
  saveNip46Session
} from '@/lib/nostrConnect'
import {
  PENDING_NOSTR_LINK_MAX_ATTEMPTS,
  claimInFlightCrosspost,
  getBrowserLocalStorage,
  markPendingCrosspostPublished,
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

function sortedPollOptions (options = []) {
  return [...options].sort((a, b) => {
    const hasIdA = a?.id != null && a?.id !== ''
    const hasIdB = b?.id != null && b?.id !== ''
    if (hasIdA && hasIdB) {
      const idA = Number(a.id)
      const idB = Number(b.id)
      if (Number.isFinite(idA) && Number.isFinite(idB) && idA !== idB) {
        return idA - idB
      }
    }
    const optA = String(a?.option ?? '')
    const optB = String(b?.option ?? '')
    return optA < optB ? -1 : optA > optB ? 1 : 0
  })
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
        ['poll', 'single', String(expiresAt), item.title, ...sortedPollOptions(item.poll?.options).map(op => String(op?.option ?? ''))],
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

const HEX_64_RE = /^[0-9a-f]{64}$/

function formatShortNpub (pubkey) {
  const clean = typeof pubkey === 'string' ? pubkey.trim().toLowerCase() : ''
  if (!clean) return 'unknown'
  if (HEX_64_RE.test(clean)) {
    try {
      const npub = hexToBech32(clean, 'npub')
      return `${npub.slice(0, 12)}...${npub.slice(-6)}`
    } catch {}
  }
  return clean.length > 18 ? `${clean.slice(0, 12)}...${clean.slice(-6)}` : clean
}

export function hasImmediateCrosspostSigner (me) {
  if (typeof window === 'undefined') return false
  if (window.nostr?.signEvent) return true
  const expectedPubkey = me?.optional?.nostrAuthPubkey || me?.privates?.nostrPubkey
  return Boolean(loadNip46Session(expectedPubkey))
}

export function assertExpectedSignerPubkey (actualPubkey, expectedPubkey) {
  if (!expectedPubkey) return
  const expected = String(expectedPubkey).trim().toLowerCase()
  const actual = typeof actualPubkey === 'string' ? actualPubkey.trim().toLowerCase() : ''
  if (!actual || actual !== expected) {
    const err = new Error(
      `Wrong Nostr account active in signer (${formatShortNpub(actual)}). ` +
      `Switch your extension or remote signer to your linked account (${formatShortNpub(expected)}) and try again.`
    )
    err.code = 'NOSTR_PUBKEY_MISMATCH'
    throw err
  }
}

export function crosspostMatchesItem (signedEvent, item, options = {}) {
  if (!signedEvent || !item) return false
  const expected = buildCrosspostEvent(item, { ...options, nowSeconds: signedEvent.created_at })
  return signedEvent.kind === expected.kind &&
    signedEvent.content === expected.content &&
    JSON.stringify(signedEvent.tags || []) === JSON.stringify(expected.tags || [])
}

export async function publishPreparedCrosspost ({ client, toaster, entry, storage, currentItem, verifyContent = false }) {
  if (!entry?.itemId || !entry?.signedEvent) return false
  if (!claimInFlightCrosspost(entry.itemId)) return false

  try {
    const relays = entry.relays?.length ? entry.relays : DEFAULT_CROSSPOSTING_RELAYS
    const noteId = entry.noteId || noteIdForEvent(entry.signedEvent)

    if (entry.published) {
      if (currentItem && (currentItem.deletedAt || currentItem.noteId)) {
        if (storage) removePendingCrosspost(storage, entry.itemId)
        return Boolean(currentItem.noteId)
      }
      if (!noteId) {
        if (storage) removePendingCrosspost(storage, entry.itemId)
        return false
      }
      try {
        await client.mutate({
          mutation: UPDATE_NOTE_ID,
          variables: { id: entry.itemId, noteId }
        })
        if (storage) removePendingCrosspost(storage, entry.itemId)
        toaster?.success?.('crossposted to nostr')
        return true
      } catch (e) {
        console.error(e)
        const updated = storage ? markPendingCrosspostPublished(storage, entry.itemId, noteId) : null
        if (!updated || updated.linkAttempts >= PENDING_NOSTR_LINK_MAX_ATTEMPTS) {
          if (storage) removePendingCrosspost(storage, entry.itemId)
          toaster?.warning?.('crossposted to nostr, but could not link the note on stasher news')
        }
        return false
      }
    }

    if (currentItem !== undefined || verifyContent) {
      let latestItem = currentItem
      if (latestItem === undefined) {
        const { data: itemData } = await client.query({
          query: CROSSPOST_ITEM_QUERY,
          variables: { id: entry.itemId },
          fetchPolicy: 'no-cache'
        })
        latestItem = itemData?.item ?? null
      }
      if (!latestItem || latestItem.deletedAt || latestItem.noteId) {
        if (storage) removePendingCrosspost(storage, entry.itemId)
        return false
      }
      if (!crosspostMatchesItem(entry.signedEvent, latestItem)) {
        if (storage) removePendingCrosspost(storage, entry.itemId)
        toaster?.warning?.(
          'post was edited before confirmation — click "crosspost to nostr" in the post menu to publish the updated version',
          { persistOnNavigate: true }
        )
        return false
      }
    }

    const { successfulRelays } = await publishEventToRelays(entry.signedEvent, relays)

    if (successfulRelays.length > 0 && noteId) {
      const marked = storage ? markPendingCrosspostPublished(storage, entry.itemId, noteId) : null
      try {
        await client.mutate({
          mutation: UPDATE_NOTE_ID,
          variables: { id: entry.itemId, noteId }
        })
        if (storage) removePendingCrosspost(storage, entry.itemId)
        toaster?.success?.(`crossposted to nostr (${successfulRelays.length}/${relays.length} relays)`)
        return true
      } catch (e) {
        console.error(e)
        if (!marked || marked.linkAttempts >= PENDING_NOSTR_LINK_MAX_ATTEMPTS) {
          if (storage) removePendingCrosspost(storage, entry.itemId)
          toaster?.warning?.('crossposted to nostr, but could not link the note on stasher news')
        } else {
          toaster?.warning?.('crossposted to nostr — retrying link save...')
        }
        return false
      }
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
            onClose={() => onClose({ back: 1 })}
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
    const expectedPubkey = me?.optional?.nostrAuthPubkey || me?.privates?.nostrPubkey

    if (typeof window !== 'undefined' && window.nostr?.signEvent) {
      if (typeof window.nostr.getPublicKey === 'function') {
        const activePubkey = await window.nostr.getPublicKey()
        assertExpectedSignerPubkey(activePubkey, expectedPubkey)
      }
      const signed = await window.nostr.signEvent(eventTemplate)
      assertExpectedSignerPubkey(signed?.pubkey, expectedPubkey)
      return signed
    }

    const cached = loadNip46Session(expectedPubkey)
    if (cached) {
      let cachedSigner = null
      try {
        cachedSigner = createClientFromNip46Session(cached, { onAuthUrl: notifyAuthUrl })
        const signed = await cachedSigner.signEvent(eventTemplate)
        assertExpectedSignerPubkey(signed?.pubkey, expectedPubkey)
        saveNip46Session(cachedSigner.toSession(signed.pubkey))
        return signed
      } catch (err) {
        clearNip46Session()
        if (err?.code === 'NOSTR_PUBKEY_MISMATCH') throw err
      } finally {
        cachedSigner?.close()
      }
    }

    let signer = null
    try {
      signer = await promptForRemoteSigner()
      signer.onAuthUrl = notifyAuthUrl
      const signed = await signer.signEvent(eventTemplate)
      assertExpectedSignerPubkey(signed?.pubkey, expectedPubkey)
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
    if (item.noteId) return null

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
      if (!prepared) {
        toaster.success('already linked to nostr')
        return
      }
      await publishPreparedCrosspost({ client, toaster, entry: prepared })
    } catch (e) {
      console.error(e)
      toaster.warning(`crossposting failed: ${e?.message || 'unknown error'}`)
    }
  }, [prepareCrosspost, client, toaster])

  return useMemo(() => {
    const fn = (itemId) => handleCrosspost(itemId)
    fn.prepare = prepareCrosspost
    fn.publishPrepared = (entry, opts = {}) => publishPreparedCrosspost({
      client,
      toaster,
      entry,
      storage: getBrowserLocalStorage() ?? undefined,
      ...opts
    })
    return fn
  }, [handleCrosspost, prepareCrosspost, client, toaster])
}

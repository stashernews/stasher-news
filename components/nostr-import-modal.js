import { useEffect, useRef, useState } from 'react'
import { gql } from '@apollo/client'
import { useApolloClient, useMutation, useQuery } from '@apollo/client/react'
import Button from 'react-bootstrap/Button'
import FormCheck from 'react-bootstrap/FormCheck'
import FormControl from 'react-bootstrap/FormControl'
import Image from 'react-bootstrap/Image'
import InputGroup from 'react-bootstrap/InputGroup'
import Moon from '@/svgs/moon-fill.svg'
import { useMe } from './me'
import { useToast } from './toast'
import { ME, NAME_QUERY, SETTINGS } from '@/fragments/users'
import useDebounceCallback from './use-debounce-callback'

export const MY_NOSTR_PROFILE = gql`
  query MyNostrProfile {
    myNostrProfile {
      pubkey
      name
      displayName
      suggestedName
      suggestedNameAvailable
      about
      pictureUrl
      picturePreviewDataUrl
      nip05
      relays
    }
  }
`

export const IMPORT_NOSTR_PROFILE = gql`
  mutation importNostrProfile($input: NostrImportInput!) {
    importNostrProfile(input: $input) {
      user {
        id
        name
        bioId
        photoId
      }
      avatarImported
      bioImported
      nip05Claimed
      warnings
    }
  }
`

export default function NostrImportModal ({ onClose, isSync = false }) {
  const { me } = useMe()
  const toaster = useToast()
  const { data, loading, error, refetch } = useQuery(MY_NOSTR_PROFILE, {
    fetchPolicy: 'network-only'
  })
  const { data: settingsData, loading: settingsLoading } = useQuery(SETTINGS, {
    fetchPolicy: 'cache-first'
  })
  const [importNostrProfile, { loading: saving }] = useMutation(IMPORT_NOSTR_PROFILE, {
    refetchQueries: [{ query: ME }, { query: SETTINGS }],
    awaitRefetchQueries: true
  })

  const profile = data?.myNostrProfile
  const existingSettings = settingsData?.settings?.privates
  const hasProfileMetadata = Boolean(
    profile && (
      profile.name ||
      profile.displayName ||
      profile.about ||
      profile.pictureUrl ||
      (profile.relays && profile.relays.length > 0)
    )
  )
  const [initialized, setInitialized] = useState(false)
  const [useName, setUseName] = useState(false)
  const [nameValue, setNameValue] = useState('')
  const [nameAvailable, setNameAvailable] = useState(null)
  const [importAvatar, setImportAvatar] = useState(false)
  const [importBio, setImportBio] = useState(false)
  const [importRelays, setImportRelays] = useState(false)
  const [showProfileLink, setShowProfileLink] = useState(true)
  const [claimNip05, setClaimNip05] = useState(true)
  const nameCheckSeqRef = useRef(0)

  const client = useApolloClient()

  const debouncedCheckName = useDebounceCallback(async (candidate) => {
    const seq = ++nameCheckSeqRef.current
    const trimmed = (candidate || '').trim()
    if (!trimmed || !/^[\w_]{1,32}$/.test(trimmed)) {
      if (seq === nameCheckSeqRef.current) setNameAvailable(false)
      return
    }
    if (trimmed.toLowerCase() === me?.name?.toLowerCase()) {
      if (seq === nameCheckSeqRef.current) setNameAvailable(true)
      return
    }
    try {
      const { data: res } = await client.query({
        query: NAME_QUERY,
        variables: { name: trimmed },
        fetchPolicy: 'network-only'
      })
      if (seq === nameCheckSeqRef.current) {
        setNameAvailable(Boolean(res?.nameAvailable))
      }
    } catch {
      if (seq === nameCheckSeqRef.current) setNameAvailable(null)
    }
  }, 400, [client, me?.name])

  useEffect(() => {
    if (loading || settingsLoading || initialized) return
    const authPubkey = settingsData?.settings?.optional?.nostrAuthPubkey || me?.optional?.nostrAuthPubkey || null
    const existingNip05Key = existingSettings?.nostrPubkey || me?.privates?.nostrPubkey || null
    const hasDifferentNip05Key = Boolean(
      existingNip05Key && authPubkey && existingNip05Key.toLowerCase() !== authPubkey.toLowerCase()
    )
    const hasExistingRelays = Boolean(existingSettings?.nostrRelays?.length)
    const defaultShowLink = isSync && existingSettings ? !existingSettings.hideNostr : true
    const defaultClaimNip05 = Boolean(authPubkey && !hasDifferentNip05Key)

    if (profile) {
      const suggested = profile.suggestedName || ''
      const differs = suggested && suggested.toLowerCase() !== me?.name?.toLowerCase()
      setNameValue(suggested || me?.name || '')
      setNameAvailable(differs ? profile.suggestedNameAvailable : true)
      setUseName(Boolean(differs && profile.suggestedNameAvailable))
      setImportAvatar(Boolean(profile.pictureUrl))
      setImportBio(Boolean(profile.about && !me?.bioId))
      setImportRelays(Boolean(!isSync && !hasExistingRelays && profile.relays?.length))
      setShowProfileLink(defaultShowLink)
      setClaimNip05(defaultClaimNip05)
      setInitialized(true)
    } else if (!error) {
      setNameValue(me?.name || '')
      setImportRelays(false)
      setShowProfileLink(defaultShowLink)
      setClaimNip05(defaultClaimNip05)
      setInitialized(true)
    }
  }, [loading, settingsLoading, initialized, profile, error, me, isSync, existingSettings, settingsData])

  const effectiveHandle = (useName && nameValue.trim()) ? nameValue.trim() : (me?.name || 'you')
  const canClaimNip05 = Boolean(me?.privates?.authMethods?.nostr || me?.optional?.nostrAuthPubkey)

  const handleSubmit = async () => {
    const input = {
      showProfileLink,
      claimNip05: canClaimNip05 ? claimNip05 : false,
      ...(importRelays && profile?.relays?.length ? { relays: profile.relays } : {})
    }
    if (useName && nameValue.trim() && nameValue.trim().toLowerCase() !== me?.name?.toLowerCase()) {
      input.name = nameValue.trim()
    }
    if (importAvatar && profile?.pictureUrl) {
      input.importAvatar = true
    }
    if (importBio && profile?.about) {
      input.bio = profile.about
    }

    try {
      const { data: res } = await importNostrProfile({ variables: { input } })
      const warnings = res?.importNostrProfile?.warnings || []
      if (warnings.length) {
        toaster.warning(`Imported Nostr settings. ${warnings.join(' ')}`)
      } else {
        toaster.success('Imported Nostr profile settings')
      }
      onClose?.()
    } catch (err) {
      toaster.danger(err?.message || 'Could not import Nostr profile')
    }
  }

  const isLoading = loading || (!initialized && settingsLoading)

  return (
    <div className='p-1'>
      <h4 className='mb-3'>Import from Nostr</h4>

      {isLoading && (
        <div className='d-flex align-items-center gap-2 text-muted py-4'>
          <Moon className='spin fill-grey flex-shrink-0' width='24' height='24' />
          <span>Looking up your Nostr profile on relays...</span>
        </div>
      )}

      {!isLoading && error && (
        <div className='py-3'>
          <div className='text-danger small mb-2'>Could not load your Nostr profile from relays.</div>
          <Button size='sm' variant='outline-primary' onClick={() => { setInitialized(false); refetch() }}>
            retry
          </Button>
        </div>
      )}

      {!isLoading && !error && (
        <>
          {!hasProfileMetadata && (
            <div className='text-muted small mb-3'>
              No Nostr profile metadata was found on the default relays yet. You can still choose your profile link and handle settings below.
            </div>
          )}

          {profile?.picturePreviewDataUrl && (
            <div className='d-flex align-items-center gap-3 mb-3'>
              <Image
                src={profile.picturePreviewDataUrl}
                width={64}
                height={64}
                roundedCircle
                alt='Nostr profile preview'
              />
              <div className='small text-muted'>
                {profile.displayName || profile.name || `${profile.pubkey.slice(0, 10)}...`}
              </div>
            </div>
          )}

          {profile?.suggestedName && (
            <div className='mb-3'>
              <FormCheck
                id='nostr-import-name'
                type='checkbox'
                label='Use my Nostr username'
                checked={useName}
                onChange={e => setUseName(e.target.checked)}
              />
              {useName && (
                <div className='mt-2'>
                  <InputGroup size='sm'>
                    <InputGroup.Text>@</InputGroup.Text>
                    <FormControl
                      value={nameValue}
                      maxLength={32}
                      onChange={e => {
                        setNameValue(e.target.value)
                        setNameAvailable(null)
                        debouncedCheckName(e.target.value)
                      }}
                    />
                  </InputGroup>
                  {nameAvailable === true && <div className='small text-success mt-1'>available</div>}
                  {nameAvailable === false && <div className='small text-danger mt-1'>unavailable or invalid (letters, numbers, _)</div>}
                </div>
              )}
            </div>
          )}

          {profile?.pictureUrl && (
            <FormCheck
              id='nostr-import-avatar'
              className='mb-3'
              type='checkbox'
              label='Import my Nostr profile picture'
              checked={importAvatar}
              onChange={e => setImportAvatar(e.target.checked)}
            />
          )}

          {profile?.about && (
            <div className='mb-3'>
              <FormCheck
                id='nostr-import-bio'
                type='checkbox'
                label={me?.bioId ? 'Replace my Stasher bio with my Nostr bio' : 'Import my Nostr bio'}
                checked={importBio}
                onChange={e => setImportBio(e.target.checked)}
              />
              <div className='small text-muted border rounded p-2 mt-1' style={{ maxHeight: '90px', overflowY: 'auto', whiteSpace: 'pre-wrap' }}>
                {profile.about}
              </div>
            </div>
          )}

          {profile?.relays?.length > 0 && (
            <FormCheck
              id='nostr-import-relays'
              className='mb-3'
              type='checkbox'
              label={existingSettings?.nostrRelays?.length
                ? `Replace my saved Nostr relays with ${profile.relays.length} relay${profile.relays.length === 1 ? '' : 's'} from my Nostr profile`
                : `Import ${profile.relays.length} relay${profile.relays.length === 1 ? '' : 's'} from my Nostr profile`}
              checked={importRelays}
              onChange={e => setImportRelays(e.target.checked)}
            />
          )}

          <FormCheck
            id='nostr-import-show-link'
            className='mb-3'
            type='checkbox'
            label='Show my Nostr profile link on my Stasher profile'
            checked={showProfileLink}
            onChange={e => setShowProfileLink(e.target.checked)}
          />

          {canClaimNip05 && (
            <FormCheck
              id='nostr-import-nip05'
              className='mb-3'
              type='checkbox'
              label={`Claim ${effectiveHandle}@stasher.news as my verified Nostr handle`}
              checked={claimNip05}
              onChange={e => setClaimNip05(e.target.checked)}
            />
          )}

          <div className='d-flex justify-content-end gap-2 mt-4'>
            <Button variant='grey-medium' onClick={onClose} disabled={saving}>
              skip for now
            </Button>
            <Button
              variant='primary'
              onClick={handleSubmit}
              disabled={saving || (useName && nameAvailable === false)}
            >
              {saving ? 'importing...' : 'import selected'}
            </Button>
          </div>
        </>
      )}
    </div>
  )
}

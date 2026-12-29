import { useEffect, useRef } from 'react'
import * as cookie from 'cookie'
import { useMe } from './me'
import { useSiteSettings } from './site-settings'
import { useShowModal } from './modal'
import { cookieOptions } from '@/lib/auth'
import NostrImportModal from './nostr-import-modal'

export default function NostrImportPrompt () {
  const { me } = useMe()
  const siteSettings = useSiteSettings()
  const showModal = useShowModal()
  const shownForUserRef = useRef(null)

  useEffect(() => {
    if (typeof document === 'undefined' || !me?.id || !siteSettings?.nostrEnabled) return
    if (shownForUserRef.current === String(me.id)) return

    const cookies = cookie.parse(document.cookie || '')
    const marker = cookies.nostr_import
    if (!marker || marker !== String(me.id)) return

    shownForUserRef.current = String(me.id)
    document.cookie = cookie.serialize('nostr_import', '', cookieOptions({ httpOnly: false, maxAge: 0 }))
    showModal(onClose => <NostrImportModal onClose={onClose} />, { persistOnNavigate: true })
  }, [me?.id, siteSettings?.nostrEnabled, showModal])

  return null
}

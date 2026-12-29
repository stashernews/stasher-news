import { useFormikContext } from 'formik'
import { Checkbox } from '@/components/form'
import { useMe } from './me'
import { useSiteSettings } from './site-settings'

export default function NostrCrosspostField ({ item }) {
  const { me } = useMe()
  const siteSettings = useSiteSettings()
  const formik = useFormikContext()

  const hasLinkedNostr = Boolean(
    me?.privates?.authMethods?.nostr || me?.privates?.nostrPubkey
  )
  if (!me || !siteSettings?.nostrEnabled || !hasLinkedNostr || item || formik?.values?.importedNoteId) {
    return null
  }

  return (
    <div className='d-flex justify-content-end mt-2'>
      <Checkbox
        label='crosspost to nostr'
        name='crosspost'
        groupClassName='mb-0'
      />
    </div>
  )
}

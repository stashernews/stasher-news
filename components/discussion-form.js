import { Form, Input, SNInput } from '@/components/form'
import { discussionSchema } from '@/lib/validate'
import { MAX_TITLE_LENGTH, AMA_TURF } from '@/lib/constants'
import { ItemButtonBar } from './post'
import { UPSERT_DISCUSSION } from '@/fragments/payIn'
import { usePostFormShared } from './use-post-form-shared'
import AdvPostForm from './adv-post-form'
import MoneroWallFields, { moneroWallInitialValues } from './monero-wall-form-fields'
import DraftsMenu from './drafts-menu'
import PageLoading from './page-loading'
import { useRouter } from 'next/router'
import { AmaPostNotice } from './ama'
import NostrCrosspostField from './nostr-crosspost-field'
import { ImportedNostrNoteChip } from './nostr-note-import'

export function DiscussionForm ({
  item, subs, EditInfo, titleLabel = 'title',
  textLabel = 'text',
  handleSubmit, children
}) {
  const router = useRouter()
  // opened from an AMA host's invite: this post becomes the AMA's thread
  const amaId = !item && router.query.amaId ? Number(router.query.amaId) : null
  const { initial, onSubmit, storageKeyPrefix, schema, draftReady } = usePostFormShared({
    item,
    subs,
    mutation: UPSERT_DISCUSSION,
    storageKeyPrefix: 'discussion',
    schemaFn: discussionSchema,
    // draft-aware: a saved draft's wall amounts prefill the wall fields
    extraInitialValues: ({ draft }) => ({
      ...moneroWallInitialValues(item, draft),
      ...(amaId ? { amaId, subNames: [AMA_TURF] } : {})
    })
  })

  // ?draft prefill: Formik initialValues are one-shot, so don't mount the form
  // until the draft query resolved (after all hooks)
  if (!draftReady) return <PageLoading />

  return (
    <Form
      initial={initial}
      schema={schema}
      onSubmit={handleSubmit || onSubmit}
      storageKeyPrefix={storageKeyPrefix}
    >
      {!item && !amaId && <div className='d-flex justify-content-end mb-2'><DraftsMenu type='DISCUSSION' /></div>}
      {children}
      {amaId && <AmaPostNotice amaId={amaId} />}
      {!item && <ImportedNostrNoteChip />}
      <Input
        label={titleLabel}
        name='title'
        required
        autoFocus
        clear
        maxLength={MAX_TITLE_LENGTH}
      />
      <SNInput
        topLevel
        label={<>{textLabel} <small className='text-muted ms-2'>optional</small></>}
        name='text'
        minRows={6}
        hint={<>{EditInfo}</>}
      />
      {/* AMA posts can't have a Monero wall, the only option here */}
      {!amaId && !item?.ama &&
        <AdvPostForm>
          <MoneroWallFields item={item} />
        </AdvPostForm>}
      {/* an official AMA's thread can't be deleted */}
      <ItemButtonBar itemId={item?.id} canDelete={!item?.ama} />
      <NostrCrosspostField item={item} />
    </Form>
  )
}

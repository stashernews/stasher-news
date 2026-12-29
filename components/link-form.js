import { useEffect, useRef, useState } from 'react'
import { isAbortError } from '@/lib/error'
import { Form, Input, SNInput } from '@/components/form'
import { useRouter } from 'next/router'
import { useFormikContext } from 'formik'
import { gql } from '@apollo/client'
import { useQuery } from '@apollo/client/react'
import AdvPostForm from './adv-post-form'
import { ITEM_FIELDS, QUOTED_ITEM_FIELDS } from '@/fragments/items'
import { canQuote } from '@/lib/item'
import Item from './item'
import AccordianItem from './accordian-item'
import { linkSchema } from '@/lib/validate'
import Moon from '@/svgs/moon-fill.svg'
import { MAX_TITLE_LENGTH } from '@/lib/constants'
import { ItemButtonBar } from './post'
import { UPSERT_LINK } from '@/fragments/payIn'
import { usePostFormShared } from './use-post-form-shared'
import useDebounceCallback from './use-debounce-callback'
import { ensureProtocol, parseQuoteUrl, quoteUrl } from '@/lib/url'
import QuoteCard from './quote-card'
import MoneroWallFields, { moneroWallInitialValues } from './monero-wall-form-fields'
import DraftsMenu from './drafts-menu'
import PageLoading from './page-loading'
import { useSiteSettings } from './site-settings'
import NostrCrosspostField from './nostr-crosspost-field'
import { ImportedNostrNoteChip } from './nostr-note-import'

const QUOTED_ITEM = gql`
  ${QUOTED_ITEM_FIELDS}
  query QuotedItem($id: ID!) {
    item(id: $id) {
      ...QuotedItemFields
      feeStatus
      status
      bountyStatus
      bountyPiconeros
      payIn { id payInState }
    }
  }`

const PAGE_TITLE_AND_UNSHORTED = gql`
  query PageTitleAndUnshorted($url: String!) {
    pageTitleAndUnshorted(url: $url) {
      title
      unshorted
    }
  }`

const DUPES = gql`
  ${ITEM_FIELDS}
  query Dupes($url: String!) {
    dupes(url: $url) {
      ...ItemFields
    }
  }`

const EARLIER_QUOTES = gql`
  ${ITEM_FIELDS}
  query EarlierQuotes($id: ID!, $limit: Limit!) {
    quotes(id: $id, limit: $limit) {
      cursor
      items { ...ItemFields }
    }
  }`

const LOOKUP_DEBOUNCE_MS = 500
const DUPES_DEBOUNCE_MS = 500

function getMeaningfulUrl (value) {
  try {
    const normalized = ensureProtocol(value)
    const url = new URL(normalized)
    return url.hostname.includes('.') || url.hostname === 'localhost' ? normalized : null
  } catch {
    return null
  }
}

export function LinkForm ({ item, subs, EditInfo, children }) {
  const router = useRouter()
  // if Web Share Target API was used
  const shareUrl = router.query.draft ? undefined : router.query.url

  const { initial, onSubmit, client, storageKeyPrefix, schema, draftReady } = usePostFormShared({
    item,
    subs,
    mutation: UPSERT_LINK,
    schemaFn: linkSchema,
    storageKeyPrefix: 'link',
    // draft-aware wall fields; url stays here (not in the shared hook) because
    // the Web Share Target ?url= param is link-specific
    extraInitialValues: ({ draft }) => ({
      url: item?.url ?? (draft ? draft.url ?? '' : shareUrl ?? ''),
      ...moneroWallInitialValues(item, draft)
    })
  })

  if (!draftReady) return <PageLoading />

  return (
    <Form
      initial={initial}
      schema={schema}
      onSubmit={onSubmit}
      storageKeyPrefix={storageKeyPrefix}
    >
      <LinkFormFields item={item} client={client} shareUrl={shareUrl} storageKeyPrefix={storageKeyPrefix} EditInfo={EditInfo}>
        {children}
      </LinkFormFields>
    </Form>
  )
}

function LinkFormFields ({ item, client, shareUrl, storageKeyPrefix, EditInfo, children }) {
  const { values, setFieldValue } = useFormikContext()
  const onionHost = useSiteSettings()?.onionHost
  const meaningfulUrl = getMeaningfulUrl(values.url)
  const parsedQuoteId = parseQuoteUrl(meaningfulUrl, { onionHost })
  const quoteId = item && item.url === values.url && item.url !== quoteUrl(parsedQuoteId) ? null : parsedQuoteId
  const { data: quotedData, loading: quotedLoading } = useQuery(QUOTED_ITEM, {
    variables: { id: quoteId },
    skip: !quoteId
  })
  const quotedItem = Number(quotedData?.item?.id) === quoteId ? quotedData.item : null
  const quotable = quotedItem && (item?.url === quoteUrl(quoteId) || canQuote(quotedItem))

  const { data: quotesData, loading: quotesLoading } = useQuery(EARLIER_QUOTES, {
    variables: { id: quoteId, limit: 3 },
    skip: !!item || !quoteId
  })
  const [dupeUrl, setDupeUrl] = useState()
  useEffect(() => {
    if (item || quoteId || !meaningfulUrl) return
    const timer = setTimeout(() => setDupeUrl(meaningfulUrl), DUPES_DEBOUNCE_MS)
    return () => clearTimeout(timer)
  }, [item, quoteId, meaningfulUrl])
  const checkDupes = !item && !quoteId && !!dupeUrl && dupeUrl === meaningfulUrl
  const { data: dupesData, loading: dupesLoading } = useQuery(DUPES, {
    variables: { url: dupeUrl },
    skip: !checkDupes
  })
  const earlierPosts = quoteId ? quotesData?.quotes?.items : checkDupes ? dupesData?.dupes : undefined

  const latest = useRef(null)
  latest.current = { ...values, onionHost }
  const requestRef = useRef(null)
  const autoTitle = useRef()
  const [loadingRequest, setLoadingRequest] = useState(null)
  useEffect(() => () => { requestRef.current = null }, [])

  const lookup = useDebounceCallback(async request => {
    const isCurrent = () => requestRef.current === request &&
      latest.current.url === request.value &&
      !parseQuoteUrl(request.url, { onionHost: latest.current.onionHost })
    if (!isCurrent()) return
    setLoadingRequest(request)
    try {
      const { data } = await client.query({
        query: PAGE_TITLE_AND_UNSHORTED,
        variables: { url: request.url }
      })
      if (!isCurrent()) return

      const { title, unshorted } = data?.pageTitleAndUnshorted ?? {}
      const destination = getMeaningfulUrl(unshorted)
      if (destination && destination !== request.url) {
        setFieldValue('url', destination)
        if (storageKeyPrefix) window.localStorage.setItem(`${storageKeyPrefix}-url`, destination)
      }
      // The short link itself may resolve to a quote. Leave its headline to the author.
      if (title && !parseQuoteUrl(destination, { onionHost: latest.current.onionHost }) &&
          (!latest.current.title.trim() || latest.current.title === autoTitle.current)) {
        autoTitle.current = title
        setFieldValue('title', title)
        if (storageKeyPrefix) window.localStorage.setItem(`${storageKeyPrefix}-title`, title)
      }
    } catch (err) {
      if (!isAbortError(err)) console.error(err)
    } finally {
      if (requestRef.current === request) setLoadingRequest(null)
    }
  }, LOOKUP_DEBOUNCE_MS, [client, setFieldValue, storageKeyPrefix])

  function onUrlChange (formik, e) {
    const value = e.target.value
    latest.current = { ...latest.current, url: value }
    requestRef.current = null
    lookup.cancel()

    const url = getMeaningfulUrl(value)
    if (item || !url || parseQuoteUrl(url, { onionHost })) return
    const title = formik.values.title
    const draftTitle = storageKeyPrefix && window.localStorage.getItem(`${storageKeyPrefix}-title`)
    if ((title.trim() && title !== autoTitle.current) || (draftTitle?.trim() && draftTitle !== autoTitle.current)) return
    const request = { value, url }
    requestRef.current = request
    lookup(request)
  }

  const pageTitleLoading = !quoteId && loadingRequest != null &&
    requestRef.current === loadingRequest && values.url === loadingRequest.value
  const postDisabled = !item && (pageTitleLoading || (quoteId ? quotesLoading : checkDupes && dupesLoading))

  return (
    <>
      {!item && <div className='d-flex justify-content-end mb-2'><DraftsMenu type='LINK' /></div>}
      {children}
      {!item && <ImportedNostrNoteChip />}
      <Input
        label='title'
        name='title'
        placeholder={quoteId ? 'your headline for this quote' : undefined}
        required
        clear
        onChange={(_, e) => {
          latest.current = { ...latest.current, title: e.target.value }
          if (e.target.value !== autoTitle.current) autoTitle.current = undefined
        }}
        maxLength={MAX_TITLE_LENGTH}
      />
      <Input
        label='url'
        name='url'
        required
        autoFocus
        clear
        autoComplete='off'
        // a ?url= prefill (a share or a quote button) wins over a saved url draft
        overrideValue={!item ? shareUrl : undefined}
        hint={EditInfo}
        onChange={onUrlChange}
      />
      {quoteId && (quotable
        ? <QuoteCard item={quotedItem} compact />
        : !quotedLoading && <div className='text-danger small mt-1'>that post or comment can't be quoted</div>)}
      {quoteId && <SNInput label={<>context <small className='text-muted ms-2'>optional</small></>} name='text' minRows={2} />}
      <AdvPostForm>
        {!quoteId && <SNInput label='context' name='text' minRows={2} />}
        <MoneroWallFields item={item} />
      </AdvPostForm>
      <ItemButtonBar itemId={item?.id} disable={postDisabled}>
        {!item && postDisabled &&
          <div className='d-flex align-items-center small'>
            <Moon className='spin fill-grey' height={16} width={16} />
            <div className='ms-2 text-muted'>{quoteId ? 'looking up earlier quotes' : 'searching for dupes'}</div>
          </div>}
      </ItemButtonBar>
      <NostrCrosspostField item={item} />
      {!item &&
        <>
          {earlierPosts?.length > 0 &&
            <div className='mt-3'>
              <AccordianItem
                show
                headerColor={quoteId ? undefined : '#c03221'}
                header={<div style={{ fontWeight: 'bold', fontSize: '92%' }}>{quoteId ? 'also quoted by' : 'dupes'}</div>}
                body={
                  <div>
                    {earlierPosts.map(item => (
                      <Item item={item} key={item.id} />
                    ))}
                  </div>
              }
              />
            </div>}
        </>}
    </>
  )
}

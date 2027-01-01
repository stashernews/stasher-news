import { useRouter } from 'next/router'
import { useToast } from './toast'
import usePayInMutation from '@/components/payIn/hooks/use-pay-in-mutation'
import useCrossposter, { UPDATE_NOTE_ID, hasImmediateCrosspostSigner } from './use-crossposter'
import { getBrowserLocalStorage, getPendingCrosspost, recordPendingCrosspost } from '@/lib/pending-nostr-crosspost'
import { useApolloClient } from '@apollo/client/react'
import { useCallback } from 'react'
import { toastUpsertSuccessMessages } from '@/lib/form'
import { composeCallbacks } from '@/lib/compose-callbacks'
import { getPayIn, isPostingFeeSubmit } from '@/lib/pay-in'
import { useMe } from './me'
import { useSiteSettings } from './site-settings'
import { useBranding } from './territory-branding'
import PostingFeeModal from './posting-fee-modal'
import UploadFeeModal from './upload-fee-modal'
import { useShowModal } from './modal'

// this is intented to be compatible with upsert item mutations
// so that it can be reused for all post types and comments and we don't have
// to maintain several copies of the same code
// it's a bit much for an abstraction ... but it makes it easy to modify item-payment UX
// and other side effects like crossposting and redirection
// ... or I just spent too much time in this code and this is overcooked
// NOTE: sub is only used for the job form currently since it's the only form that can exist in a single territory
export default function useItemSubmit (mutation,
  { item, sub, onSuccessfulSubmit, onPostingFeePaid, navigateOnSubmit = true, extraValues = {}, payInMutationOptions = { } } = {}) {
  const router = useRouter()
  const toaster = useToast()
  const client = useApolloClient()
  const crossposter = useCrossposter()
  const [upsertItem] = usePayInMutation(mutation)
  const { me } = useMe()
  const siteSettings = useSiteSettings()
  const branding = useBranding()
  const showModal = useShowModal()

  return useCallback(
    async ({ subNames: submittedSubNames, crosspost, importedNoteId, title, options, bounty, status, ...values }, { resetForm }) => {
      if (options) {
        // remove existing poll options since else they will be appended as duplicates
        options = options.slice(item?.poll?.options?.length || 0).filter(o => o.trim().length > 0)
      }

      const subNames = submittedSubNames || item?.subNames || (sub?.name ? [sub.name] : [])
      const {
        cachePhases: payInCachePhases = {},
        onCompleted: payInOnCompleted,
        ...restPayInMutationOptions
      } = payInMutationOptions
      const mergedCachePhases = {
        ...payInCachePhases,
        // a pessimistic item create/update has no genesis result, so the mutation-phase cache work
        // (comment injection, ncomments...) must be deferred to the paid phase. re-run it then, but
        // against the root cache — onPaidMissingResult runs outside Apollo's update() context.
        onPaidMissingResult: composeCallbacks(
          payInCachePhases.onPaidMissingResult,
          payInCachePhases.onMutationResult
            ? (cache, ...args) => payInCachePhases.onMutationResult(nonOptimisticCache(cache), ...args)
            : undefined
        )
      }

      const { data, error, payError } = await upsertItem({
        variables: {
          id: item?.id,
          subNames,
          bounty: bounty ? Number(bounty) : undefined,
          status: status === 'STOPPED' ? 'STOPPED' : 'ACTIVE',
          title: title?.trim(),
          options,
          ...values,
          ...extraValues
        },
        // if not a comment, we want the qr to persist on navigation
        persistOnNavigate: navigateOnSubmit,
        ...restPayInMutationOptions,
        cachePhases: mergedCachePhases,
        onCompleted: (data) => {
          onSuccessfulSubmit?.(data, { resetForm })
          payInOnCompleted?.(data)
        }
      })

      if (error) throw error
      if (payError) return

      // we don't know the mutation name, so we have to extract the result
      const response = getPayIn(data)
      const postId = response?.payerPrivates.result?.id

      const isBounty = Number(values.bountyPiconeros) > 0
      const shouldCrosspost = !item && Boolean(siteSettings?.nostrEnabled) && Boolean(crosspost) && !importedNoteId && Boolean(postId) && !isBounty
      const feeGated = isPostingFeeSubmit(response)

      if (!item && importedNoteId && postId) {
        try {
          await client.mutate({
            mutation: UPDATE_NOTE_ID,
            variables: { id: postId, noteId: importedNoteId }
          })
        } catch (err) {
          console.error(err)
          toaster.warning('post created, but could not link the nostr note id')
        }
      }

      if (shouldCrosspost && !feeGated) {
        await crossposter(postId)
      }

      toastUpsertSuccessMessages(toaster, data, Object.keys(data)[0], values.text)

      let crosspostController = null
      if (shouldCrosspost && feeGated && !item && typeof crossposter.prepare === 'function') {
        crosspostController = createCrosspostController({
          postId,
          crossposter,
          hasImmediateSigner: hasImmediateCrosspostSigner(me)
        })
      }

      // StasherNews: an ITEM_CREATE beyond the free quota (posts AND replies)
      // returns a monero: URI for the fee and is PENDING_FEE until the
      // rewardsWalletObserver observes it on-chain — surface the payment instead
      // of redirecting to the feed.
      //
      // The submit succeeded (the item exists, PENDING_FEE), so reset the form —
      // otherwise a dismissed modal leaves the post page with the same content,
      // and clicking post again mints a duplicate item with a second posting fee.
      //
      // Show the modal regardless of navigateOnSubmit (in-place submits must
      // still surface the fee). A new post (any titled submission; comments and
      // bios have no title) then moves to its own page underneath the modal, so
      // closing the modal lands the author on the pending post instead of the
      // spent form. Edits keep UploadFeeModal's own redirect.
      //
      // Which modal: a create is gated by Item.feeStatus (flips to FEE_PAID when
      // the posting fee is observed), so PostingFeeModal tracks it. An EDIT's
      // upload fee defers the edit server-side (PendingItemUpdate) until the fee
      // is observed, so it tracks the fee PayIn directly via UploadFeeModal
      // (PayIn.feeCovered) and returns to the item once the edit is published.
      if (feeGated) {
        resetForm?.()
        showModal(onClose => item
          ? <UploadFeeModal moneroUri={response.moneroUri} payInId={response.id} itemId={navigateOnSubmit ? item.id : undefined} onClose={onClose} />
          : <PostingFeeModal
              moneroUri={response.moneroUri}
              itemId={postId}
              crosspostController={crosspostController}
              onClose={onClose}
              // fee-paid (not submit) is the moment the publish is durable,
              // so that's when the caller's draft cleanup may run
              onPaid={async () => {
                onPostingFeePaid?.(data)
                if (!shouldCrosspost) return
                if (crosspostController?.pendingPromise) {
                  await crosspostController.pendingPromise
                }
                if (crosspostController?.status === 'already-linked') return
                const storage = getBrowserLocalStorage()
                const stored = storage
                  ? getPendingCrosspost(storage, postId, me?.id)
                  : null
                const pending = stored || (crosspostController?.status === 'memory-only' ? crosspostController.entry : null)
                if (pending && typeof crossposter.publishPrepared === 'function') {
                  await crossposter.publishPrepared(pending, { verifyContent: true })
                } else if (!crosspostController || crosspostController.status === 'idle') {
                  await crossposter(postId)
                }
              }}
            />,
        // the fee QR must survive any navigation fired during the submit
        // window — e.g. the drafts publish-cleanup strips ?draft via a
        // router.replace inside the mutation's onCompleted, and that
        // routeChangeStart closes non-persistent modals, stranding the
        // PENDING_FEE post with no way to pay (2026-09-23 draft-post bug)
        { persistOnNavigate: true })
        // logged-out authors can't view a pending post, so they stay put
        if (me && !item && postId && title) {
          await router.push(`/items/${postId}`)
          return
        }
        if (navigateOnSubmit) {
          return
        }
      }

      // if we're not a comment, we want to redirect after the mutation
      if (navigateOnSubmit) {
        if (item) {
          await router.push(`/items/${item.id}`)
        } else {
          const prefix = branding ? '' : (subNames.length === 1 ? `/~${subNames[0]}` : '')
          await router.push(prefix + '/new')
        }
      }
    }, [me, siteSettings?.nostrEnabled, showModal, upsertItem, router, client, toaster, crossposter, item, onSuccessfulSubmit, onPostingFeePaid,
      navigateOnSubmit, extraValues, payInMutationOptions, branding]
  )
}

function createCrosspostController ({ postId, crossposter, hasImmediateSigner }) {
  const controller = {
    status: 'idle',
    error: null,
    entry: null,
    pendingPromise: null,
    hasImmediateSigner,
    listeners: new Set(),
    subscribe (fn) {
      controller.listeners.add(fn)
      return () => { controller.listeners.delete(fn) }
    },
    notify () {
      for (const fn of controller.listeners) fn()
    },
    prepare () {
      if (controller.pendingPromise) return controller.pendingPromise
      if (controller.status === 'queued' || controller.status === 'memory-only' || controller.status === 'already-linked') {
        return Promise.resolve(controller.entry)
      }
      controller.status = 'signing'
      controller.error = null
      controller.notify()
      controller.pendingPromise = (async () => {
        try {
          const entry = await crossposter.prepare(postId)
          if (!entry) {
            controller.status = 'already-linked'
            controller.notify()
            return null
          }
          controller.entry = entry
          const storage = getBrowserLocalStorage()
          const persisted = storage
            ? recordPendingCrosspost(storage, entry)
            : false
          controller.status = persisted ? 'queued' : 'memory-only'
          controller.notify()
          return entry
        } catch (err) {
          console.error(err)
          controller.status = 'error'
          controller.error = err?.message || 'Could not sign Nostr cross-post'
          controller.notify()
          return null
        } finally {
          controller.pendingPromise = null
        }
      })()
      return controller.pendingPromise
    }
  }
  return controller
}

// a cache whose .modify forces optimistic:false, so a mutation-phase cache write can be re-run in
// a paid phase (outside Apollo's update() context) without leaking into an optimistic layer
function nonOptimisticCache (cache) {
  return Object.create(cache, {
    modify: { value: (options) => cache.modify({ ...options, optimistic: false }) }
  })
}

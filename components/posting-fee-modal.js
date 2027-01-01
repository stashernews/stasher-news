import Link from 'next/link'
import { useQuery } from '@apollo/client/react'
import { useEffect, useRef, useState } from 'react'
import Button from 'react-bootstrap/Button'
import { useMe } from './me'
import { useAnimation } from './animation'
import { moneroUriAmountPiconeros, piconerosToMXmrDual, underpayHint } from '@/lib/format'
import { postingFeeModalPhase } from '@/lib/pay-in'
import MoneroPaymentView from './monero-payment-view'
import { REQUIRED_CONFIRMATIONS } from '@/lib/constants'
import { ITEM_FEE_POLL_MS, ITEM_FEE_STATUS } from '@/fragments/payIn'

function CrosspostStatusBox ({ controller }) {
  const [, setTick] = useState(0)

  useEffect(() => {
    if (!controller) return undefined
    return controller.subscribe(() => setTick(t => t + 1))
  }, [controller])

  useEffect(() => {
    if (controller && controller.status === 'idle' && controller.hasImmediateSigner) {
      controller.prepare()
    }
  }, [controller])

  if (!controller) return null

  return (
    <div className='border rounded p-2 mt-3 text-center w-100'>
      {controller.status === 'idle' && (
        <>
          <div className='small text-muted mb-2'>
            Sign now to publish automatically even if you close this window.
          </div>
          <Button size='sm' variant='outline-primary' onClick={() => controller.prepare()}>
            Sign &amp; queue Nostr cross-post
          </Button>
        </>
      )}
      {controller.status === 'signing' && (
        <div className='small text-muted'>Waiting for Nostr signer...</div>
      )}
      {controller.status === 'queued' && (
        <div className='small text-success'>
          Nostr cross-post signed and queued — it will publish automatically once the fee confirms.
        </div>
      )}
      {controller.status === 'already-linked' && (
        <div className='small text-success'>Nostr note already linked.</div>
      )}
      {controller.status === 'memory-only' && (
        <div className='small text-warning'>
          Nostr cross-post signed, but browser storage is unavailable — keep this window open until payment confirms, or cross-post from the post menu later.
        </div>
      )}
      {controller.status === 'error' && (
        <>
          <div className='small text-warning mb-2'>{controller.error}</div>
          <Button size='sm' variant='outline-primary' onClick={() => controller.prepare()}>
            Retry signing
          </Button>
        </>
      )}
    </div>
  )
}

function PaidCrosspostNotice ({ controller }) {
  const [, setTick] = useState(0)

  useEffect(() => {
    if (!controller) return undefined
    return controller.subscribe(() => setTick(t => t + 1))
  }, [controller])

  if (controller?.status !== 'error') return null
  return (
    <p className='text-warning mt-2 mb-0'>
      <small>Nostr cross-post was skipped — you can cross-post from the post menu.</small>
    </p>
  )
}

export default function PostingFeeModal ({ moneroUri, itemId, crosspostController, onPaid, onClose }) {
  const { me } = useMe()
  const animate = useAnimation()
  const expectedPiconeros = moneroUriAmountPiconeros(moneroUri) ??
    (me?.privates?.postingFeePiconeros ? BigInt(me.privates.postingFeePiconeros) : 0n)

  const { data } = useQuery(ITEM_FEE_STATUS, {
    variables: { id: String(itemId) },
    skip: !itemId,
    pollInterval: itemId ? ITEM_FEE_POLL_MS : 0
  })

  const received = BigInt(data?.item?.feeReceivedPiconeros ?? 0)
  const phase = postingFeeModalPhase(data?.item?.feeStatus, received, expectedPiconeros)
  const hint = phase === 'waiting' ? underpayHint(received, expectedPiconeros) : null

  // Top-up URI: the server re-quotes only the REMAINDER after a partial fee
  // (Item.feeTopUpUri, mirrors territoryReentryFunding), so the QR + copyable
  // amount show what the user still owes instead of the full original fee. It
  // is null once the fee is fully OBSERVED (nothing left to pay) — the
  // 'detected' phase below renders the waiting state instead of a re-quote.
  // Falls back to the passed URI before the first poll resolves (a fresh submit
  // has nothing received, so the remainder equals the full fee).
  const displayUri = data?.item?.feeTopUpUri ?? moneroUri
  const displayPiconeros = moneroUriAmountPiconeros(displayUri) ?? expectedPiconeros

  // strike the lightning once the posting fee is detected on-chain;
  // the fee-gated publish only becomes durable now — fire the caller's cleanup
  // (server-draft deletion; the draft is the only durable copy until the fee
  // lands, because abandonFeeItems blanks unpaid PENDING_FEE items after 1 day).
  // The ref keeps it exactly-once per mount across poll re-renders and changing
  // onPaid identities.
  const paidFiredRef = useRef(false)
  useEffect(() => {
    if (phase !== 'paid' || paidFiredRef.current) return
    paidFiredRef.current = true
    animate()
    onPaid?.()
  }, [phase, animate, onPaid])

  if (phase === 'paid') {
    return (
      <div className='d-flex flex-column align-items-center text-center'>
        <h6>Posting fee received</h6>
        {/* the modal persists across navigation, so following the link must close it */}
        <Link href={`/items/${itemId}`} onClick={() => onClose?.()} className='fw-bold text-decoration-underline'>
          view post
        </Link>
        <p className='text-muted mt-2'>
          <small>
            final confirmation takes about {REQUIRED_CONFIRMATIONS} blocks
          </small>
        </p>
        <PaidCrosspostNotice controller={crosspostController} />
      </div>
    )
  }

  // Fully observed but not yet chain-verified enough to flip: show the waiting
  // state, never a fresh QR for the full amount.
  if (phase === 'detected') {
    return (
      <div className='d-flex flex-column align-items-center text-center'>
        <h6>Payment detected — waiting for confirmation</h6>
        <p className='text-muted mt-2'>
          <small>
            {piconerosToMXmrDual(expectedPiconeros)} received. The posting fee clears once mined
            payments cover the full amount. The next block usually takes about 2 minutes.
          </small>
        </p>
        <CrosspostStatusBox controller={crosspostController} />
      </div>
    )
  }

  return (
    <MoneroPaymentView
      moneroUri={displayUri}
      amountPiconeros={displayPiconeros}
      heading='Pay the posting fee'
      description={`Scan to send ${piconerosToMXmrDual(displayPiconeros)} to the platform rewards wallet.`}
    >
      {hint &&
        <p className='text-warning text-center mt-3'>
          <small>{hint}</small>
        </p>}
      <p className='text-muted text-center mt-3'>
        <small>
          Posting fees deter spam and fund curator rewards.
        </small>
      </p>
      <p className='text-muted text-center mt-3'>
        <small>The posting fee clears once mined payments cover the full amount.</small>
      </p>
      <CrosspostStatusBox controller={crosspostController} />
    </MoneroPaymentView>
  )
}

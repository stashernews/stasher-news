import { useRouter } from 'next/router'
import { useEffect, useState } from 'react'
import { gql } from '@apollo/client'
import { useQuery } from '@apollo/client/react'
import { moneroUriAmountPiconeros, piconerosToMXmrDual, underpayHint } from '@/lib/format'
import { postingFeeModalPhase } from '@/lib/pay-in'
import MoneroPaymentView from './monero-payment-view'
import PaymentSuccessView from './payment-success-view'
import { useAnimation } from './animation'
import { LongCountdown } from './countdown'

const SUB_BILLING_STATUS_POLL_MS = 10_000

const SUB_BILLING_STATUS = gql`
  query SubBillingStatus($name: String!) {
    sub(name: $name) {
      name
      billingStatus
      billingPayInId
      updatedAt
      feeReceivedPiconeros
      billingFeePiconeros
      pendingBillingExpiresAt
    }
  }
`

function timestampMs (value) {
  if (value == null) return NaN
  return new Date(value).getTime()
}

export default function TerritoryPendingFeeModal ({ moneroUri, subName, payInId, issuedSubUpdatedAt, onClose, receivedPiconeros: initialReceived, expectedPiconeros: initialExpected }) {
  const router = useRouter()
  const animate = useAnimation()
  const feePiconeros = moneroUriAmountPiconeros(moneroUri) ?? (initialExpected != null ? BigInt(initialExpected) : 0n)

  const { data } = useQuery(SUB_BILLING_STATUS, {
    variables: { name: String(subName) },
    pollInterval: SUB_BILLING_STATUS_POLL_MS,
    fetchPolicy: 'no-cache'
  })

  const polledSub = data?.sub
  const baselineMs = timestampMs(issuedSubUpdatedAt)
  const pollUpdatedMs = timestampMs(polledSub?.updatedAt)
  // A poll that is missing or older than the Sub timestamp that produced this
  // dialog cannot prove success or expiry for the invoice we are showing.
  const pollFresh = Number.isFinite(baselineMs) && Number.isFinite(pollUpdatedMs) && pollUpdatedMs >= baselineMs
  const sameInvoice = pollFresh &&
    polledSub?.billingPayInId != null &&
    String(polledSub.billingPayInId) === String(payInId)
  const expired = pollFresh && (!sameInvoice || polledSub?.billingStatus === 'LAPSED')
  const paid = sameInvoice && polledSub?.billingStatus === 'PAID'

  // Short-pay hint: fresh polled Sub fields for THIS invoice are authoritative;
  // the paySub response seeds the first render and any stale poll is ignored.
  const polledPending = sameInvoice && polledSub?.billingStatus === 'PENDING_FEE'
  const polledReceived = polledPending ? polledSub.feeReceivedPiconeros : undefined
  const polledExpected = polledPending ? polledSub.billingFeePiconeros : undefined
  const deadline = polledPending ? polledSub?.pendingBillingExpiresAt : null
  const deadlineMs = timestampMs(deadline)
  const [passedDeadline, setPassedDeadline] = useState(null)
  const deadlinePassed = Number.isFinite(deadlineMs) && passedDeadline === deadlineMs
  const received = polledReceived != null ? BigInt(polledReceived) : initialReceived != null ? BigInt(initialReceived) : 0n
  const expected = polledExpected != null ? BigInt(polledExpected) : initialExpected != null ? BigInt(initialExpected) : 0n
  const phase = postingFeeModalPhase(paid ? 'FEE_PAID' : (polledPending ? 'PENDING_FEE' : undefined), received, expected)
  const hint = phase === 'waiting' ? underpayHint(received, expected) : null

  // navigate to the live territory once this invoice is observed
  useEffect(() => {
    if (!paid) return
    animate()
    router.push(`/~${subName}`)
    const timer = setTimeout(() => onClose?.(), 1500)
    return () => clearTimeout(timer)
  }, [paid, subName, router, onClose, animate])

  if (expired) {
    return (
      <div className='d-flex flex-column align-items-center text-center'>
        <h6>This payment request has expired.</h6>
        <p className='text-muted mt-2'>
          <small>Close this dialog and reopen the turf for a fresh payment request.</small>
        </p>
      </div>
    )
  }

  if (paid) {
    return (
      <PaymentSuccessView
        title='Payment detected — your turf is live!'
        note='Redirecting…'
      />
    )
  }

  // Fully observed but not yet chain-verified enough to flip: show the waiting
  // state instead of a fresh QR (and never fall through to a fresh mint — the
  // resolver returns a null URI in this state; the 2026-09-19 re-quote bug).
  if (phase === 'detected') {
    return (
      <div className='d-flex flex-column align-items-center text-center'>
        <h6>Payment detected — waiting for confirmation</h6>
        <p className='text-muted mt-2'>
          <small>
            {piconerosToMXmrDual(expected)} received. Your turf goes live once the
            payment is confirmed on-chain.
          </small>
        </p>
      </div>
    )
  }

  // Defensive (review follow-up): a null URI must never reach the pay view —
  // the resolver only returns null for a fullyPaid response, so a null URI
  // with a non-detected phase means the polled state moved after that
  // response (e.g. a receipt was reversed). Never render a QR-less "scan to
  // send" view; ask for a re-open instead, which re-quotes the remainder.
  if (!moneroUri) {
    return (
      <div className='d-flex flex-column align-items-center text-center'>
        <h6>Payment status changed</h6>
        <p className='text-muted mt-2'>
          <small>
            A previously detected payment no longer counts toward this fee.
            Close and reopen this dialog for a fresh payment request.
          </small>
        </p>
      </div>
    )
  }

  return (
    <MoneroPaymentView
      moneroUri={moneroUri}
      amountPiconeros={feePiconeros}
      heading='Pay the turf fee'
      description={`Scan to send ${piconerosToMXmrDual(feePiconeros)} to the platform rewards wallet. Your turf goes live once the fee is detected on-chain.`}
    >
      {hint &&
        <p className='text-warning text-center mt-3'>
          <small>{hint}</small>
        </p>}
      <p className='text-muted text-center mt-3'>
        <small>
          Your turf stays hidden until the fee lands — detection takes about one block.
        </small>
      </p>
      {Number.isFinite(deadlineMs) &&
        <p className='text-muted text-center mt-3'>
          <small>
            {deadlinePassed
              ? 'This payment request is expiring.'
              : (
                <>
                  This payment request expires in <LongCountdown date={deadline} onComplete={() => setPassedDeadline(deadlineMs)} />from now.
                </>
                )}
          </small>
        </p>}
    </MoneroPaymentView>
  )
}

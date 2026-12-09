import { useCallback, useEffect, useRef, useState } from 'react'
import { gql } from '@apollo/client'
import { useMutation, useQuery } from '@apollo/client/react'
import Button from 'react-bootstrap/Button'
import MoneroPaymentView from './monero-payment-view'
import PaymentSuccessView from './payment-success-view'
import { useRouter } from 'next/router'
import { moneroUriAmountPiconeros, piconerosToMXmr, underpayHint } from '@/lib/format'
import { bountyFundingDescription } from '@/lib/bounty'
import { FUND_BOUNTY_MUTATION } from '@/fragments/payIn'

// Poll the status and quote for the same attempt while the view is open. Apollo's own
// pollInterval cannot be relied on to survive React 19 StrictMode's
// double-mount (the remount reuses the cached ObservableQuery and never
// restarts the timer), so this uses a plain setInterval + refetch, exactly like
// components/tip/use-watch-tip.js and use-watch-downvote.js.
const FUND_POLL_MS = 5000

const ITEM_BOUNTY_STATUS = gql`
  query ItemBountyStatus($id: ID!, $paymentId: String!) {
    item(id: $id) {
      id
      bountyStatus
      bountyFundingQuote(paymentId: $paymentId) {
        uri
        feePiconeros
        receivedPiconeros
        expectedPiconeros
      }
    }
  }`

// Post-create funding payment: calls fundBounty(postId)
// for the escrow integrated address + monero: URI and shows the payment view
// with the platform fee line. Polls the attempt until it is FUNDED (success
// view, then navigates to the post) or ended (poll stops, payment view hidden).
export default function BountyFundingView ({ postId, amountPiconeros, onClose }) {
  const router = useRouter()
  const [fund] = useMutation(FUND_BOUNTY_MUTATION)
  const [initialQuote, setInitialQuote] = useState(null)
  const [error, setError] = useState(null)
  const [submitting, setSubmitting] = useState(false)
  const [terminalStatus, setTerminalStatus] = useState(null)
  const watching = !!initialQuote && !terminalStatus
  // StrictMode double-mount guard: fundBounty flips the item to
  // PENDING_FUNDING, so a second call would error even though the first
  // succeeded — mint the funding exactly once per view.
  const startedRef = useRef(false)

  const run = useCallback(async () => {
    setError(null)
    setSubmitting(true)
    try {
      const res = await fund({ variables: { postId: String(postId) } })
      const funding = res?.data?.fundBounty
      const receivedPiconeros = BigInt(funding?.receivedPiconeros ?? 0)
      const expectedPiconeros = BigInt(funding?.expectedPiconeros ?? 0)
      const awaitingConfirmation = expectedPiconeros > 0n && receivedPiconeros >= expectedPiconeros
      const uri = awaitingConfirmation ? null : funding?.uri
      const duePiconeros = moneroUriAmountPiconeros(uri)
      if (!funding?.paymentId || (!awaitingConfirmation && (duePiconeros == null || duePiconeros <= 0n))) {
        throw new Error('funding did not return a payable amount')
      }
      setInitialQuote({ ...funding, uri })
    } catch (error) {
      setError(error.message || 'failed to fund bounty')
    } finally {
      setSubmitting(false)
    }
  }, [fund, postId])

  useEffect(() => {
    if (startedRef.current) return
    startedRef.current = true
    run()
  }, [run])

  const { data, refetch } = useQuery(ITEM_BOUNTY_STATUS, {
    variables: { id: String(postId), paymentId: initialQuote?.paymentId },
    fetchPolicy: 'network-only',
    skip: !watching
  })
  const status = data?.item?.bountyStatus
  const polledQuote = data?.item?.bountyFundingQuote
  // The server quotes nothing once the item leaves PENDING_FUNDING, so a null
  // quote covers expiry; a null item means the post is gone.
  const attemptEnded = polledQuote === null || data?.item === null
  const outcome = terminalStatus ?? (status === 'FUNDED' ? 'FUNDED' : attemptEnded ? 'EXPIRED' : null)

  useEffect(() => {
    if (watching && outcome) setTerminalStatus(outcome)
  }, [watching, outcome])

  useEffect(() => {
    if (!watching) return
    const timer = setInterval(() => {
      refetch().catch(() => {})
    }, FUND_POLL_MS)
    return () => clearInterval(timer)
  }, [watching, refetch])

  if (outcome === 'FUNDED') {
    return (
      <PaymentSuccessView
        title='Payment detected — your bounty is funded!'
        autoCloseMs={1500}
        onAutoClose={() => router.push(`/items/${postId}`)}
      />
    )
  }

  if (outcome === 'EXPIRED') {
    return (
      <div className='d-flex flex-column align-items-center'>
        <h6>Funding attempt expired</h6>
        <p className='text-muted text-center'>This payment quote is no longer active. Return to the bounty to check its status.</p>
        <Button variant='secondary' onClick={onClose}>close</Button>
      </div>
    )
  }

  if (error) {
    return (
      <div className='d-flex flex-column align-items-center'>
        <h6>fund bounty</h6>
        <p className='text-muted text-center'>{error}</p>
        <div className='d-flex gap-2'>
          <Button variant='secondary' onClick={onClose}>cancel</Button>
          <Button variant='success' disabled={submitting} onClick={run}>retry</Button>
        </div>
      </div>
    )
  }

  if (!initialQuote) {
    return (
      <div className='d-flex flex-column align-items-center'>
        <h6>fund bounty</h6>
        <p className='text-muted'>generating payment address…</p>
        <Button variant='secondary' onClick={onClose}>cancel</Button>
      </div>
    )
  }

  const { uri, feePiconeros, receivedPiconeros, expectedPiconeros } = polledQuote ?? initialQuote
  if (!uri) {
    return (
      <div className='d-flex flex-column align-items-center'>
        <h6>Awaiting confirmation</h6>
        <p className='text-muted text-center'>Your funding payment was detected. No further payment is needed right now.</p>
        <Button variant='secondary' onClick={onClose}>close</Button>
      </div>
    )
  }

  const duePiconeros = moneroUriAmountPiconeros(uri)
  const hint = underpayHint(BigInt(receivedPiconeros ?? 0), BigInt(expectedPiconeros ?? 0))
  return (
    <div className='p-3'>
      <MoneroPaymentView
        moneroUri={uri}
        amountPiconeros={duePiconeros}
        heading='Fund this bounty'
        description={bountyFundingDescription(amountPiconeros, feePiconeros, duePiconeros)}
      >
        {hint &&
          <p className='text-warning text-center mt-3'>
            <small>{hint}</small>
          </p>}
        <p className='text-muted text-center mt-3'>
          <small>
            fee: {piconerosToMXmr(BigInt(feePiconeros))} — the bounty pays out in full on award; the fee funds operations.
          </small>
        </p>
      </MoneroPaymentView>
    </div>
  )
}

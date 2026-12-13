import Button from 'react-bootstrap/Button'
import BootstrapForm from 'react-bootstrap/Form'
import React, { useCallback, useState } from 'react'
import AccordianItem from './accordian-item'
import MoneroPaymentView from './monero-payment-view'
import PaymentAmountSettings from './payment-amount-settings'
import PaymentSuccessView from './payment-success-view'
import useWatchDownvote from './downvote/use-watch-downvote'
import { useAct } from './item-act'
import { useAnimation } from './animation'
import { useToast } from './toast'
import { piconerosToMXmr, piconerosToMXmrDual } from '@/lib/format'
import { shouldTriggerPaymentSuccess } from '@/lib/pay-in'
import Flag from '@/svgs/flag-fill.svg'
import {
  DOWNVOTE_MAX_PICONEROS,
  DOWNVOTE_STEP_PICONEROS,
  downvoteAmountError,
  isLargeDownvote
} from '@/lib/downvote'

// preset quick amounts (piconeros) — mirrors the tip presets (0.00025 / 0.0005 / 0.001 / 0.002 XMR)
const PRESETS = [
  250_000_000, // 0.00025 XMR
  500_000_000, // 0.0005 XMR
  1_000_000_000, // 0.001 XMR
  2_000_000_000 // 0.002 XMR
]

// StealthNews downvote modal.
//
// A downvote pays a fee-sized Monero amount to the platform rewards wallet via
// an integrated address. `act('DONT_LIKE_THIS')` calls pay('DOWN_ZAP'), which —
// with mcost=0n — resolves to payInState=PAID at creation and returns a `monero:`
// URI straight away (no invoice to watch). We render that URI as a QR + deep
// link; the on-chain payment is observed separately by the rewardsWalletObserver, which
// applies the ranking penalty when it lands (~one stagenet block).
export default function DownvoteModal (props) {
  return (
    <PaymentAmountSettings>
      {settings => <DownvoteForm {...props} settings={settings} />}
    </PaymentAmountSettings>
  )
}

function DownvoteForm ({ item, onClose, settings }) {
  const actor = useAct()
  const toaster = useToast()
  const animate = useAnimation()
  const configuredDefault = Number(settings.defaultDownvotePiconeros)
  const minimum = Number(settings.downvoteMinPiconeros)
  const initialAmount = Math.max(configuredDefault, minimum)
  const maximum = Math.max(DOWNVOTE_MAX_PICONEROS, initialAmount)
  // Operator amounts need not lie on the stock slider grid.
  const isOnGrid = minimum % DOWNVOTE_STEP_PICONEROS === 0 && initialAmount % DOWNVOTE_STEP_PICONEROS === 0
  const step = isOnGrid ? DOWNVOTE_STEP_PICONEROS : 'any'
  const [amount, setAmount] = useState(initialAmount)
  const [moneroUri, setMoneroUri] = useState(null)
  const [paymentId, setPaymentId] = useState(null)
  const [downvotePaid, setDownvotePaid] = useState(false)
  const [submitting, setSubmitting] = useState(false)

  const onSubmit = useCallback(async (e) => {
    e?.preventDefault?.()
    // enforce the piconeros floor client-side (backend re-checks via downZap.getInitial)
    const err = downvoteAmountError(amount, { min: minimum, max: maximum })
    if (err) {
      toaster.danger(err)
      return
    }
    setSubmitting(true)
    try {
      const res = await actor({ variables: { id: item.id, piconeros: amount, act: 'DONT_LIKE_THIS' } })
      const uri = res?.data?.act?.moneroUri
      const paymentId = res?.data?.act?.paymentId
      if (!uri) throw new Error('downvote returned no monero URI')
      setMoneroUri(uri)
      setPaymentId(paymentId ?? null)
    } catch (error) {
      toaster.danger('failed to create downvote')
    } finally {
      setSubmitting(false)
    }
  }, [actor, amount, minimum, maximum, item.id, toaster])

  if (downvotePaid) {
    return (
      <PaymentSuccessView
        title='Payment detected — your downvote is on its way!'
        autoCloseMs={5000}
        onAutoClose={onClose}
      />
    )
  }

  if (moneroUri) {
    return (
      <DownvotePaymentView
        moneroUri={moneroUri} amount={amount} paymentId={paymentId}
        onDetected={() => { animate(); setDownvotePaid(true) }} onClose={onClose}
      />
    )
  }

  const large = isLargeDownvote(amount)

  return (
    <div className='d-flex flex-column'>
      <h6 className='text-start'>Downvote</h6>

      <BootstrapForm.Group className='my-2'>
        <div className='d-flex justify-content-between align-items-baseline'>
          <BootstrapForm.Label className='mb-0'>amount</BootstrapForm.Label>
          <span className='text-monospace'>{piconerosToMXmr(BigInt(amount))}</span>
        </div>
        <BootstrapForm.Range
          min={minimum}
          max={maximum}
          step={step}
          value={amount}
          onChange={e => setAmount(Math.round(Number(e.target.value)))}
        />
        <div className='d-flex justify-content-end'>
          <small className='text-muted text-monospace'>{amount.toLocaleString()} piconeros</small>
        </div>
        {large &&
          <div className='mt-1 text-muted'>
            <small>large downvote</small>
          </div>}
      </BootstrapForm.Group>

      <div className='d-flex flex-wrap gap-2 my-2'>
        {PRESETS.map(p => (
          <Button
            key={p}
            size='sm'
            variant={amount === p ? 'danger' : 'outline-danger'}
            disabled={p < minimum}
            onClick={() => setAmount(p)}
          >
            <Flag
              className='me-1'
              width={14}
              height={14}
            />{piconerosToMXmr(BigInt(p))}
          </Button>
        ))}
      </div>

      <div className='d-flex mt-3'>
        <Button
          variant='danger'
          className='ms-auto px-4'
          disabled={submitting}
          onClick={onSubmit}
        >
          {submitting ? 'generating…' : 'downvote'}
        </Button>
      </div>

      <AccordianItem
        header='what is a downvote?' body={
          <ul className='text-muted'>
            <li>Downvoting de-ranks the post proportionally to the amount paid</li>
            <li>the monero paid to downvote funds the weekly curator rewards pool</li>
            <li>the ranking penalty applies once your payment is observed on-chain (~2 minutes)</li>
          </ul>
        }
      />
    </div>
  )
}

function DownvotePaymentView ({ moneroUri, amount, paymentId, onDetected, onClose }) {
  const { state } = useWatchDownvote({ paymentId, onDetected })
  const statusCopy = downvoteStatusCopy(state)

  // Render the success view directly from the polled state (mirrors the posting-fee
  // modal, which derives its paid phase straight from the query data). This does not
  // depend on the onDetected callback reaching the parent, so a detection can never
  // be missed while the modal is open.
  if (shouldTriggerPaymentSuccess(state)) {
    return (
      <PaymentSuccessView
        title='Payment detected — your downvote is on its way!'
        autoCloseMs={5000}
        onAutoClose={onClose}
      />
    )
  }

  return (
    <MoneroPaymentView
      moneroUri={moneroUri}
      amountPiconeros={BigInt(amount)}
      heading='Pay this downvote'
      description={`Scan to send ${piconerosToMXmrDual(BigInt(amount))} to the rewards pool.`}
    >
      {statusCopy &&
        <p className='text-muted text-center mt-3'>
          <small>{statusCopy}</small>
        </p>}
    </MoneroPaymentView>
  )
}

export function downvoteStatusCopy (state) {
  switch (state) {
    case 'EXPIRED':
      return 'this downvote expired before it was detected — try again'
    case 'REORGED':
      return 'the payment was detected then reorganized — try again'
    default:
      // DETECTED/CONFIRMED flip to the success view; PENDING/null shows no status line
      return null
  }
}

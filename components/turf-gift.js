import { useState } from 'react'
import Link from 'next/link'
import { Badge, Button, Form } from 'react-bootstrap'
import { useMutation } from '@apollo/client/react'
import { CLAIM_TURF_GIFT, TURF_GIFTS } from '@/fragments/turfGift'
import { ME } from '@/fragments/users'
import { giftPeriodPhrase, giftPeriodWord } from '@/lib/turfGift/copy'
import { piconerosToMXmr } from '@/lib/format'
import TerritoryForm from './territory-form'
import { useToast } from './toast'
import styles from './turf-gift.module.css'

const day = date => new Date(date).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })
const tierLabel = { MONTHLY: 'monthly owner', YEARLY: 'yearly owner', ONCE: 'lifetime owner' }

export default function TurfGiftList ({ gifts }) {
  if (!gifts.length) {
    return <p className='text-muted mt-4'>You don't have any turf gifts right now.</p>
  }
  return (
    <div className='d-flex flex-column gap-4 mt-3'>
      {gifts.map(gift => <TurfGiftCard key={gift.id} gift={gift} />)}
    </div>
  )
}

function Voucher ({ gift }) {
  return (
    <div className={styles.voucher}>
      <div>
        <div className={styles.kicker}>{gift.ownerTier ? tierLabel[gift.ownerTier] : gift.campaign.name}</div>
        <div className={styles.value}>{giftPeriodPhrase(gift.billingType).replace(/^a /, '1 ')}</div>
        <div className='text-muted small'>
          worth {piconerosToMXmr(BigInt(gift.periodFeePiconeros))} · {gift.state === 'CLAIMABLE' ? `claim by ${day(gift.campaign.expiresAt)}` : gift.state.toLowerCase()}
        </div>
      </div>
    </div>
  )
}

function TurfGiftCard ({ gift }) {
  return (
    <section>
      <h2 className='fs-5 mb-1'>{gift.campaign.name}</h2>
      <p className='text-muted mb-2'>{gift.campaign.message}</p>
      <Voucher gift={gift} />
      {gift.state === 'CLAIMABLE' && <ClaimOptions gift={gift} />}
      {gift.state === 'CLAIMED' && <Claimed gift={gift} />}
      {gift.state === 'EXPIRED' && <p className='text-muted mt-2'>This gift expired on {day(gift.campaign.expiresAt)}.</p>}
      {gift.state === 'REVOKED' && <p className='text-muted mt-2'>This gift was withdrawn.</p>}
    </section>
  )
}

function Claimed ({ gift }) {
  return (
    <p className='mt-2 mb-0'>
      Claimed on {day(gift.redeemedAt)}:{' '}
      {gift.choice === 'EXTEND'
        ? <>added {giftPeriodPhrase(gift.billingType).replace(/^a free /, 'a ')} to <Link href={`/~${gift.subName}`}>~{gift.subName}</Link>.</>
        : <>started <Link href={`/~${gift.subName}`}>~{gift.subName}</Link>.</>}
    </p>
  )
}

function ClaimOptions ({ gift }) {
  const canExtend = gift.campaign.choices.includes('EXTEND') && gift.extendable.length > 0
  const canCreate = gift.campaign.choices.includes('NEW_TURF')
  const [choice, setChoice] = useState(canExtend ? 'EXTEND' : 'NEW_TURF')
  const [target, setTarget] = useState(gift.extendable[0]?.name)
  const [founding, setFounding] = useState(false)
  const [claimTurfGift, { loading }] = useMutation(CLAIM_TURF_GIFT, { refetchQueries: [TURF_GIFTS, ME] })
  const toaster = useToast()
  const word = giftPeriodWord(gift.billingType)
  const selected = gift.extendable.find(t => t.name === target)
  // the campaign allows extending, but none of the user's turfs can take it now
  const blocked = gift.campaign.choices.includes('EXTEND') && !canExtend
  const lifetimeOnly = gift.unextendable.length > 0 && gift.unextendable.every(t => t.reason.startsWith('lifetime'))

  if (founding) {
    return (
      <div className='mt-3'>
        <h3 className='fs-6'>Start your gift turf</h3>
        <TerritoryForm gift={gift} onClaimed={name => toaster.success(`~${name} is yours`)} />
        <Button variant='link' className='p-0' onClick={() => setFounding(false)}>back to options</Button>
      </div>
    )
  }

  const extend = async () => {
    try {
      await claimTurfGift({ variables: { giftId: gift.id, choice: 'EXTEND', subName: target } })
      toaster.success(`added a ${word} to ~${target}`)
    } catch (err) {
      toaster.danger(err.message)
    }
  }

  return (
    <div className='d-flex flex-column gap-2 mt-3'>
      {blocked && (gift.billingType === 'ONCE' && canCreate
        ? <p className='text-muted small mb-0'>A lifetime gift starts a new turf.</p>
        : lifetimeOnly && canCreate
          ? <p className='text-muted small mb-0'>Lifetime turfs never renew, so there's nothing to extend. Your {word} goes to a new turf.</p>
          : (
            <div className='text-muted small'>
              {gift.unextendable.length
                ? <>None of your turfs can take this gift right now:<ul className='mb-0'>{gift.unextendable.map(t => <li key={t.name}>~{t.name}: {t.reason}</li>)}</ul></>
                : <>You don't own a turf this gift can extend.</>}
            </div>))}
      {canExtend &&
        <label className={`${styles.option} ${choice === 'EXTEND' ? styles.selected : ''}`}>
          <Form.Check type='radio' name={`gift-${gift.id}`} checked={choice === 'EXTEND'} onChange={() => setChoice('EXTEND')} label={<strong>Extend a turf you own</strong>} />
          <span className='text-muted small'>Adds one {word} to its paid period. It keeps its own billing plan.</span>
          {choice === 'EXTEND' &&
            <>
              {gift.extendable.length > 1
                ? (
                  <Form.Select size='sm' className='mt-2' value={target} onChange={e => setTarget(e.target.value)} aria-label='turf to extend'>
                    {gift.extendable.map(t => <option key={t.name} value={t.name}>~{t.name} ({t.billingType.toLowerCase()})</option>)}
                  </Form.Select>)
                : <span className='mt-1'>~{target}</span>}
              {selected &&
                <span className='small mt-1'>
                  paid until {selected.billPaidUntil ? day(selected.billPaidUntil) : 'now'} → <Badge bg='success'>{day(selected.extendedUntil)}</Badge>
                </span>}
            </>}
        </label>}
      {canCreate &&
        <label className={`${styles.option} ${choice === 'NEW_TURF' ? styles.selected : ''}`}>
          <Form.Check type='radio' name={`gift-${gift.id}`} checked={choice === 'NEW_TURF'} onChange={() => setChoice('NEW_TURF')} label={<strong>Start a new turf</strong>} />
          <span className='text-muted small'>
            {gift.billingType === 'ONCE'
              ? 'A lifetime turf with no renewals.'
              : `Your first ${word} is free. After that it renews at ${piconerosToMXmr(BigInt(gift.periodFeePiconeros))} a ${word}, or lapses if you don't renew.`}
          </span>
        </label>}
      <div>
        {choice === 'EXTEND'
          ? <Button variant='secondary' disabled={loading || !target} onClick={extend}>Add a {word} to ~{target}</Button>
          : canCreate && <Button variant='secondary' onClick={() => setFounding(true)}>Choose a name</Button>}
      </div>
      <p className='text-muted small mb-0'>Your gift expires if you don't claim it by {day(gift.campaign.expiresAt)}.</p>
    </div>
  )
}

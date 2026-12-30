import { useEffect, useContext, createContext, useState, useCallback, useMemo } from 'react'
import Table from 'react-bootstrap/Table'
import ActionTooltip from './action-tooltip'
import Info from './info'
import styles from './fee-button.module.css'
import { gql } from '@apollo/client'
import { useQuery } from '@apollo/client/react'
import { FAST_POLL_INTERVAL_MS, SSR } from '@/lib/constants'
import { useSiteSettings } from './site-settings'
import { piconerosToMXmr } from '@/lib/format'
import { MAX_TURF_PREMIUM_PICONEROS, effectivePremiumPiconeros } from '@/lib/turfPremium'
import { useMe } from './me'
import AnonIcon from '@/svgs/spy-fill.svg'
import { useShowModal } from './modal'
import Link from 'next/link'
import { SubmitButton } from './form'

const FeeButtonContext = createContext()

// Whether the viewer's next reply is free: a free reply left AND no free-reply
// cooldown running (server-computed freeReplyAvailable; the cooldown end time
// is deliberately never sent, so nothing here can show a countdown).
function freeReplyNow (me) {
  return !!me?.privates?.freeReplyAvailable
}

// The turf owner's adjustment to the site-wide fee: a premium adds, a discount
// subtracts. Its own receipt line keeps the breakdown honest — both _ lines
// add, and the * escalation/anon lines scale the combined total.
function turfAdjustmentLines (adjustmentPiconeros) {
  if (adjustmentPiconeros > 0n) {
    return {
      turfPremium: {
        term: `+ ${piconerosToMXmr(adjustmentPiconeros)}`,
        label: 'turf owner premium',
        op: '_',
        modifier: (cost) => cost + Number(adjustmentPiconeros / 1000n)
      }
    }
  }
  if (adjustmentPiconeros < 0n) {
    return {
      turfDiscount: {
        term: `\u2212 ${piconerosToMXmr(-adjustmentPiconeros)}`,
        label: 'turf owner discount',
        op: '_',
        modifier: (cost) => cost + Number(adjustmentPiconeros / 1000n)
      }
    }
  }
  return {}
}

// amaFree: the viewer hosts an official AMA and this is its post or a reply
// in its thread, which the server makes free.
export function postCommentBaseLineItems ({ comment = false, bio = false, me, subs = [], siteSettings, amaFree = false }) {
  if (!siteSettings) return {}
  if (amaFree && me) {
    return {
      baseCost: {
        term: 1,
        label: comment ? 'comment' : 'post',
        op: '_',
        modifier: (cost) => cost + 1,
        allowFreebies: true,
        isComment: comment,
        ownerFree: true
      }
    }
  }
  // Anonymous post and reply multipliers come from the server's public settings.
  const anonMultiplier = comment ? siteSettings.anonCommentFeeMultiplier : siteSettings.anonPostFeeMultiplier
  const anonCharge = me
    ? {}
    : {
        anonCharge: {
          term: `x ${anonMultiplier}`,
          label: 'anon mult',
          op: '*',
          modifier: (cost) => cost * anonMultiplier
        }
      }

  // Comments and bios: free while the daily freebie quota lasts (bios are
  // always freebies); beyond the quota each comment costs the flat comment fee
  // (the commentFeePiconeros config knob) to the platform rewards wallet.
  if (comment || bio) {
    const nonOwnedSubs = me ? subs.filter(s => Number(s.userId) !== Number(me.id)) : subs
    const ownerFree = subs.length > 0 && nonOwnedSubs.length === 0
    const freebie = ownerFree || !comment || freeReplyNow(me)
    const commentFee = me?.privates?.commentFeePiconeros
      ? BigInt(me.privates.commentFeePiconeros)
      : (me ? 0n : BigInt(siteSettings.commentFeePiconeros))
    if (freebie) {
      return {
        baseCost: {
          term: 1,
          label: comment ? 'comment' : 'post',
          op: '_',
          modifier: (cost) => cost + 1,
          allowFreebies: true,
          isComment: comment,
          ownerFree
        },
        ...anonCharge
      }
    }
    if (commentFee <= 0n) return { ...anonCharge }
    // the comment fee is FLAT: a replier's cost never scales with how many
    // turfs the root post's author chose to post to (ownerFree above already
    // waived it when the replier owns every turf in the thread). The owner's
    // adjustment follows the root's single non-owned turf (its home turf) and
    // is quoted only when that turf's fees go to its owner.
    const commentAdjustment = nonOwnedSubs.length === 1 && nonOwnedSubs[0]?.feesToOwner
      ? effectivePremiumPiconeros(nonOwnedSubs[0].commentPremiumPiconeros, commentFee, siteSettings.maxTurfPremiumPiconeros ?? MAX_TURF_PREMIUM_PICONEROS, 'comment')
      : 0n
    return {
      commentFee: {
        term: `+ ${piconerosToMXmr(commentFee)}`,
        label: 'comment fee',
        // base line so the itemRepetition multiplier (op '*') scales it
        // server-side too: 0.0006 x 1.5^n (sortHelper runs _ first, then * and /)
        op: '_',
        modifier: (cost) => cost + Number(commentFee / 1000n),
        allowFreebies: false,
        isComment: comment
      },
      ...turfAdjustmentLines(commentAdjustment),
      ...anonCharge
    }
  }

  // Posts: the StasherNews posting fee is a flat on-chain Monero payment to the
  // platform rewards wallet: 0.001 XMR once the month's free
  // post is spent. Legacy per-turf baseCost lines are denominated
  // in sats and would misquote the fee, so posts render a single postingFee line
  // (or no lines at all when the author posts free).
  // Turf owners post free when ALL selected turfs are owned.
  const postNonOwned = me ? subs.filter(s => Number(s.userId) !== Number(me.id)) : subs
  const postOwnerFree = subs.length > 0 && postNonOwned.length === 0
  if (postOwnerFree) {
    return {
      baseCost: {
        term: 1,
        label: 'post',
        op: '_',
        modifier: (cost) => cost + 1,
        allowFreebies: true,
        isComment: false,
        ownerFree: true
      }
    }
  }

  const feePiconeros = me
    ? (me.privates?.postingFeeRequired ? BigInt(me.privates.postingFeePiconeros || 0) : 0n)
    : BigInt(siteSettings.postingFeeFloorPiconeros)
  const freePostsLeft = me?.privates?.freePostsLeft ?? 0
  if (me && !me.privates?.postingFeeRequired && freePostsLeft > 0) {
    return {
      baseCost: {
        term: 1,
        label: 'post',
        op: '_',
        modifier: (cost) => cost + 1,
        allowFreebies: true,
        isComment: false
      },
      ...anonCharge
    }
  }
  const postMultiplier = subs.length === 0 ? 1 : postNonOwned.length
  // Turf owner adjustment: an adjustment rides only the owner-direct leg,
  // which needs exactly one non-owned turf whose fees go to its owner —
  // cross-posts and rewards-pool turfs quote the plain floor, mirroring the
  // server charge. It is shown as its own receipt line so the breakdown
  // explains why the total differs from the posting fee. Free posts return
  // above — an adjustment never makes a free post cost anything. (Posts with
  // upload fees also take the platform leg, but their fee is unknown until
  // submit.)
  const postAdjustmentPiconeros = postNonOwned.length === 1 && postNonOwned[0]?.feesToOwner
    ? effectivePremiumPiconeros(postNonOwned[0].postPremiumPiconeros, feePiconeros, siteSettings.maxTurfPremiumPiconeros ?? MAX_TURF_PREMIUM_PICONEROS, 'post')
    : 0n
  const platformFeePiconeros = feePiconeros * BigInt(postMultiplier)
  const scaledFeePiconeros = platformFeePiconeros + postAdjustmentPiconeros
  if (scaledFeePiconeros <= 0n) return {}

  return {
    postingFee: {
      term: `+ ${piconerosToMXmr(platformFeePiconeros)}`,
      label: postMultiplier > 1 ? `posting fee \u00d7 ${postMultiplier} turfs` : 'posting fee',
      // base line so the itemRepetition multiplier (op '*') scales it. The
      // modifier ADDS to the accumulator (not absolute) because the owner
      // adjustment below is a second _ line — the provider's total reduce is
      // assign-style (modifier(acc)), so an absolute modifier would overwrite
      // the adjustment's contribution instead of summing it.
      op: '_',
      modifier: (cost) => cost + Number(platformFeePiconeros / 1000n),
      allowFreebies: false,
      isComment: false
    },
    // the turf owner adjustment is a separate charge (on a premium, 100% goes
    // to the owner; on a discount, it comes out of the owner's share) on top
    // of the platform posting fee — its own base line keeps the receipt
    // breakdown honest; both _ lines add, and the * escalation/anon lines
    // scale the combined total.
    ...turfAdjustmentLines(postAdjustmentPiconeros),
    ...anonCharge
  }
}

export function postCommentUseRemoteLineItems ({ parentId, subs = [], amaFree = false } = {}) {
  const query = parentId
    ? gql`{ itemRepetition(parentId: "${parentId}") }`
    : gql`{ itemRepetition }`

  return function useRemoteLineItems () {
    const { me } = useMe()
    const siteSettings = useSiteSettings()
    const [line, setLine] = useState({})

    const { data } = useQuery(query, SSR ? {} : { pollInterval: FAST_POLL_INTERVAL_MS, nextFetchPolicy: 'cache-and-network' })

    const nonOwnedSubs = me ? subs.filter(s => Number(s.userId) !== Number(me.id)) : subs
    const multiplier = subs.length === 0 ? 1 : nonOwnedSubs.length

    useEffect(() => {
      const repetition = data?.itemRepetition
      // only show the x1.5^n line when a fee actually applies: an item past its
      // free allowance (1 reply/day, 1 post/month for everyone). Free replies
      // (base 1) and free posts must never be multiplied.
      const feeApplies = multiplier > 0 && (parentId
        ? !freeReplyNow(me)
        : !!me?.privates?.postingFeeRequired)
      if (!repetition || !feeApplies || !siteSettings || amaFree) return setLine({})
      const factor = siteSettings.spamEscalationNumerator / siteSettings.spamEscalationDenominator
      setLine({
        itemRepetition: {
          term: <>x {factor}<sup>{repetition}</sup></>,
          label: <>{repetition} {parentId ? 'repeat or self replies' : 'posts'} in {siteSettings.itemSpamIntervalMinutes}m</>,
          op: '*',
          modifier: (cost) => cost * Math.pow(
            factor,
            repetition
          )
        }
      })
    }, [data?.itemRepetition, me?.privates?.freeCommentsLeft, me?.privates?.freeReplyAvailable, me?.privates?.postingFeeRequired, multiplier, siteSettings])

    return line
  }
}

// The freebie base-cost line is an accumulator sentinel: it makes the button
// read "free" but is never charged on-chain. Exclude its unit from the quoted
// total so a freebie post carrying paid upload fees quotes exactly those fees.
export const payableFeeTotal = (baseCostLine, total) =>
  baseCostLine?.allowFreebies === true ? total - baseCostLine.modifier(0) : total

function sortHelper (a, b) {
  if (a.op === '_') {
    return -1
  } else if (b.op === '_') {
    return 1
  } else if (a.op === '*' || a.op === '/') {
    if (b.op === '*' || b.op === '/') {
      return 0
    }
    // a is higher precedence
    return -1
  } else {
    if (b.op === '*' || b.op === '/') {
      // b is higher precedence
      return 1
    }

    // postive first
    if (a.op === '+' && b.op === '-') {
      return -1
    }
    if (a.op === '-' && b.op === '+') {
      return 1
    }
    // both are + or -
    return 0
  }
}

const DEFAULT_BASE_LINE_ITEMS = {}
const DEFAULT_USE_REMOTE_LINE_ITEMS = () => null

export function applicableFeeLines (lines) {
  if (!lines.uploadFees || lines.uploadFees.omit) return lines
  const result = { ...lines }
  delete result.turfDiscount
  delete result.turfPremium
  return result
}

export function FeeButtonProvider ({ baseLineItems = DEFAULT_BASE_LINE_ITEMS, useRemoteLineItems = DEFAULT_USE_REMOTE_LINE_ITEMS, children }) {
  const [lineItems, setLineItems] = useState({})
  const [disabledReasons, setDisabledReasons] = useState(() => new Set())
  const { me } = useMe()

  const remoteLineItems = useRemoteLineItems()

  // sets a submit disabled reason
  const setDisabled = useCallback((key, value) => {
    setDisabledReasons(prev => {
      const hasKey = prev.has(key)
      // avoid re-renders if the value is the same
      if (value === hasKey) return prev

      const next = new Set(prev)
      value ? next.add(key) : next.delete(key)
      return next
    })
  }, [])

  const mergeLineItems = useCallback((newLineItems) => {
    setLineItems(lineItems => ({
      ...lineItems,
      ...newLineItems
    }))
  }, [setLineItems])

  const value = useMemo(() => {
    const lines = applicableFeeLines({ ...baseLineItems, ...lineItems, ...remoteLineItems })
    const total = Object.values(lines).sort(sortHelper).reduce((acc, { modifier }) => modifier(acc), 0)

    // Find base cost line item (could be 'baseCost' or '*-baseCost' for territories)
    const baseCostLine = Object.values(lines).find(line => line.op === '_' && line.allowFreebies !== undefined)

    // Freebies: there's only a base cost (no extra line items), the item type
    // allows freebies (comments/bios), and — for comments — the user has free
    // comments left today. Posting free is the default; the user's balance
    // is irrelevant because the platform is non-custodial with no credits,
    // so there is no "can't afford" gate.
    const freeCommentsLeft = me?.privates?.freeCommentsLeft ?? 0
    const freePostsLeft = me?.privates?.freePostsLeft ?? 0
    const freePostCredits = me?.privates?.freePostCredits ?? 0
    const isComment = baseCostLine?.isComment
    const free = me &&
      total === baseCostLine?.modifier(0) &&
      baseCostLine?.allowFreebies &&
      (baseCostLine?.ownerFree || !isComment || freeReplyNow(me))
    return {
      lines,
      merge: mergeLineItems,
      total,
      payableTotal: payableFeeTotal(baseCostLine, total),
      disabled: disabledReasons.size > 0,
      disabledReasons,
      setDisabled,
      free,
      freeCommentsLeft: isComment ? freeCommentsLeft : null,
      freePostsLeft: isComment === false ? freePostsLeft : null,
      freePostCredits: isComment === false ? freePostCredits : null
    }
  }, [me, me?.privates?.freeCommentsLeft, me?.privates?.freeReplyAvailable, me?.privates?.freePostsLeft, me?.privates?.freePostCredits, baseLineItems, lineItems, remoteLineItems, mergeLineItems, disabledReasons, setDisabled])

  return (
    <FeeButtonContext.Provider value={value}>
      {children}
    </FeeButtonContext.Provider>
  )
}

export function useFeeButton () {
  const context = useContext(FeeButtonContext)
  return context
}

export function FreebieDialog ({ freeCommentsLeft, freePostsLeft, freePostCredits }) {
  return (
    <>
      <div className='fw-bold'>this one is on us</div>
      <ul className='mt-2'>
        <li>Free items are visible like any other, and earn real XMR tips.</li>
        {freeCommentsLeft !== null && (
          <li>You have {freeCommentsLeft} free comment{freeCommentsLeft !== 1 ? 's' : ''} left.</li>
        )}
        {freePostsLeft !== null && (
          <li>You have {freePostsLeft} free post{freePostsLeft !== 1 ? 's' : ''} left this month{freePostCredits > 0 ? ` (${freePostCredits} banked from streaks)` : ''}.</li>
        )}
      </ul>
    </>
  )
}

// The fee total is accumulated in legacy-sat units (1 sat = 1000 piconeros)
// and the x1.5^n spam escalation makes it fractional (e.g. 1e6 * 1.5^7 =
// 17085937.5). The server rounds the actual fee to whole piconeros
// (escalatedFeePiconeros); round the display the same way instead of letting
// BigInt(fractional) throw.
export function legacySatsToPiconeros (total) {
  return BigInt(Math.round(total || 0)) * 1000n
}

export default function FeeButton ({ ChildButton = SubmitButton, variant, text, disabled }) {
  const { me } = useMe()
  const { lines, total, payableTotal, disabled: ctxDisabled, free, freeCommentsLeft, freePostsLeft, freePostCredits } = useFeeButton()
  const feeText = free
    ? 'free'
    : payableTotal > 0
      ? piconerosToMXmr(legacySatsToPiconeros(payableTotal))
      : undefined
  disabled ||= ctxDisabled

  return (
    <div className={styles.feeButton}>
      <ActionTooltip overlayText={!free && total === 1 ? piconerosToMXmr(1000n) : feeText}>
        <ChildButton
          variant={variant} disabled={disabled}
          appendText={feeText}
          submittingText={free || !feeText ? undefined : 'paying...'}
        >{text}
        </ChildButton>
      </ActionTooltip>
      {!me && <AnonInfo />}
      {(free && <Info><FreebieDialog freeCommentsLeft={freeCommentsLeft} freePostsLeft={freePostsLeft} freePostCredits={freePostCredits} /></Info>) ||
       (payableTotal > 0 && <Info><Receipt lines={lines} total={payableTotal} /></Info>)}
    </div>
  )
}

function Receipt ({ lines, total }) {
  return (
    <Table className={styles.receipt} borderless size='sm'>
      <tbody>
        {Object.entries(lines).sort(([, a], [, b]) => sortHelper(a, b)).map(([key, { term, label, omit, allowFreebies }]) => (
          !omit && allowFreebies !== true &&
            <tr key={key}>
              <td>{term}</td>
              <td align='right' className='font-weight-light'>{label}</td>
            </tr>))}
      </tbody>
      <tfoot>
        <tr>
          <td className='fw-bold'>{piconerosToMXmr(legacySatsToPiconeros(total))}</td>
          <td align='right' className='font-weight-light'>total fee</td>
        </tr>
      </tfoot>
    </Table>
  )
}

function AnonInfo () {
  const showModal = useShowModal()

  return (
    <AnonIcon
      className='ms-2 fill-theme-color pointer' height={22} width={22}
      onClick={
        (e) =>
          showModal(onClose =>
            <div><div className='fw-bold text-center'>You are posting without an account</div>
              <ol className='my-3'>
                <li>You'll pay by invoice</li>
                <li>Your content will be content-joined (get it?!) under the <Link href='/anon' target='_blank'>@anon</Link> account</li>
                <li>Any XMR your content earns will go toward <Link href='/rewards' target='_blank'>rewards</Link></li>
                <li>We won't be able to notify you when you receive replies</li>
              </ol>
              <small className='text-center fst-italic text-muted'>btw if you don't need to be anonymous, posting is cheaper with an account</small>
            </div>)
      }
    />
  )
}

import Link from 'next/link'
import { useRouter } from 'next/router'
import { useCallback, useEffect, useState } from 'react'
import Badge from 'react-bootstrap/Badge'
import Button from 'react-bootstrap/Button'
import Dropdown from 'react-bootstrap/Dropdown'
import Countdown from './countdown'
import { isPendingFeeItem, shouldShowItemPaidAt } from '@/lib/pay-in'
import PendingFeeBadge from './pending-fee-badge'
import PayPostingFeeButton from './pay-posting-fee-button'
import BountyFundingView from './bounty-funding-view'
import { numWithUnits, piconerosToMXmr } from '@/lib/format'
import { bountyPiconerosOf, bountyStatusWord } from '@/lib/bounty'
import { newComments, commentsViewedAt } from '@/lib/new-comments'
import { timeSince } from '@/lib/time'
import { DeleteDropdownItem } from './delete'
import styles from './item.module.css'
import { useMe } from './me'
import DontLikeThisDropdownItem from './dont-link-this'
import BookmarkDropdownItem from './bookmark'
import SubscribeDropdownItem from './subscribe'
import { CopyLinkDropdownItem, CrosspostDropdownItem } from './share'
import { canQuote, QuoteActions } from './quote-button'
import Badges from './badge'
import { useSiteSettings } from './site-settings'
import { RepostDropdownItem } from './repost'
import { isNostrEnabled } from '@/lib/nostrFeatures'
import ActionDropdown from './action-dropdown'
import MuteDropdownItem from './mute'
import { DropdownItemUpVote } from './upvote'
import { useRoot } from './root'
import { MuteSubDropdownItem, PinSubDropdownItem } from './territory-header'
import { ownedPinTurfs, hasAnyPin } from '@/lib/turf-pins'
import TurfPinDropdownItem from './turf-pin-dropdown-item'
import UserPopover from './user-popover'
import useQrPayIn from './payIn/hooks/use-qr-pay-in'
import { useToast } from './toast'
import { useShowModal } from './modal'
import classNames from 'classnames'
import SubPopover from './sub-popover'
import useCanEdit from './use-can-edit'
import { getFailedRetryPayIn, runManualRetry, useRetryPayIn } from './payIn/hooks/use-retry-pay-in'
import { isAutoRetryEligiblePayIn } from './payIn/hooks/use-auto-retry-pay-ins'
import { gql } from '@apollo/client'
import { useBranding } from './territory-branding'
import LinkExternal from '@/svgs/link-external.svg'

function itemTitle (item) {
  let title = ''
  title += numWithUnits(item.upvotes, {
    abbreviate: false,
    unitSingular: 'tipper',
    unitPlural: 'tippers'
  })
  if (Number(item.piconeros)) {
    title += ` \\ ${piconerosToMXmr(BigInt(Number(item.piconeros)), 1)} stashed`
  }
  if (item.boost) {
    title += ` \\ ${numWithUnits(item.boost, { abbreviate: false, unitSingular: 'boost', unitPlural: 'boost' })}`
  }
  if (item.cost) {
    title += ` \\ ${numWithUnits(item.cost, { abbreviate: false, unitSingular: 'cost', unitPlural: 'cost' })}`
  }
  if (item.downPiconeros) {
    title += ` \\ ${piconerosToMXmr(BigInt(item.downPiconeros), 1)} downvoted`
  }
  if (item.mePiconeros || item.meDontLikePiconeros || item.meAnonPiconeros) {
    const satSources = []
    if (item.meAnonPiconeros || Number(item.mePiconeros || 0) > 0) {
      satSources.push(`${piconerosToMXmr(BigInt(Number(item.mePiconeros || 0) + Number(item.meAnonPiconeros || 0)), 1)}`)
    }
    if (item.meDontLikePiconeros) {
      satSources.push(`${piconerosToMXmr(BigInt(item.meDontLikePiconeros), 1)}`)
    }
    if (satSources.length) {
      title += ` (${satSources.join(' & ')} from me)`
    }
  }
  return title
}

export default function ItemInfo ({
  item, full, commentsText = 'comments',
  commentTextSingular = 'comment', className, embellishUser, extraInfo, edit, toggleEdit, editText,
  onQuoteReply, extraBadges, nested, pinPosition = null, showActionDropdown = true, showUser = true,
  setDisableRetry, disableRetry, updatePayIn
}) {
  const { me } = useMe()
  const branding = useBranding()
  const siteSettings = useSiteSettings()
  const router = useRouter()
  const showModal = useShowModal()
  const [hasNewComments, setHasNewComments] = useState(false)
  const [actionsOpen, setActionsOpen] = useState(false)
  const root = useRoot()
  // XXX sub controls mute options for territory founders
  // so we only expose it if there's only one sub
  const subs = item?.subs || root?.subs
  const sub = subs?.length === 1 ? subs[0] : undefined
  const [canEdit, setCanEdit, editThreshold, editMode] = useCanEdit(item)

  useEffect(() => {
    if (!full) {
      setHasNewComments(newComments(item))
    }
  }, [item])

  // every owned turf this post belongs to gets its own explicit pin action;
  // OPs pin root replies in their post through the legacy mutation
  const isPost = !item.parentId
  const canFundBounty = full && item.mine && !item.deletedAt && !isPendingFeeItem(item) &&
    Number(item.bountyPiconeros) > 0 && ['UNFUNDED', 'PENDING_FUNDING'].includes(item.bountyStatus)
  const pinTurfs = isPost ? ownedPinTurfs(item, me) : []
  const myPost = (me && root && Number(me.id) === Number(root.user.id))
  const rootReply = item.path.split('.').length === 2
  const canPinReply = !isPost && myPost && rootReply
  // the pin icon only shows for THIS feed's pin (passed down) or a global
  // no-turf pin; a post pinned in another turf renders as an ordinary card
  const isPinnedPost = isPost && (pinPosition != null || (!item.subNames && Boolean(item.position)))
  const isPinnedSubReply = !isPost && item.position && !item.subNames
  const meSats = (me ? item.mePiconeros : item.meAnonPiconeros) || 0
  const satsFilter = me
    ? (isPost ? me.privates?.postsPiconerosFilter : me.privates?.commentsPiconerosFilter)
    : (isPost ? siteSettings?.defaultPostsFilterPiconeros : siteSettings?.defaultCommentsFilterPiconeros)
  const isDesperado = !item.mine && item.downPiconeros > 0 &&
    satsFilter != null && (item.netInvestment ?? 0) < satsFilter

  const bountyStatusText = item.bountyStatus === 'AWARDED' && item.bountyWinnerCommentId
    ? <Link href={`/items/${item.bountyWinnerCommentId}`}>awarded to {item.bountyWinnerName || 'a comment'}</Link>
    : bountyStatusWord(item.bountyStatus)

  return (
    <div className={className || `${styles.other}`}>
      {!isPinnedPost && !(isPinnedSubReply && !full) &&
        <>
          <span title={itemTitle(item)}>
            {piconerosToMXmr(BigInt(Number(item.piconeros) + Number(item.boost) + Number(item.cost) * 1000), 1)}
          </span>
          {Number(item.downPiconeros) > 0 &&
            <span className='text-danger'> -{piconerosToMXmr(BigInt(item.downPiconeros), 1)}</span>}
          <span> \ </span>
        </>}
      <Link
        href={`/items/${item.id}`} onClick={(e) => {
          const viewedAt = commentsViewedAt(item.id)
          if (viewedAt) {
            e.preventDefault()
            router.push(
              `/items/${item.id}?commentsViewedAt=${viewedAt}`,
              `/items/${item.id}`)
          }
        }} title={`${piconerosToMXmr(BigInt(Number(item.commentPiconeros) + Number(item.commentCost) * 1000 + Number(item.commentBoost)))} (${item.commentPiconeros} stashed \\ ${item.commentCost} cost \\ ${item.commentBoost} boost)`} className='text-reset position-relative'
      >
        {numWithUnits(item.ncomments, {
          abbreviate: false,
          unitPlural: commentsText,
          unitSingular: commentTextSingular
        })}
        {hasNewComments &&
          <span className={styles.notification}>
            <span className='invisible'>{' '}</span>
          </span>}
      </Link>
      <span> \ </span>
      <span>
        {showUser &&
          <Link href={`/${item.user.name}`}>
            <UserPopover name={item.user.name}>@{item.user.name}</UserPopover>
            <Badges badgeClassName='fill-grey' spacingClassName='ms-xs' height={12} width={12} user={item.user} bot={item.apiKey} />
            {embellishUser}
          </Link>}
        <span> </span>
        <Link href={`/items/${item.id}`} title={item.payIn?.payInStateChangedAt || item.createdAt} className='text-reset' suppressHydrationWarning>
          {timeSince(new Date(item.payIn?.payInStateChangedAt || item.createdAt))}
        </Link>
        {item.prior &&
          <>
            <span> \ </span>
            <Link href={`/items/${item.prior}`} className='text-reset'>
              yesterday
            </Link>
          </>}
      </span>
      {/* XXX: ideally we would use the proxy middleware to handle external subnames, but it would break local dev: https://github.com/vercel/next.js/issues/44482 */}
      {item.subNames?.map(subName => {
        const isExternal = branding && (subName !== branding.subName)
        const href = branding ? (isExternal ? `${process.env.NEXT_PUBLIC_URL}/~${subName}` : '/') : `/~${subName}`

        return (
          <SubPopover key={subName} sub={subName}>
            <Link href={href} target={isExternal ? '_blank' : undefined} rel={isExternal ? 'noopener noreferrer' : undefined}>
              {' '}<Badge className={styles.newComment} bg={null}>{subName} {isExternal && <LinkExternal width={10} height={10} />}</Badge>
            </Link>
          </SubPopover>
        )
      })}
      <PendingFeeBadge item={item} />
      {Number(item.bountyPiconeros) > 0 &&
        <span>
          {' '}<Badge className={`${styles.newComment} bountyBadge`} bg={null}>bounty {piconerosToMXmr(bountyPiconerosOf(item.bountyPiconeros))} · {bountyStatusText}</Badge>
        </span>}
      {item.bountyAwardedAt &&
        <span>
          {' '}<Badge className={`${styles.newComment} bountyBadge`} bg={null}>bounty winner{root?.bountyPiconeros ? ` · ${piconerosToMXmr(bountyPiconerosOf(root.bountyPiconeros))}` : ''}</Badge>
        </span>}
      {sub?.nsfw &&
        <Badge className={styles.newComment} bg={null}>nsfw</Badge>}
      {item.ama &&
        <span>
          {' '}<Badge className={`${styles.newComment} amaBadge`} bg={null}>official AMA{item.ama.status === 'LIVE' ? ' · live' : ''}</Badge>
        </span>}
      {item.amaAnswered &&
        <span>
          {' '}<Badge className={`${styles.newComment} amaAnsweredBadge`} bg={null}>answered</Badge>
        </span>}
      {item.freebie && !item.position &&
        <Link href='/new/freebies'>
          {' '}<Badge className={styles.newComment} bg={null}>freebie</Badge>
        </Link>}
      {isDesperado &&
        <span
          role='button' onClick={() => showModal((onClose) => <ItemDetails item={item} me={me} />)}
        >
          {' '}<Badge className={styles.newComment} bg={null}>-{piconerosToMXmr(BigInt(item.downPiconeros || 0))}</Badge>
        </span>}
      {extraBadges}
      <PayPostingFeeButton item={item} />
      {canFundBounty &&
        <>{' '}
          <Button
            size='sm' variant='outline-success'
            onClick={() => showModal((onClose) => <BountyFundingView postId={item.id} amountPiconeros={bountyPiconerosOf(item.bountyPiconeros)} onClose={onClose} />)}
          >
            fund bounty
          </Button>
        </>}
      {
        showActionDropdown &&
          <>
            <EditInfo
              item={item} edit={edit} canEdit={canEdit}
              setCanEdit={setCanEdit} toggleEdit={toggleEdit} editText={editText} editThreshold={editThreshold} editMode={editMode}
            />
            {item.payIn && <PayInInfo item={item} updatePayIn={updatePayIn} disableRetry={disableRetry} setDisableRetry={setDisableRetry} />}
            <ActionDropdown onToggle={setActionsOpen}>
              <CopyLinkDropdownItem item={item} />
              <InfoDropdownItem item={item} />
              {(item.parentId || item.text) && onQuoteReply &&
                <Dropdown.Item onClick={onQuoteReply}>quote reply</Dropdown.Item>}
              {item.parentId && canQuote(item) && <QuoteActions item={item} open={actionsOpen} />}
              {me && item.mine && !item.parentId && !item.bio && !item.isJob && !item.deletedAt && (item.subNames?.length ?? 0) < siteSettings?.maxItemTurfs &&
                <RepostDropdownItem item={item} />}
              {me && <BookmarkDropdownItem item={item} />}
              {me && <SubscribeDropdownItem item={item} />}
              {item.otsHash &&
                <Link href={`/items/${item.id}/ots`} className='text-reset dropdown-item'>
                  opentimestamp
                </Link>}
              {(siteSettings?.nostrEnabled || isNostrEnabled(me?.privates?.authMethods)) && item?.noteId && (
                <Dropdown.Item onClick={() => window.open(`https://njump.me/${item.noteId}`, '_blank', 'noopener,noreferrer,nofollow')}>
                  nostr note
                </Dropdown.Item>
              )}
              {(siteSettings?.nostrEnabled || isNostrEnabled(me?.privates?.authMethods)) && item && item.mine && !item.noteId && !item.isJob && !item.parentId && !item.deletedAt && !item.bio && !isPendingFeeItem(item) && (Number(item.bountyPiconeros) <= 0 || ['FUNDED', 'AWARDED', 'EXPIRED', 'REFUNDED', 'ROLLED_OVER'].includes(item.bountyStatus)) &&
                <CrosspostDropdownItem item={item} />}
              {me && !item.mine && !item.deletedAt &&
            (item.meDontLikePiconeros > meSats
              ? <DropdownItemUpVote item={item} />
              : <DontLikeThisDropdownItem item={item} />)}
              {item.mine && item.payIn?.id &&
                <>
                  <hr className='dropdown-divider' />
                  <Link href={`/transactions/${item.payIn?.id}`} className='text-reset dropdown-item'>
                    view payment
                  </Link>
                </>}
              {me && !nested && !item.mine && sub && Number(me.id) !== Number(sub.userId) &&
                <>
                  <hr className='dropdown-divider' />
                  <MuteSubDropdownItem item={item} sub={sub} />
                </>}
              {canPinReply &&
                <>
                  <hr className='dropdown-divider' />
                  <PinSubDropdownItem item={item} />
                </>}
              {pinTurfs.length > 0 &&
                <>
                  <hr className='dropdown-divider' />
                  {pinTurfs.map(turf =>
                    <TurfPinDropdownItem key={turf.name} item={item} turf={turf} />)}
                </>}
              {item.mine && !hasAnyPin(item) && !item.deletedAt && !item.bio && !item.ama &&
                <>
                  <hr className='dropdown-divider' />
                  <DeleteDropdownItem itemId={item.id} type={item.title ? 'post' : 'comment'} />
                </>}
              {me && !item.mine &&
                <>
                  <hr className='dropdown-divider' />
                  <MuteDropdownItem user={item.user} />
                </>}
            </ActionDropdown>
          </>
      }
      {extraInfo}
    </div>
  )
}

function ItemDetails ({ item, me }) {
  return (
    <div className={styles.details}>
      <div className={styles.detailsSection}>item</div>
      <div className={styles.detailsLabel}>id</div>
      <div className={styles.detailsValue}>{item.id}</div>
      <div className={styles.detailsLabel}>created at</div>
      <div className={styles.detailsValue}>{item.createdAt}</div>
      {shouldShowItemPaidAt(item) &&
        <>
          <div className={styles.detailsLabel}>paid at</div>
          <div className={styles.detailsValue}>{item.payIn?.payInStateChangedAt}</div>
        </>}
      <div className={styles.detailsSection}>this item</div>
      <div className={styles.detailsLabel}>tippers</div>
      <div className={styles.detailsValue}>{item.upvotes}</div>
      <div className={styles.detailsLabel}>cost</div>
      <div className={styles.detailsValue}>{piconerosToMXmr(BigInt(item.cost) * 1000n)}</div>
      <div className={styles.detailsLabel}>boost</div>
      <div className={styles.detailsValue}>{piconerosToMXmr(BigInt(item.boost))}</div>
      {/* promotional credits are rank-only weight, never money: display them
          separately from the stashed/invested totals formulas above */}
      {Number(item.promoBoostPiconeros) > 0 &&
        <>
          <div className={styles.detailsLabel}>promo boost</div>
          <div className={styles.detailsValue}>{piconerosToMXmr(BigInt(item.promoBoostPiconeros))}</div>
        </>}
      <div className={styles.detailsLabel}>stashed</div>
      <div className={styles.detailsValue}>{piconerosToMXmr(BigInt(Number(item.piconeros)))}</div>
      <div className={styles.detailsLabel}>downvotes</div>
      <div className={styles.detailsValue}>{piconerosToMXmr(BigInt(item.downPiconeros || 0))}</div>
      <div className={styles.detailsLabel}>invested</div>
      <div className={styles.detailsValue}>{piconerosToMXmr(BigInt(Number(item.piconeros) + Number(item.boost) + Number(item.cost)))}</div>
      <div className={styles.detailsSection}>comments</div>
      <div className={styles.detailsLabel}>cost</div>
      <div className={styles.detailsValue}>{piconerosToMXmr(BigInt(item.commentCost) * 1000n)}</div>
      <div className={styles.detailsLabel}>boost</div>
      <div className={styles.detailsValue}>{piconerosToMXmr(BigInt(item.commentBoost))}</div>
      <div className={styles.detailsLabel}>stashed</div>
      <div className={styles.detailsValue}>{piconerosToMXmr(BigInt(Number(item.commentPiconeros)))}</div>
      <div className={styles.detailsLabel}>downvotes</div>
      <div className={styles.detailsValue}>{piconerosToMXmr(BigInt(item.commentDownPiconeros || 0))}</div>
      <div className={styles.detailsLabel}>invested</div>
      <div className={styles.detailsValue}>{piconerosToMXmr(BigInt(Number(item.commentPiconeros) + Number(item.commentBoost) + Number(item.commentCost)))}</div>
      {me && (
        <>
          <div className={styles.detailsSection}>from me</div>
          <div className={styles.detailsLabel}>tipped</div>
          <div className={styles.detailsValue}>{piconerosToMXmr(BigInt(Number(item.mePiconeros)))}</div>
          <div className={styles.detailsLabel}>downvoted</div>
          <div className={styles.detailsValue}>{piconerosToMXmr(BigInt(item.meDontLikePiconeros || 0))}</div>
        </>
      )}
    </div>
  )
}

export function InfoDropdownItem ({ item }) {
  const { me } = useMe()
  const showModal = useShowModal()

  return (
    <Dropdown.Item onClick={() => showModal(() => <ItemDetails item={item} me={me} />)}>
      details
    </Dropdown.Item>
  )
}

export function PayInInfo ({ item, updatePayIn, disableRetry, setDisableRetry }) {
  const { me } = useMe()
  const toaster = useToast()

  const revertPayIn = useCallback((error, cache, { data }) => {
    const failedRetryPayIn = getFailedRetryPayIn(error, data)
    if (!failedRetryPayIn) return
    cache.writeFragment({
      // PayIn normalizes by ['id', 'isSend'] (lib/apollo.js), so a raw `PayIn:${id}` writes to an orphan entity
      id: cache.identify({ __typename: 'PayIn', id: failedRetryPayIn.id, isSend: true }),
      fragment: gql`
        fragment PayInInfoRevert on PayIn {
          payInState
          payInStateChangedAt
          payerPrivates {
            payInFailureReason
          }
        }
      `,
      data: failedRetryPayIn
    })
  }, [])

  const retryPayIn = useRetryPayIn(item.payIn.id, item.payIn.payInType, {
    onRetry: updatePayIn,
    cachePhases: {
      onMutationResult: updatePayIn,
      onPaid: updatePayIn,
      onPayError: revertPayIn
    },
    protocolLimit: 1
  })
  const waitForQrPayIn = useQrPayIn()
  const [disableInfoRetry, setDisableInfoRetry] = useState(disableRetry)
  if (item.deletedAt) return null

  const disableDualRetry = disableRetry || disableInfoRetry
  function setDisableDualRetry (value) {
    setDisableInfoRetry(value)
    setDisableRetry?.(value)
  }

  let Component
  let onClick
  const canManagePayIn = me &&
    item.mine &&
    item.payIn?.payInType === 'ITEM_CREATE' &&
    item.payIn?.payInState !== 'PAID' &&
    item.payIn?.payerPrivates

  if (canManagePayIn) {
    // are we automatically retrying?
    if (isAutoRetryEligiblePayIn(item.payIn)) {
      Component = () => <span className={classNames('text-info')}>pending</span>
    } else if (item.payIn.payInState === 'FAILED') {
      Component = () => <span className={classNames('text-warning', disableDualRetry ? 'pulse' : 'pointer')}>retry payment</span>
      onClick = () => {
        if (disableDualRetry) return
        return runManualRetry(retryPayIn, { setDisable: setDisableDualRetry, toaster })
      }
    } else {
      Component = () => (
        <span
          className='text-info pointer'
        >pending
        </span>
      )
      onClick = () => waitForQrPayIn(item.payIn, null, { cancelOnClose: false }).catch(console.error)
    }
  } else {
    return null
  }

  return (
    <>
      <span> \ </span>
      <span
        className='text-reset fw-bold'
        onClick={onClick}
      >
        <Component />
      </span>
    </>
  )
}

function EditInfo ({ item, edit, canEdit, setCanEdit, toggleEdit, editText, editThreshold, editMode }) {
  const router = useRouter()

  if (canEdit) {
    // the live countdown only applies to paid items inside the timed FULL
    // window; the unpaid first-stage flow keeps its static placeholder and an
    // expired item transitions to ADDENDUM editing without a countdown
    const paid = !item.payIn?.payInState || item.payIn?.payInState === 'PAID'
    // an official AMA's thread is editable until the AMA ends: no countdown
    const timedFull = editMode === 'FULL' && !item.ama
    return (
      <>
        <span> \ </span>
        <span
          className='text-reset pointer fw-bold font-monospace'
          onClick={() => toggleEdit ? toggleEdit() : router.push(`/items/${item.id}/edit`)}
        >
          <span>{editText || 'edit'} </span>
          {timedFull
            ? (paid
                ? <Countdown
                    date={editThreshold}
                    onComplete={() => { setCanEdit(false) }}
                  />
                : <span>10:00</span>)
            : null}
        </span>
      </>
    )
  }

  if (edit && !canEdit) {
    // if we're still editing after the mode retracted (deleted under us, etc.)
    return (
      <>
        <span> \ </span>
        <span
          className='text-reset pointer fw-bold font-monospace'
          onClick={() => toggleEdit ? toggleEdit() : router.push(`/items/${item.id}`)}
        >
          <span>cancel </span>
          <span>00:00</span>
        </span>
      </>
    )
  }

  return null
}

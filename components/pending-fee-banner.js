import { useState } from 'react'
import { useQuery } from '@apollo/client/react'
import Alert from 'react-bootstrap/Alert'
import { ITEM_FEE_POLL_MS, ITEM_FEE_STATUS } from '@/fragments/payIn'
import { moneroUriAmountPiconeros } from '@/lib/format'
import { isPendingFeeItem, postingFeeModalPhase } from '@/lib/pay-in'
import { FEE_ITEM_ABANDON_DAYS } from '@/lib/constants'
import { FUNDED_BOUNTY_STATUSES } from '@/lib/item-visibility'

// Tells the author of an unpaid post where its posting fee stands, so the post
// page itself answers "did my post go through?". It polls the item while the
// fee is pending; the result lands in the shared Item cache entry, so the
// pending badge and pay button on the page clear when the post goes live.
export default function PendingFeeBanner ({ item }) {
  const { data } = useQuery(ITEM_FEE_STATUS, {
    variables: { id: String(item.id) },
    skip: !isPendingFeeItem(item) || !!item.deletedAt,
    pollInterval: ITEM_FEE_POLL_MS
  })

  // the poll is fresher than the page's copy: the abandonment sweep sets
  // deletedAt while feeStatus stays PENDING_FEE
  const deletedAt = data?.item?.deletedAt ?? item.deletedAt
  const pending = isPendingFeeItem(item) && !deletedAt
  // remember that this page was opened on a pending item, so the banner can
  // confirm the go-live instead of disappearing
  const [wasPending] = useState(pending)

  if (!wasPending || deletedAt) return null

  const noun = item.parentId ? 'comment' : 'post'
  const feeStatus = data?.item?.feeStatus ?? item.feeStatus
  const received = BigInt(data?.item?.feeReceivedPiconeros ?? item.feeReceivedPiconeros ?? 0)
  const expected = moneroUriAmountPiconeros(item.payIn?.moneroUri)
  const phase = postingFeeModalPhase(feeStatus, received, expected)

  if (phase === 'paid') {
    // a bounty also waits for its funding before others can see it; the
    // bounty funding notice on the page explains that step
    const awaitingFunding = Number(item.bountyPiconeros) > 0 && !FUNDED_BOUNTY_STATUSES.includes(item.bountyStatus)
    return (
      <Alert variant='success' className='mt-2 mb-0'>
        {awaitingFunding ? 'Posting fee received.' : `Your ${noun} is live. Everyone can see it now.`}
      </Alert>
    )
  }

  if (phase === 'detected') {
    return (
      <Alert variant='info' className='mt-2 mb-0'>
        <div className='fw-bold'>Payment detected</div>
        <small>
          The posting fee clears once mined payments cover the full amount.
          The next block usually takes about 2 minutes. You can leave this page.
        </small>
      </Alert>
    )
  }

  return (
    <Alert variant='warning' className='mt-2 mb-0'>
      <div className='fw-bold'>Only you can see this {noun} until its posting fee arrives</div>
      <small>
        Already sent it? Detection usually takes one block (about 2 minutes), and this page
        updates on its own. Unpaid {noun}s are removed after {FEE_ITEM_ABANDON_DAYS === 1 ? 'a day' : `${FEE_ITEM_ABANDON_DAYS} days`}.
      </small>
    </Alert>
  )
}

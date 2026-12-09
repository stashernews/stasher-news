import Alert from 'react-bootstrap/Alert'
import { isPendingFeeItem } from '@/lib/pay-in'

const PRE_FUNDING_STATUSES = ['UNFUNDED', 'PENDING_FUNDING', 'DETECTED']

export default function BountyFundingNotice ({ item }) {
  if (!item?.mine || item.deletedAt || Number(item.bountyPiconeros) <= 0 || !PRE_FUNDING_STATUSES.includes(item.bountyStatus)) {
    return null
  }

  return (
    <Alert variant='warning'>
      {isPendingFeeItem(item)
        ? 'Pay the posting fee first. Once it clears, you can fund this bounty.'
        : 'Until the funding payment is sent and confirmed, your bounty is only visible to you; once confirmed, it appears in the feeds for other stashers.'}
    </Alert>
  )
}

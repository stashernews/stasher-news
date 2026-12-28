import { notifyItemMention } from '@/lib/webPush'
import { quotedItemId } from '@/lib/item'

export async function notifyQuoteEdit ({ data: { itemId, targetId }, models }) {
  const [referrerItem, refereeItem] = await Promise.all([
    models.item.findUnique({ where: { id: itemId } }),
    models.item.findUnique({ where: { id: targetId } })
  ])
  if (!referrerItem || referrerItem.bio || referrerItem.deletedAt || referrerItem.feeStatus === 'PENDING_FEE' ||
      !refereeItem || refereeItem.deletedAt) return
  // The edit may have been superseded before this job ran.
  if (quotedItemId(referrerItem) !== Number(targetId)) return
  const mention = await models.itemMention.findFirst({
    where: { referrerId: itemId, refereeId: targetId },
    select: { id: true }
  })
  if (!mention) return

  await notifyItemMention({ models, referrerItem, refereeItem, quoteEdit: true })
}

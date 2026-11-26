import { notifyTurfGift } from '@/lib/webPush'
import { giftPeriodPhrase } from '@/lib/turfGift/copy'

// Each job carries the campaign date it was scheduled for. A campaign edit
// schedules a fresh job for the new date, so a job whose date no longer
// matches (or whose campaign is gone or cancelled) does nothing.
async function campaignFor (models, { campaignId, at }, field) {
  const campaign = await models.turfGiftCampaign.findUnique({ where: { id: campaignId } })
  if (!campaign || campaign.status !== 'ISSUED') return null
  if (campaign[field]?.toISOString() !== at) return null
  return campaign
}

const deadline = campaign => campaign.expiresAt.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' })

// Push for the announcement (to every holder, or to recipients added to an
// open campaign). The notification list entry needs no job: it is derived
// from the voucher rows once the campaign starts.
export async function turfGiftAnnounce ({ data, models }) {
  const campaign = await campaignFor(models, data, 'claimableAt')
  if (!campaign || campaign.expiresAt < new Date()) return
  const gifts = await models.turfGift.findMany({
    where: { campaignId: campaign.id, revokedAt: null, redeemedAt: null, ...(data.userIds && { userId: { in: data.userIds } }) },
    select: { userId: true, billingType: true }
  })
  // the full announcement goes out once, however many jobs carry this date;
  // it is marked sent only after the recipients are read, so a failed read
  // retries
  if (!data.userIds) {
    const { count } = await models.turfGiftCampaign.updateMany({
      where: { id: campaign.id, announcedAt: null, claimableAt: campaign.claimableAt },
      data: { announcedAt: new Date() }
    })
    if (!count) return
  }
  for (const gift of gifts) {
    await notifyTurfGift(gift.userId, {
      title: `${campaign.name}: ${giftPeriodPhrase(gift.billingType)} for your turf`,
      body: `${campaign.message} Claim it by ${deadline(campaign)}.`,
      tag: `TURF_GIFT-${campaign.id}`
    })
  }
}

// Reads who still holds a claimable voucher, marks the reminder as sent (which
// adds the list entry), then pushes it to them.
export async function turfGiftRemind ({ data, models }) {
  const campaign = await campaignFor(models, data, 'remindAt')
  if (!campaign || campaign.remindedAt || campaign.expiresAt < new Date()) return
  const gifts = await models.turfGift.findMany({
    where: { campaignId: campaign.id, revokedAt: null, redeemedAt: null },
    select: { userId: true, billingType: true }
  })
  const { count } = await models.turfGiftCampaign.updateMany({
    where: { id: campaign.id, remindedAt: null, remindAt: campaign.remindAt },
    data: { remindedAt: new Date() }
  })
  if (!count) return
  for (const gift of gifts) {
    await notifyTurfGift(gift.userId, {
      title: `your ${campaign.name.toLowerCase()} is still waiting`,
      body: `Claim ${giftPeriodPhrase(gift.billingType)} by ${deadline(campaign)}, or it expires.`,
      tag: `TURF_GIFT-${campaign.id}`
    })
  }
}

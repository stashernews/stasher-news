// Read side of turf gift vouchers: what a user holds and what it can do.

import { Prisma } from '@prisma/client'

// Only gifts from campaigns that have started are ever shown; scheduled and
// cancelled campaigns stay invisible to recipients.
const giftRows = where => Prisma.sql`
  SELECT g.*, c.name AS "campaignName", c.message AS "campaignMessage",
    c."claimableAt", c."expiresAt", c.choices::text[] AS choices,
    CASE
      WHEN g."redeemedAt" IS NOT NULL THEN 'CLAIMED'
      WHEN g."revokedAt" IS NOT NULL THEN 'REVOKED'
      WHEN c."expiresAt" < now() THEN 'EXPIRED'
      ELSE 'CLAIMABLE'
    END AS state
  FROM "TurfGift" g
  JOIN "TurfGiftCampaign" c ON c.id = g."campaignId"
  WHERE c.status = 'ISSUED' AND c."claimableAt" <= now() AND ${where}`

// Claimable gifts first (soonest deadline first), then anything settled in
// the last 30 days.
export async function userGifts (models, userId) {
  return models.$queryRaw`${giftRows(Prisma.sql`
    g."userId" = ${userId}
    AND (
      (g."redeemedAt" IS NULL AND g."revokedAt" IS NULL AND c."expiresAt" >= now())
      OR COALESCE(g."redeemedAt", g."revokedAt", c."expiresAt") > now() - interval '30 days'
    )`)}
    ORDER BY (g."redeemedAt" IS NULL AND g."revokedAt" IS NULL AND c."expiresAt" >= now()) DESC,
      c."expiresAt" ASC, g.id`
}

export async function userGift (models, userId, giftId) {
  const [gift] = await models.$queryRaw`${giftRows(Prisma.sql`g."userId" = ${userId} AND g.id = ${giftId}`)}`
  return gift ?? null
}

export async function hasClaimableGift (models, userId) {
  const [row] = await models.$queryRaw`
    SELECT EXISTS(
      SELECT 1 FROM "TurfGift" g
      JOIN "TurfGiftCampaign" c ON c.id = g."campaignId"
      WHERE g."userId" = ${userId}
        AND g."redeemedAt" IS NULL AND g."revokedAt" IS NULL
        AND c.status = 'ISSUED'
        AND c."claimableAt" <= now() AND c."expiresAt" >= now()) AS exists`
  return row.exists
}

// Notification entries are derived from the voucher rows: the announcement at
// the later of the campaign start and the voucher's creation, the reminder
// when it was sent, unless the gift was claimed or revoked before that.
// $1 is the user id and $2 the notification cursor time.
export const GIFT_NOTICES_SQL = `
  (SELECT 'open-' || g.id AS id, GREATEST(c."claimableAt", g.created_at) AS "sortTime",
    NULL::INTEGER AS "earnedPiconeros", 'TurfGiftNotice' AS type
  FROM "TurfGift" g JOIN "TurfGiftCampaign" c ON c.id = g."campaignId"
  WHERE g."userId" = $1 AND c.status = 'ISSUED'
    AND g."revokedAt" IS NULL
    AND GREATEST(c."claimableAt", g.created_at) < $2
    AND GREATEST(c."claimableAt", g.created_at) <= now())
  UNION ALL
  (SELECT 'remind-' || g.id AS id, c."remindedAt" AS "sortTime",
    NULL::INTEGER AS "earnedPiconeros", 'TurfGiftNotice' AS type
  FROM "TurfGift" g JOIN "TurfGiftCampaign" c ON c.id = g."campaignId"
  WHERE g."userId" = $1 AND c.status = 'ISSUED'
    AND c."remindedAt" IS NOT NULL AND c."remindedAt" < $2
    AND GREATEST(c."claimableAt", g.created_at) < c."remindedAt"
    AND (g."redeemedAt" IS NULL OR g."redeemedAt" > c."remindedAt")
    AND (g."revokedAt" IS NULL OR g."revokedAt" > c."remindedAt"))`

export async function hasNewGiftNotice (models, userId, since) {
  const [row] = await models.$queryRaw`
    SELECT EXISTS(
      SELECT 1 FROM "TurfGift" g JOIN "TurfGiftCampaign" c ON c.id = g."campaignId"
      WHERE g."userId" = ${userId} AND c.status = 'ISSUED' AND g."revokedAt" IS NULL
        AND (
          GREATEST(c."claimableAt", g.created_at) BETWEEN ${since} AND now()
          OR (c."remindedAt" > ${since} AND g."redeemedAt" IS NULL)
        )) AS exists`
  return row.exists
}

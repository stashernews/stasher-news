-- Turf gift campaigns and the vouchers they issue.
CREATE TYPE "TurfGiftCampaignStatus" AS ENUM ('DRAFT', 'ISSUED', 'CANCELLED');
CREATE TYPE "TurfGiftChoice" AS ENUM ('EXTEND', 'NEW_TURF');

CREATE TABLE "TurfGiftCampaign" (
    "id" SERIAL NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "slug" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "message" TEXT NOT NULL,
    "status" "TurfGiftCampaignStatus" NOT NULL DEFAULT 'DRAFT',
    "claimableAt" TIMESTAMP(3) NOT NULL,
    "announcedAt" TIMESTAMP(3),
    "remindAt" TIMESTAMP(3),
    "remindedAt" TIMESTAMP(3),
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "closedEarly" BOOLEAN NOT NULL DEFAULT false,
    "rule" TEXT NOT NULL,
    "ruleParams" JSONB NOT NULL,
    "maxPeriod" "BillingType" NOT NULL,
    "choices" "TurfGiftChoice"[],
    "issuedAt" TIMESTAMP(3),

    CONSTRAINT "TurfGiftCampaign_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "TurfGiftCampaign_slug_key" ON "TurfGiftCampaign"("slug");

CREATE TABLE "TurfGift" (
    "id" SERIAL NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "campaignId" INTEGER NOT NULL,
    "userId" INTEGER NOT NULL,
    "billingType" "BillingType" NOT NULL,
    "ownerTier" "BillingType",
    "revokedAt" TIMESTAMP(3),
    "redeemedAt" TIMESTAMP(3),
    "choice" "TurfGiftChoice",
    "subName" CITEXT,
    "waivedPiconeros" BIGINT,

    CONSTRAINT "TurfGift_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "TurfGift_campaignId_userId_key" ON "TurfGift"("campaignId", "userId");
CREATE INDEX "TurfGift_userId_redeemedAt_idx" ON "TurfGift"("userId", "redeemedAt");

ALTER TABLE "TurfGift" ADD CONSTRAINT "TurfGift_campaignId_fkey" FOREIGN KEY ("campaignId") REFERENCES "TurfGiftCampaign"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "TurfGift" ADD CONSTRAINT "TurfGift_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

BEGIN;

ALTER TABLE "ObservedTip" ADD CONSTRAINT "ObservedTip_verified_pending_receipt"
  CHECK (state <> 'PENDING' OR "receiptRecordedAt" IS NULL OR
    ("amountVerifiedAt" IS NOT NULL AND "txHash" IS NOT NULL AND "txHash" <> '' AND piconeros > 0))
  NOT VALID;

-- These rows never applied ranking. Release the provisional hash so fresh
-- evidence can be evaluated; leave DETECTED rows for the normal recheck.
-- Use the row ID because payment IDs do not have a uniqueness constraint.
UPDATE "ObservedTip"
SET "receiptRecordedAt" = NULL, "txHash" = 'pending-receipt-' || id::text,
    height = NULL, "amountVerifiedAt" = NULL
WHERE state = 'PENDING' AND "receiptRecordedAt" IS NOT NULL
  AND ("amountVerifiedAt" IS NULL OR "txHash" IS NULL OR "txHash" = '' OR piconeros <= 0);

ALTER TABLE "ObservedTip" VALIDATE CONSTRAINT "ObservedTip_verified_pending_receipt";

COMMIT;

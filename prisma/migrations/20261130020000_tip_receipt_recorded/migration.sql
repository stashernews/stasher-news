-- Durable proof of a known payment for a PENDING tip: written before every
-- credit claim so a failed claim can be retried from the stored receipt.
ALTER TABLE "ObservedTip" ADD COLUMN "receiptRecordedAt" TIMESTAMP(3);

CREATE INDEX "ObservedTip_state_receiptRecordedAt_idx" ON "ObservedTip"("state", "receiptRecordedAt");

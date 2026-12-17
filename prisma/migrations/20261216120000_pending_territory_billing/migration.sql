-- Nullable deferred turf billing proposal state. No data rewrite: existing
-- pending invoices remain on the bounded legacy deadline path.
-- Do not run the pre-deferred app/worker (db1dea5cd) while any row has
-- "pendingBillingExpiresAt" set: its fee flip sets "billingStatus" = 'PAID'
-- without applying the deferred fields. Start the new worker before the new
-- app and run scripts/reconcile-territory-billing.js.
ALTER TABLE "Sub"
ADD COLUMN "pendingBillingType" "BillingType",
ADD COLUMN "pendingBillingAutoRenew" BOOLEAN,
ADD COLUMN "pendingBillingExpiresAt" TIMESTAMP(3),
ADD COLUMN "pendingBillingPreviousPayInId" INTEGER;

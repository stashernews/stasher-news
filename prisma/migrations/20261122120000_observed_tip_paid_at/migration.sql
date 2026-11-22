-- ObservedTip."paidAt": when the payment was first seen (the PENDING ->
-- DETECTED claim). "detectedAt" on a tip row is the invoice creation time,
-- which an unpaid invoice can hold for up to PENDING_EXPIRY_MS, so it must
-- never order tips by payment.
--
-- No backfill: "amountVerifiedAt" is the claim time only for lws-verified
-- claims; daemon-verified rows are stamped later, at the confirm-time binding,
-- and unscannable rows never. Old rows fall back to "confirmedAt", which is
-- never earlier than the payment.
--
-- Additive only: a nullable column with no default is a catalog change, and
-- the currently deployed client never selects it.

ALTER TABLE "ObservedTip" ADD COLUMN "paidAt" TIMESTAMP(3);

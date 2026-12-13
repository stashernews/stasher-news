-- Restore the previous default where it was valid and the new default is below
-- the configured minimum.
UPDATE "PlatformFeeConfig"
SET "defaultDownvotePiconeros" = 1000000000
WHERE "defaultDownvotePiconeros" = 500000000
  AND "downvoteMinPiconeros" > 500000000
  AND "downvoteMinPiconeros" <= 1000000000;

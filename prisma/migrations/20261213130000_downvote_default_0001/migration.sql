ALTER TABLE "PlatformFeeConfig" ALTER COLUMN "defaultDownvotePiconeros" SET DEFAULT 500000000;

-- Rows sitting at the old default (1 mXMR) move with it; any other value is a
-- deliberate operator setting and is left alone.
UPDATE "PlatformFeeConfig" SET "defaultDownvotePiconeros" = 500000000 WHERE "defaultDownvotePiconeros" = 1000000000;

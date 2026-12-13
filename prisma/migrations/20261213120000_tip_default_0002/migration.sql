ALTER TABLE users ALTER COLUMN "tipDefaultPiconeros" SET DEFAULT 500000000;

-- Move users sitting at the old platform default (1 mXMR) to the new one
-- (0.5 mXMR). Any other value is a deliberate custom default and is left
-- alone. The 20260806061802 migration had force-set every row to 1000000000,
-- so rows at exactly that value are platform-default tippers, not custom ones.
UPDATE users SET "tipDefaultPiconeros" = 500000000 WHERE "tipDefaultPiconeros" = 1000000000;

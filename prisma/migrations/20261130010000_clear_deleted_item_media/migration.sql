-- Deleted items must not keep exposing media maps or tweet previews. Only
-- rows that still hold one are touched: rewriting every deleted row of a
-- large legacy table would produce dead tuples and WAL for no change.
UPDATE "Item" SET "imgproxyUrls" = NULL, "xPreview" = NULL
WHERE "deletedAt" IS NOT NULL
  AND ("imgproxyUrls" IS NOT NULL OR "xPreview" IS NOT NULL);
